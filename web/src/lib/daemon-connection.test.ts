import { afterEach, beforeEach, expect, jest, type Mock, spyOn, test } from "bun:test";
import { CHANNEL_WATCH_TIMING, type ChannelWatchTiming } from "./channel-watch";
import { DaemonSendScheduler, RemoteDaemonChannel } from "./daemon-channel";
import {
  type DaemonSnapshot,
  RETIRE_AFTER_CHANNELS,
  RETIRE_AFTER_READY_MS,
  RETIRE_ANYWAY_AFTER_CHANNELS,
  RETIRE_ANYWAY_AFTER_READY_MS,
  RETIRE_QUIET_MS,
  ROW_ENDS_AFTER_WORKING_MS,
  SharedDaemonConnection,
  STUCK_LEAD_CAP_MS,
  STUCK_LEAD_MS,
  stuckBound,
} from "./daemon-connection";
import { HOST_FULL_MESSAGE, type HostControlClient, type HostControlState } from "./hostControl";
import { inFlight } from "./in-flight";
import {
  ownsConnection,
  QUIET_RELOAD_BEHIND_MS,
  QUIET_RELOAD_HIDDEN_MS,
  QUIET_RELOAD_OWNER_WAIT_MS,
  QuietReload,
} from "./quiet-reload";

class Bus {
  static instances = new Set<Bus>();
  static messages: unknown[] = [];
  static delayOpens = false;
  // A hung tab: it neither delivers nor receives messages.
  static hung = new Set<Bus>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    Bus.instances.add(this);
  }
  postMessage(data: unknown) {
    Bus.messages.push(structuredClone(data));
    if (Bus.delayOpens && (data as { type: string }).type === "channel-open") return;
    if (Bus.hung.has(this)) return;
    for (const bus of Bus.instances)
      if (bus !== this && bus.name === this.name)
        queueMicrotask(() => {
          if (Bus.instances.has(bus) && !Bus.hung.has(bus))
            bus.onmessage?.({ data: structuredClone(data) });
        });
  }
  close() {
    Bus.instances.delete(this);
  }
}
class Locks {
  queues = new Map<string, Array<{ begin: () => void; stolen?: () => void }>>();
  request(
    name: string,
    options: { signal?: AbortSignal; steal?: boolean; ifAvailable?: boolean },
    callback: (lock: { name: string } | null) => Promise<void>,
  ) {
    return new Promise<void>((resolve, reject) => {
      const queue = this.queues.get(name) ?? [];
      this.queues.set(name, queue);
      if (options.ifAvailable && queue.length > 0) {
        void callback(null).then(() => resolve(), reject);
        return;
      }
      let started = false;
      let stolen = false;
      const entry = {
        begin: () => {
          started = true;
          void callback({ name })
            .then(
              () => !stolen && resolve(),
              (error) => !stolen && reject(error),
            )
            .finally(() => {
              if (stolen) return;
              queue.shift();
              queue[0]?.begin();
            });
        },
        // The spec: a steal releases the holder at once and rejects its request.
        stolen: () => {
          stolen = true;
          reject(new DOMException("Lock stolen", "AbortError"));
        },
      };
      options.signal?.addEventListener("abort", () => {
        if (started) return;
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        reject(new DOMException("Aborted", "AbortError"));
      });
      if (options.steal) {
        if (queue.length > 0) queue.shift()?.stolen?.();
        queue.unshift(entry);
        queueMicrotask(entry.begin);
        return;
      }
      queue.push(entry);
      if (queue.length === 1) queueMicrotask(entry.begin);
    });
  }
}
class Channel {
  readyState = "connecting";
  binaryType = "arraybuffer";
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];
  /** The peer it was opened on. */
  generation = "";
  constructor(readonly label: string) {
    queueMicrotask(() => {
      if (this.readyState === "connecting") {
        this.readyState = "open";
        this.onopen?.();
      }
    });
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
}
/** How the daemon answers a channel it accepts: by speaking first (a ready or
 *  a hello), by refusing it, or not at all — what a daemon whose channel
 *  acceptor has ended does with every new channel while its root answers. */
type Daemon = (dc: Channel) => void;
const silent: Daemon = () => {};
const speaks: Daemon = (dc) => dc.onmessage?.({ data: '{"type":"hello"}' });
const refuses: Daemon = (dc) => dc.close();
class Root {
  /** Where a new peer's link gets to; "open" is signalling with no working peer. */
  static reaches: HostControlState = "ready";
  readonly hostId = "host-under-test";
  readonly createdAt = Date.now();
  state: HostControlState = "idle";
  error: string | null = null;
  retryCalls = 0;
  daemon: Daemon = silent;
  rootAnswers = true;
  pings = 0;
  rebuilds = 0;
  generation = crypto.randomUUID();
  readonly channels: Channel[] = [];
  readonly listeners = new Set<() => void>();
  closed = false;
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  setState(state: HostControlState) {
    this.state = state;
    for (const fn of this.listeners) fn();
  }
  connect() {
    this.setState(Root.reaches);
  }
  close() {
    this.closed = true;
    for (const channel of this.channels) channel.close();
  }
  getState() {
    return this.state;
  }
  getConnectionGeneration() {
    return this.generation;
  }
  getCapabilities() {
    return new Set(["session.transport.v1"]);
  }
  getSignedRtcRefusal() {
    return null;
  }
  getConnectionError() {
    return this.error;
  }
  /** When the daemon last refused an offer (`HostControlClient.getOfferFailedAt`). */
  failedAt = 0;
  getOfferFailedAt() {
    return this.failedAt;
  }
  getSignalingTrust() {
    return "verified";
  }
  getConnectionInfo() {
    return { kind: "direct", rttMs: 1, protocol: "udp" };
  }
  retryConnection() {
    this.retryCalls++;
    this.setState("connecting");
  }
  /** Why creating a channel on this peer throws, if it does: `"ready"`,
   *  though it reads as ready, as `RTCPeerConnection.createDataChannel` does
   *  once it has no stream id or channel left to give (#184); `"terminals"`,
   *  the same for a terminal's 120-byte label only, as Chrome does when the
   *  labels of the channels it still holds leave room for a probe's 51 bytes
   *  and no more; `"leaving"`, because the peer stops being ready as it is
   *  asked, which `HostControlClient.createDeviceChannel`'s own guard
   *  refuses. A fresh peer has every id to give. */
  cannotCreate: false | "ready" | "terminals" | "leaving" = false;
  /** Every label a channel was asked for, whether or not one was created. */
  asked: string[] = [];
  createDeviceChannel(label: string) {
    this.asked.push(label);
    if (this.cannotCreate === "leaving") this.setState("open");
    if (this.state !== "ready") throw new Error("Daemon connection is not ready");
    if (
      this.cannotCreate === "ready" ||
      (this.cannotCreate === "terminals" && !label.startsWith("spawn.host.ctl/"))
    )
      throw new DOMException("RTCDataChannel creation failed", "OperationError");
    const dc = new Channel(label);
    dc.generation = this.generation;
    this.channels.push(dc);
    setTimeout(() => {
      if (dc.readyState === "open") this.daemon(dc);
    }, 1);
    return dc;
  }
  ping({ timeoutMs = 0 }: { timeoutMs?: number } = {}) {
    this.pings++;
    if (this.rootAnswers) return Promise.resolve({ pong: true });
    return new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), timeoutMs));
  }
  /** A fresh peer on the same client, as `HostControlClient.rebuildPeer`: the
   *  old one's readiness ends at once, the new one is ready a moment later. */
  /** False holds the replacement peer short of ready. */
  readyAfterRebuild = true;
  rebuildPeer() {
    if (this.state !== "ready") return false;
    this.rebuilds++;
    this.generation = crypto.randomUUID();
    this.cannotCreate = false;
    this.setState("open");
    if (this.readyAfterRebuild) setTimeout(() => this.setState("ready"), 5);
    return true;
  }
  /** Channels the watch opened itself: consumers in these tests use `spawn.ctl`. */
  probes() {
    return this.channels.filter((dc) => dc.label.startsWith("spawn.host.ctl/"));
  }
}

const originals = new Map<string, PropertyDescriptor | undefined>();
const connections: SharedDaemonConnection[] = [];
const roots: Root[] = [];
const session = "11111111-2222-4333-8444-555555555555";
const label = (kind = "pty") =>
  `spawn.${kind}/${session}/${crypto.randomUUID()}/${crypto.randomUUID()}`;
function connect(
  key = "account:host",
  active = () => true,
  onRetired = () => {},
  timing?: { heartbeatMs: number; ownerSilenceMs: number; watch?: ChannelWatchTiming },
  hostOnlineAt?: () => number,
) {
  const connection = new SharedDaemonConnection(
    key,
    () => {
      const root = new Root();
      roots.push(root);
      return root as unknown as HostControlClient;
    },
    active,
    onRetired,
    hostOnlineAt,
    timing,
  );
  connections.push(connection);
  return connection;
}
async function until(predicate: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(2);
  expect(predicate()).toBe(true);
}
let warn: Mock<typeof console.warn>;
beforeEach(() => {
  const values = new Map<string, string>();
  const replacements = {
    BroadcastChannel: Bus,
    navigator: { locks: new Locks() },
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { visibilityState: "visible" }),
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  };
  Root.reaches = "ready";
  for (const [key, value] of Object.entries(replacements)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  roots.length = 0;
  Bus.messages.length = 0;
  Bus.delayOpens = false;
  Bus.hung.clear();
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  jest.useRealTimers();
  for (const connection of connections.splice(0)) connection.close();
  await Bun.sleep(2);
  Bus.instances.clear();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  originals.clear();
  warn.mockRestore();
});

test("tabs and terminal views reuse one daemon peer; detaching a view preserves the others", async () => {
  const first = connect(),
    second = connect();
  await until(
    () => first.getSnapshot().state === "ready" && second.getSnapshot().state === "ready",
  );
  expect(roots).toHaveLength(1);
  const a = first.createChannel(label()),
    b = second.createChannel(label());
  await until(() => a.readyState === "open" && b.readyState === "open");
  a.send("first");
  b.send("second");
  await until(() => roots[0].channels.every((dc) => dc.sent.length === 1));
  a.close();
  b.send("still attached");
  await until(() => roots[0].channels[1].sent.length === 2);
  expect(roots[0].closed).toBe(false);
  expect(b.readyState).toBe("open");
  expect(roots[0].channels[0].readyState).toBe("closed");
});

test("reconfirmed trust preserves healthy roots and retries a refused owner only once", async () => {
  const owner = connect(),
    follower = connect();
  await until(() => follower.getSnapshot().state === "ready");
  const channel = follower.createChannel(label());
  await until(() => channel.readyState === "open");
  owner.retry(true);
  follower.retry(true);
  await Bun.sleep(10);
  expect(roots[0].retryCalls).toBe(0);
  expect(channel.readyState).toBe("open");
  channel.send("still attached");
  await until(() => roots[0].channels[0].sent.length === 1);

  roots[0].setState("error");
  await until(() => follower.getSnapshot().state === "error");
  // Several tabs can replay the approval before they receive the recovery
  // snapshot. The owner must arbitrate using its current state.
  follower.retry(true);
  follower.retry(true);
  owner.retry(true);
  await until(() => follower.getSnapshot().state === "connecting");
  await Bun.sleep(10);
  expect(roots[0].retryCalls).toBe(1);
  follower.retry(true);
  await Bun.sleep(10);
  expect(roots[0].retryCalls).toBe(1);

  roots[0].setState("ready");
  await until(() => follower.getSnapshot().state === "ready");
  follower.retry();
  await until(() => roots[0].retryCalls === 2);
  expect(roots[0].state).toBe("connecting");
});

test("owner handover fences old channels and rejects delayed snapshots from the former owner", async () => {
  const first = connect(),
    second = connect();
  await until(() => second.getSnapshot().state === "ready");
  const old = second.createChannel(label());
  await until(() => old.readyState === "open");
  const snapshot = Bus.messages.find(
    (message) => (message as { type: string }).type === "snapshot",
  );
  first.close();
  await until(() => roots.length === 2 && second.getSnapshot().generation === roots[1].generation);
  expect(old.readyState).toBe("closed");
  for (const bus of Bus.instances) bus.onmessage?.({ data: snapshot });
  expect(second.getSnapshot().generation).toBe(roots[1].generation);
  const replacement = second.createChannel(label());
  await until(() => replacement.readyState === "open");
  expect(roots[1].channels[0].sent).toEqual([]);
});

test("connection loss and account retirement discard pending input", async () => {
  let active = true;
  const connection = connect("account:host", () => active);
  await until(() => connection.getSnapshot().state === "ready");
  const channel = connection.createChannel(label());
  await until(() => channel.readyState === "open");
  channel.send("must not replay");
  roots[0].setState("connecting");
  await Bun.sleep(10);
  expect(roots[0].channels[0].sent).toEqual([]);
  roots[0].setState("ready");
  const next = connection.createChannel(label());
  await until(() => next.readyState === "open");
  active = false;
  next.send("wrong account");
  await Bun.sleep(10);
  expect(roots[0].channels[1].sent).toEqual([]);
  expect(() => connection.createChannel(label())).toThrow();
});

test("same-peer readiness loss retires downstream queues in every tab before recovery", async () => {
  const owner = connect(),
    follower = connect();
  await until(() => follower.getSnapshot().state === "ready");
  const channels = [
    owner.createChannel(label()),
    follower.createChannel(label()),
    follower.createChannel(label("ctl")),
    owner.createChannel(`spawn.host.ctl/${crypto.randomUUID()}`),
  ];
  await until(() => channels.every((channel) => channel.readyState === "open"));
  const root = roots[0];
  for (const native of root.channels) native.bufferedAmount = 128 * 1024;
  for (const channel of channels) channel.send("must not replay after network loss");
  // Wait for dispatch across the local bus into the owner's scheduler. An
  // immediate loss only exercises the earlier proxy promise tail.
  await until(
    () =>
      Bus.messages.filter((message) => (message as { type: string }).type === "channel-send")
        .length === channels.length,
  );
  await Bun.sleep(10);
  const staleSends = Bus.messages.filter(
    (message) => (message as { type: string }).type === "channel-send",
  );
  root.setState("connecting");
  expect(root.channels.every((native) => native.readyState === "closed")).toBe(true);
  root.setState("ready");
  await until(() => channels.every((channel) => channel.readyState === "closed"));
  expect(channels.every((channel) => channel.bufferedAmount === 0)).toBe(true);
  for (const native of root.channels) native.bufferedAmount = 0;
  for (const bus of Bus.instances)
    for (const message of staleSends) bus.onmessage?.({ data: message });
  await Bun.sleep(10);
  expect(root.channels.every((native) => native.sent.length === 0)).toBe(true);
  expect(roots).toHaveLength(1);
  expect(root.closed).toBe(false);
  expect(follower.getSnapshot().generation).toBe(root.generation);
  const fresh = follower.createChannel(label());
  await until(() => fresh.readyState === "open");
  fresh.send("new input");
  await until(() => root.channels.at(-1)!.sent.length === 1);
  expect(root.channels.at(-1)!.sent).toEqual(["new input"]);
});

test("same-peer recovery rejects follower opens delayed past their readiness epoch", async () => {
  connect();
  const follower = connect();
  await until(() => follower.getSnapshot().state === "ready");
  Bus.delayOpens = true;
  const pending = follower.createChannel(label());
  await until(() =>
    Bus.messages.some((message) => (message as { type: string }).type === "channel-open"),
  );
  const staleOpen = Bus.messages.find(
    (message) => (message as { type: string }).type === "channel-open",
  );
  expect(roots[0].channels).toHaveLength(0);
  roots[0].setState("connecting");
  roots[0].setState("ready");
  await until(() => pending.readyState === "closed");
  Bus.delayOpens = false;
  for (const bus of Bus.instances) bus.onmessage?.({ data: staleOpen });
  await Bun.sleep(10);
  expect(roots[0].channels).toHaveLength(0);
  const fresh = follower.createChannel(label());
  await until(() => fresh.readyState === "open");
  expect(roots).toHaveLength(1);
  expect(roots[0].channels).toHaveLength(1);
});

test("a retirement callback can attach to the published successor without its new channel being retired", async () => {
  const owner = connect();
  await until(() => owner.getSnapshot().state === "ready");
  const old = owner.createChannel(label());
  await until(() => old.readyState === "open");
  let replacement: ReturnType<typeof owner.createChannel> | null = null;
  old.onclose = () => {
    replacement = owner.createChannel(label());
  };
  roots[0].generation = crypto.randomUUID();
  roots[0].setState("ready");
  await until(() => replacement?.readyState === "open");
  expect(old.readyState).toBe("closed");
  expect(roots[0].channels.at(-1)!.readyState).toBe("open");
});

test("separate daemons and accounts do not share a peer", async () => {
  connect("a:host1");
  connect("a:host2");
  connect("b:host1");
  await until(() => roots.length === 3);
});

test("a stalled bulk channel does not block terminal input; queues and empty messages are bounded", async () => {
  const scheduler = new DaemonSendScheduler();
  const bulk = new Channel("spawn.ctl/test"),
    input = new Channel("spawn.pty/test");
  await Bun.sleep(2);
  bulk.bufferedAmount = 128 * 1024;
  scheduler.enqueue(bulk as unknown as RTCDataChannel, new ArrayBuffer(48 * 1024), () => {});
  scheduler.enqueue(input as unknown as RTCDataChannel, "key", () => {});
  await until(() => input.sent.length === 1);
  expect(bulk.sent).toHaveLength(0);
  scheduler.close();
  const proxy = new RemoteDaemonChannel("test", () => {});
  proxy.opened();
  for (let n = 0; n < 1024; n++) proxy.send("");
  expect(() => proxy.send("")).toThrow();
  proxy.close();
  expect(proxy.bufferedAmount).toBe(0);
});

test("freezing an owner relinquishes its peer and resume can rejoin", async () => {
  const first = connect();
  await until(() => first.getSnapshot().state === "ready");
  document.dispatchEvent(new Event("freeze"));
  expect(roots[0].closed).toBe(true);
  document.dispatchEvent(new Event("resume"));
  await until(() => roots.length === 2 && first.getSnapshot().generation === roots[1].generation);
});

test("unavailable cross-tab coordination produces an explicit error without opening a peer", () => {
  Object.defineProperty(globalThis, "BroadcastChannel", { value: undefined, configurable: true });
  const connection = connect();
  expect(connection.getSnapshot().state).toBe("error");
  expect(connection.getSnapshot().error).toContain("Update your browser");
  expect(roots).toHaveLength(0);
});

const FAST = { heartbeatMs: 20, ownerSilenceMs: 150 };

test("a visible follower takes the lock from a silent owner, which stands down and follows", async () => {
  const owner = connect(
    "account:host",
    () => true,
    () => {},
    FAST,
  );
  const ownerBus = [...Bus.instances].at(-1)!;
  const follower = connect(
    "account:host",
    () => true,
    () => {},
    FAST,
  );
  await until(() => follower.getSnapshot().state === "ready");
  expect(roots).toHaveLength(1);

  Bus.hung.add(ownerBus);
  await until(
    () => roots.length === 2 && follower.getSnapshot().generation === roots[1].generation,
  );
  // The stolen owner's request rejected: its peer is gone, not left competing.
  await until(() => roots[0].closed);

  Bus.hung.delete(ownerBus);
  await until(() => owner.getSnapshot().generation === roots[1].generation);
  const channel = owner.createChannel(label());
  await until(() => channel.readyState === "open");
  expect(roots).toHaveLength(2);
});

test("a follower that hears its owner never takes the lock", async () => {
  connect(
    "account:host",
    () => true,
    () => {},
    FAST,
  );
  const follower = connect(
    "account:host",
    () => true,
    () => {},
    FAST,
  );
  await until(() => follower.getSnapshot().state === "ready");
  await Bun.sleep(FAST.ownerSilenceMs * 3);
  expect(roots).toHaveLength(1);
  expect(roots[0].closed).toBe(false);
});

test("a hidden follower waits for a silent owner rather than taking its lock", async () => {
  const owner = connect(
    "account:host",
    () => true,
    () => {},
    FAST,
  );
  void owner;
  const ownerBus = [...Bus.instances].at(-1)!;
  connect(
    "account:host",
    () => true,
    () => {},
    FAST,
  );
  await until(() => roots[0]?.state === "ready");
  Object.assign(globalThis.document, { visibilityState: "hidden" });
  Bus.hung.add(ownerBus);
  await Bun.sleep(FAST.ownerSilenceMs * 3);
  expect(roots).toHaveLength(1);
});

test("a connection that retires itself says so, so its provider can rebuild it", async () => {
  let active = true;
  let retired = 0;
  const connection = connect(
    "account:host",
    () => active,
    () => retired++,
    FAST,
  );
  await until(() => connection.getSnapshot().state === "ready");
  active = false;
  await until(() => connection.isClosed());
  expect(retired).toBe(1);
  expect(connection.getSnapshot().state).toBe("closed");
});

// The channel watch at the owner, on fake timers and the production timings.
const T = CHANNEL_WATCH_TIMING;
/** From a channel's open to the rebuild, when the root still answers. */
const WEDGE_TO_REBUILD = T.unansweredMs + 2 * T.probeMs;

/** Move the fake clock, letting the tabs' promise and microtask hops run. */
async function advance(ms: number, step = 50) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    jest.advanceTimersByTime(Math.min(step, end - performance.now()));
    for (let turn = 0; turn < 8; turn++) await Promise.resolve();
  }
}
async function within(predicate: () => boolean, maxMs = 60_000) {
  const end = performance.now() + maxMs;
  while (!predicate() && performance.now() < end) await advance(10, 10);
  expect(predicate()).toBe(true);
}
function heardOn(channel: ReturnType<SharedDaemonConnection["createChannel"]>) {
  const heard: unknown[] = [];
  channel.onmessage = ({ data }) => heard.push(data);
  return heard;
}
async function readyPair() {
  jest.useFakeTimers();
  const owner = connect();
  const follower = connect();
  await within(() => follower.getSnapshot().state === "ready", 1_000);
  return { owner, follower, root: roots[0] };
}

test("a peer that stops opening channels is rebuilt once, and its views open again on the new one", async () => {
  const { follower, root } = await readyPair();
  const seen: DaemonSnapshot[] = [];
  follower.subscribe(() => seen.push(follower.getSnapshot()));
  root.daemon = speaks;
  const live = follower.createChannel(label("ctl"));
  const liveHeard = heardOn(live);
  await within(() => liveHeard.length === 1, 1_000);
  const before = follower.getSnapshot().generation;
  const firstPeer = root.channels[0].generation;

  // The daemon stops accepting channels. The peer and its root carry on.
  root.daemon = silent;
  const opened = performance.now();
  const stuck = follower.createChannel(label("ctl"));
  await within(() => root.rebuilds === 1);
  expect(performance.now() - opened).toBeGreaterThanOrEqual(WEDGE_TO_REBUILD);
  expect(root.probes()).toHaveLength(2);
  expect(root.pings).toBe(1);
  await within(
    () => follower.getSnapshot().state === "ready" && follower.getSnapshot().generation !== before,
  );
  // Every view on the old peer was retired with it ...
  expect(live.readyState).toBe("closed");
  expect(stuck.readyState).toBe("closed");
  // ... and the tabs were told why while it was replaced, and no longer.
  expect(seen.some((snapshot) => snapshot.rebuilding && snapshot.state !== "ready")).toBe(true);
  expect(follower.getSnapshot().rebuilding).toBeUndefined();

  // A fresh peer accepts: a view reopens on it like any reconnect.
  root.daemon = speaks;
  const reopened = follower.createChannel(label("ctl"));
  const reopenedHeard = heardOn(reopened);
  await within(() => reopenedHeard.length === 1, 1_000);
  expect(root.channels.at(-1)?.generation).toBe(root.generation);
  expect(root.channels.at(-1)?.generation).not.toBe(firstPeer);

  await advance(10 * 60_000, 500);
  expect(root.rebuilds).toBe(1);
  expect(roots).toHaveLength(1);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]?.[0])).toContain(`host ${root.hostId}`);
});

test("a refused channel is an answer: refusals never probe or rebuild", async () => {
  const { follower, root } = await readyPair();
  root.daemon = refuses;
  for (let attempt = 0; attempt < 4; attempt++) {
    const refused = follower.createChannel(label("ctl"));
    await within(() => refused.readyState === "closed", 1_000);
    await advance(T.unansweredMs / 2);
  }
  await advance(2 * WEDGE_TO_REBUILD);
  expect(root.probes()).toHaveLength(0);
  expect(root.pings).toBe(0);
  expect(root.rebuilds).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

test("a slow session on a working peer is probed, not rebuilt", async () => {
  const { follower, root } = await readyPair();
  // The session's channel waits on its worker; anything else is accepted.
  root.daemon = (dc) => {
    if (dc.label.startsWith("spawn.host.ctl/")) speaks(dc);
  };
  const slow = follower.createChannel(label("ctl"));
  await within(() => root.probes().length === 1);
  await within(() => root.probes()[0].readyState === "closed", 1_000);
  await advance(2 * WEDGE_TO_REBUILD);
  expect(root.rebuilds).toBe(0);
  expect(root.pings).toBe(0);
  expect(slow.readyState).toBe("open");
});

test("a probe's hello slower than the root's pong leaves a working peer alone", async () => {
  const { follower, root } = await readyPair();
  // The root answers at once; the first probe's hello comes five seconds
  // after the second probe opens (a busy admission lock, a slow home mount).
  root.daemon = (dc) => {
    if (dc.label.startsWith("spawn.host.ctl/") && root.probes()[0] === dc)
      setTimeout(() => speaks(dc), T.probeMs + 5_000);
  };
  follower.createChannel(label("ctl"));
  await within(() => root.pings === 1);
  await advance(2 * WEDGE_TO_REBUILD);
  expect(root.probes()).toHaveLength(2);
  expect(root.rebuilds).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

test("a peer whose root falls silent with its channels is replaced after two silent pings", async () => {
  // An old daemon's association stops acknowledging anything once channels
  // pile up behind its dead acceptor: the root goes quiet with them.
  const { follower, root } = await readyPair();
  root.rootAnswers = false;
  const opened = performance.now();
  follower.createChannel(label("ctl"));
  await within(() => root.pings === 2);
  expect(root.rebuilds).toBe(0);
  await within(() => root.rebuilds === 1);
  expect(performance.now() - opened).toBeGreaterThanOrEqual(
    T.unansweredMs + T.probeMs + 2 * T.rootSilenceMs,
  );
  expect(root.probes().every((probe) => probe.readyState === "closed")).toBe(true);
  expect(String(warn.mock.calls[0]?.[0])).toContain("did not answer two pings");
});

test("two tabs waiting on one dead peer rebuild it once", async () => {
  const { owner, follower, root } = await readyPair();
  for (let view = 0; view < 3; view++) {
    owner.createChannel(label("ctl"));
    follower.createChannel(label("ctl"));
  }
  await within(() => root.rebuilds === 1);
  await advance(2 * WEDGE_TO_REBUILD);
  expect(root.probes()).toHaveLength(2);
  expect(root.rebuilds).toBe(1);
  expect(roots).toHaveLength(1);
});

test("an owner tab closed mid-rebuild hands over a fresh connection, not a stuck notice", async () => {
  const { owner, follower, root } = await readyPair();
  root.readyAfterRebuild = false;
  follower.createChannel(label("ctl"));
  await within(() => root.rebuilds === 1);
  await within(() => follower.getSnapshot().rebuilding === true, 1_000);
  owner.close();
  await within(() => roots.length === 2 && follower.getSnapshot().state === "ready");
  expect(root.closed).toBe(true);
  expect(follower.getSnapshot().generation).toBe(roots[1].generation);
  expect(follower.getSnapshot().rebuilding).toBeUndefined();
  roots[1].daemon = speaks;
  const reopened = follower.createChannel(label("ctl"));
  const heard = heardOn(reopened);
  await within(() => heard.length === 1, 1_000);
  await advance(2 * WEDGE_TO_REBUILD);
  expect(roots[1].rebuilds).toBe(0);
});

test("a reattach burst bigger than an old daemon's accept queue is slow, not a wedge", async () => {
  const { follower, root } = await readyPair();
  follower.createChannel(label("ctl"));
  await within(() => root.rebuilds === 1);
  await within(() => follower.getSnapshot().state === "ready");
  // The replacement's acceptor is alive, but the old SCTP queues only sixteen
  // streams; the rest wait for a retransmission once it drains, here longer
  // than a channel's ten seconds.
  let accepted = 0;
  root.daemon = (dc) => {
    if (dc.label.startsWith("spawn.host.ctl/") || ++accepted % 20 <= 16) speaks(dc);
    else setTimeout(() => speaks(dc), T.unansweredMs + 2_000);
  };
  const burst = () =>
    Array.from({ length: 20 }, () => heardOn(follower.createChannel(label("ctl"))));
  // Right after the rebuild the backoff holds any suspicion ...
  const reattached = burst();
  await within(() => reattached.every((heard) => heard.length === 1));
  expect(root.probes()).toHaveLength(2);
  // ... and once it has passed, the probes find the acceptor alive.
  await advance(stuckBound(0));
  const later = burst();
  await within(() => later.every((heard) => heard.length === 1));
  await advance(2 * WEDGE_TO_REBUILD);
  expect(root.probes().length).toBeGreaterThanOrEqual(3);
  expect(root.probes().every((probe) => probe.readyState === "closed")).toBe(true);
  expect(root.rebuilds).toBe(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

/** What the bus said about the channel a tab opened with this label, in order. */
function fateOf(channelLabel: string): string[] {
  const said = Bus.messages as Array<Said & { channel?: string; label?: string }>;
  const id = said.find(
    (message) => message.type === "channel-open" && message.label === channelLabel,
  )?.channel;
  return said.filter((message) => id && message.channel === id).map((message) => message.type);
}
const probesAsked = (root: Root) =>
  root.asked.filter((asked) => asked.startsWith("spawn.host.ctl/")).length;

test("a ready owner whose peer can no longer create channels rebuilds it once, and the view opens on the new one", async () => {
  jest.useFakeTimers();
  // Both tabs hear the server say the host is online, which a waiting tab
  // needs before it judges a link stuck at all.
  tab();
  const waiting = tab();
  await within(() => waiting.getSnapshot().state === "ready", 1_000);
  const seen: DaemonSnapshot[] = [];
  waiting.subscribe(() => seen.push(waiting.getSnapshot()));
  const root = roots[0];
  root.daemon = speaks;
  const before = root.generation;
  root.cannotCreate = "ready";
  const wanted = label("ctl");
  const view = waiting.createChannel(wanted);
  await advance(10, 1);
  // The waiting tab is answered at once, as before, and the daemon never
  // hears of the channel ...
  expect(view.readyState).toBe("closed");
  expect(fateOf(wanted)).toEqual(["channel-open", "channel-closed"]);
  expect(root.channels).toHaveLength(0);
  // ... and the owner rebuilds its peer at once.
  expect(root.rebuilds).toBe(1);
  await within(
    () => waiting.getSnapshot().state === "ready" && waiting.getSnapshot().generation !== before,
    1_000,
  );
  expect(seen.some((snapshot) => snapshot.rebuilding && snapshot.state !== "ready")).toBe(true);
  const reopened = waiting.createChannel(label("ctl"));
  const heard = heardOn(reopened);
  await within(() => heard.length === 1, 1_000);
  expect(root.channels.at(-1)?.generation).toBe(root.generation);

  await advance(30 * 60_000, 500);
  expect(root.rebuilds).toBe(1);
  // The lead never moved: the owner replaced its own peer.
  expect(roots).toHaveLength(1);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]?.[0])).toContain(
    "a channel could not be created on it while it was ready",
  );
});

test("a terminal's channel that cannot be created while a probe's could be: rebuilt at once, and once per backoff", async () => {
  const { follower, root } = await readyPair();
  // The daemon would answer a probe at once: only the terminals fail.
  root.daemon = speaks;
  root.cannotCreate = "terminals";
  follower.createChannel(label("ctl"));
  await within(() => root.rebuilds === 1, 1_000);
  const rebuiltAt = performance.now();
  await within(() => follower.getSnapshot().state === "ready", 1_000);
  // The fresh peer has the same fault: every open is closed at once, as
  // before, and nothing else happens until thirty seconds have passed, as
  // on master.
  root.cannotCreate = "terminals";
  while (performance.now() - rebuiltAt < stuckBound(0) - 1_000) {
    const view = follower.createChannel(label("ctl"));
    await within(() => view.readyState === "closed", 1_000);
    await advance(500);
  }
  expect(root.rebuilds).toBe(1);
  await advance(1_000);
  const view = follower.createChannel(label("ctl"));
  await within(() => view.readyState === "closed", 1_000);
  expect(root.rebuilds).toBe(2);
  expect(String(warn.mock.calls.at(-1)?.[0])).toContain("(2 in a row)");
});

test("a creation refused because the peer is no longer ready is no evidence", async () => {
  const { follower, root } = await readyPair();
  root.daemon = speaks;
  root.cannotCreate = "leaving";
  const view = follower.createChannel(label("ctl"));
  await within(() => view.readyState === "closed", 1_000);
  expect(root.state).toBe("open");
  root.cannotCreate = false;
  root.setState("ready");
  await within(() => follower.getSnapshot().state === "ready", 1_000);
  const reopened = follower.createChannel(label("ctl"));
  const heard = heardOn(reopened);
  await within(() => heard.length === 1, 1_000);
  await advance(2 * WEDGE_TO_REBUILD);
  expect(probesAsked(root)).toBe(0);
  expect(root.rebuilds).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

test("an unanswered channel whose probe cannot be created on the ready peer gets it rebuilt", async () => {
  const { follower, root } = await readyPair();
  const opened = performance.now();
  follower.createChannel(label("ctl"));
  await within(() => root.channels.length === 1, 1_000);
  root.cannotCreate = "ready";
  await within(() => root.rebuilds === 1);
  expect(performance.now() - opened).toBeGreaterThanOrEqual(T.unansweredMs);
  expect(root.pings).toBe(0);
  await advance(10 * 60_000, 500);
  expect(root.rebuilds).toBe(1);
});

test("a view given up on after the abandon threshold raises suspicion; one closed sooner does not", async () => {
  const { follower, root } = await readyPair();
  const early = follower.createChannel(label("ctl"));
  await within(() => root.channels.length === 1, 1_000);
  await advance(T.abandonedAfterMs - 1_000);
  early.close();
  await advance(2 * T.unansweredMs);
  expect(root.probes()).toHaveLength(0);

  const late = follower.createChannel(label("ctl"));
  await within(() => root.channels.length === 2, 1_000);
  await advance(T.abandonedAfterMs);
  late.close();
  await within(() => root.probes().length === 1, 1_000);
});

// A link that never becomes usable, under an owner that keeps announcing it.
/** The server's word, fresh at every read, that the host is online. */
const online = () => Date.now();
/** A tab with no such word: the host is offline, or the tab's list is not polled. */
const unheard = () => 0;
function tab(hostOnlineAt: () => number = online) {
  return connect("account:host", undefined, undefined, undefined, hostOnlineAt);
}

type Said = {
  type: string;
  from: string;
  owner?: string;
  term?: number;
  epoch?: number;
  snapshot?: DaemonSnapshot;
};
/** The last snapshot announced for a given peer, by whichever tab. */
function announcedFor(root: Root) {
  return (Bus.messages as Said[]).findLast(
    (message) => message.type === "snapshot" && message.snapshot?.generation === root.generation,
  );
}

/**
 * FIXTURE, not product code: the parts of `SharedDaemonConnection` at
 * 23e30e46 that decide who leads, copied as they were with the channel
 * proxying left out (its link never becomes ready, so it opens none). That is
 * the page code from before #101, still running in tabs left open since. What
 * matters about it here: it never takes a lock; when its own is taken, the
 * rejected request only publishes an error, and the tab keeps its peer and
 * its name; it answers every hello with its snapshot; and it copies any newer
 * term it hears while still announcing its old name, `<tab>:<old term>`.
 */
type Pre101Wire = Omit<Said, "from"> & { v: 1; from: string; to?: string };
class Pre101Tab {
  private snapshot: DaemonSnapshot = {
    state: "idle",
    generation: null,
    capabilities: [],
    refusal: null,
    trust: null,
  };
  readonly tab = crypto.randomUUID();
  private readonly bus: BroadcastChannel | null;
  private root: HostControlClient | null = null;
  private owner: string | null = null;
  private leader: string | null = null;
  private term = 0;
  private epoch = 0;
  private ownerSeen = 0;
  private lockAbort: AbortController | null = null;
  private releaseLock: (() => void) | null = null;
  private stopRoot: (() => void) | null = null;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private readonly key: string,
    private readonly createRoot: () => HostControlClient,
  ) {
    try {
      this.bus = new BroadcastChannel(`spawn.daemon.v2:${key}`);
      this.bus.onmessage = ({ data }) => this.receive(data);
    } catch {
      this.bus = null;
    }
    this.heartbeat = setInterval(() => {
      if (!this.root && this.ownerSeen && Date.now() - this.ownerSeen > 6_000) {
        this.publish({ ...this.snapshot, state: "connecting", generation: null });
      }
      this.post({ type: "heartbeat" });
      if (this.root) this.announce();
    }, 2_000);
    this.post({ type: "hello" });
    this.elect();
  }

  getSnapshot = (): DaemonSnapshot => this.snapshot;

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.post({ type: "depart" });
    this.relinquish();
    clearInterval(this.heartbeat);
    this.bus?.close();
  }

  private elect(): void {
    if (this.closed || this.lockAbort) return;
    const abort = new AbortController();
    this.lockAbort = abort;
    void navigator.locks
      .request(`spawn.daemon.v2:${this.key}`, { signal: abort.signal }, async () => {
        if (this.closed || abort.signal.aborted) return;
        const termKey = `spawn.daemon.term:${this.key}`;
        const saved = Number(localStorage.getItem(termKey)) || 0;
        this.term = Math.max(Date.now(), saved + 1, this.term + 1);
        localStorage.setItem(termKey, String(this.term));
        this.leader = `${this.tab}:${this.term}`;
        this.epoch = 0;
        this.owner = null;
        this.root = this.createRoot();
        this.stopRoot = this.root.subscribe(() => this.announce());
        this.root.connect();
        await new Promise<void>((resolve) => {
          this.releaseLock = resolve;
        });
      })
      .catch(() => {
        if (!abort.signal.aborted && !this.closed)
          this.publish({
            ...this.snapshot,
            state: "error",
            error: "SPAWN D could not coordinate this browser's daemon connection.",
          });
      })
      .finally(() => {
        if (this.lockAbort === abort) this.lockAbort = null;
      });
  }

  private relinquish(): void {
    if (this.leader)
      this.post({
        type: "snapshot",
        owner: this.leader,
        term: this.term,
        snapshot: { ...this.snapshot, state: "connecting" },
      });
    this.stopRoot?.();
    this.stopRoot = null;
    this.root?.close();
    this.root = null;
    this.leader = null;
    this.releaseLock?.();
    this.releaseLock = null;
    this.lockAbort?.abort();
    this.lockAbort = null;
  }

  private announce(): void {
    const root = this.root;
    if (!root || !this.leader) return;
    if (
      this.snapshot.generation !== root.getConnectionGeneration() ||
      (this.snapshot.state === "ready" && root.getState() !== "ready")
    )
      this.epoch++;
    this.post({
      type: "snapshot",
      owner: this.leader,
      term: this.term,
      snapshot: {
        state: root.getState(),
        generation: root.getConnectionGeneration(),
        capabilities: [...root.getCapabilities()],
        refusal: root.getSignedRtcRefusal(),
        trust: root.getSignalingTrust(),
        info: root.getConnectionInfo(),
        error: root.getConnectionError(),
      },
    });
  }

  private publish(snapshot: DaemonSnapshot): void {
    this.snapshot = snapshot;
  }

  private post(message: Omit<Pre101Wire, "v" | "from">): void {
    const wire: Pre101Wire = { v: 1, from: this.tab, epoch: this.epoch, ...message };
    this.bus?.postMessage(wire);
    this.receive(wire);
  }

  private receive(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const message = raw as Pre101Wire;
    if (message.v !== 1 || typeof message.from !== "string" || typeof message.type !== "string")
      return;
    if (message.to && message.to !== this.tab) return;
    if (message.type === "snapshot" && message.owner && message.snapshot) {
      if (!Number.isSafeInteger(message.term) || (message.term ?? 0) < this.term) return;
      if (!Number.isSafeInteger(message.epoch) || (message.epoch ?? -1) < 0) return;
      if (message.term === this.term && this.owner && this.owner !== message.owner) return;
      if (message.term === this.term && (message.epoch ?? 0) < this.epoch) return;
      this.term = message.term ?? 0;
      this.ownerSeen = Date.now();
      this.owner = message.owner;
      this.epoch = message.epoch ?? 0;
      this.publish(message.snapshot);
      return;
    }
    if (!this.root || !this.leader) return;
    if (message.type === "hello") this.announce();
  }
}
const pre101Tabs: Pre101Tab[] = [];
function pre101Tab() {
  const old = new Pre101Tab("account:host", () => {
    const root = new Root();
    roots.push(root);
    return root as unknown as HostControlClient;
  });
  pre101Tabs.push(old);
  return old;
}
afterEach(() => {
  for (const old of pre101Tabs.splice(0)) old.close();
});

test("a waiting tab takes the lead from an owner on page code from before #101; what that tab still says is ignored, by tabs opened later too", async () => {
  jest.useFakeTimers();
  Root.reaches = "open";
  const old = pre101Tab();
  await within(() => roots.length === 1, 1_000);
  Root.reaches = "ready";
  const first = tab();
  const second = tab();
  await within(
    () => first.getSnapshot().state === "open" && second.getSnapshot().state === "open",
    3_000,
  );
  await advance(STUCK_LEAD_MS - 2_000, 500);
  expect(roots).toHaveLength(1);
  await within(() => roots.length === 2, 5_000);
  const healthy = roots[1];
  await within(
    () => first.getSnapshot().state === "ready" && second.getSnapshot().state === "ready",
    1_000,
  );

  // Deposed, the old tab keeps its peer and follows the new owner for its own
  // views; having copied that owner's term, it announces its own old name
  // under it.
  expect(roots[0].closed).toBe(false);
  expect(old.getSnapshot().generation).toBe(healthy.generation);
  await advance(4_000, 500);
  const owner = announcedFor(healthy);
  const zombie = (Bus.messages as Said[]).findLast(
    (message) => message.type === "snapshot" && message.from === old.tab,
  );
  expect(zombie?.term).toBe(owner?.term);
  expect(zombie?.owner).not.toBe(owner?.owner);

  // A tab that opens now (a new tab, a reload, a rebuilt connection) has
  // followed no one: it hears the old tab answer its hello too, and must
  // still follow the healthy owner.
  const fresh = tab();
  await within(() => fresh.getSnapshot().state === "ready", 3_000);
  expect(fresh.getSnapshot().generation).toBe(healthy.generation);
  const view = fresh.createChannel(label());
  await within(() => view.readyState === "open", 1_000);
  view.send("typed");
  await within(() => healthy.channels[0]?.sent.length === 1, 1_000);

  // However long the old tab goes on, nobody takes a ready link over.
  await advance(10 * 60_000, 500);
  expect(roots).toHaveLength(2);
  expect(healthy.closed).toBe(false);
  for (const each of [first, second, fresh])
    expect(each.getSnapshot().generation).toBe(healthy.generation);
});

test("an owner whose link never comes up starts a new one itself, keeping the lead; the next wait doubles", async () => {
  jest.useFakeTimers();
  Root.reaches = "open";
  const owner = tab();
  await within(() => roots.length === 1, 1_000);
  // A waiting tab with no word from the server of its own (a hidden tab's host
  // list is not polled): here only the owner can judge its own link.
  const waiting = tab(unheard);
  await within(() => waiting.getSnapshot().state === "open", 1_000);
  const before = announcedFor(roots[0]);
  await advance(STUCK_LEAD_MS - 2_000, 500);
  expect(roots).toHaveLength(1);
  await within(() => roots.length === 2, 5_000);
  expect(roots[0].closed).toBe(true);
  // The same tab leads under the same term, past the old connection's epoch;
  // the lock never moved, so the waiting tab is still waiting.
  await within(() => waiting.getSnapshot().generation === roots[1].generation, 1_000);
  const after = announcedFor(roots[1]);
  expect(after?.owner).toBe(before?.owner);
  expect(after?.term).toBe(before?.term);
  expect(after?.epoch).toBeGreaterThan(before?.epoch ?? 0);
  expect(owner.getSnapshot().generation).toBe(roots[1].generation);

  await advance(stuckBound(1) - 3_000, 500);
  expect(roots).toHaveLength(2);
  await within(() => roots.length === 3, 6_000);
  expect(roots[2].createdAt - roots[1].createdAt).toBeGreaterThanOrEqual(stuckBound(1));
});

test("a lone tab whose link never comes up starts it afresh, at a falling rate", async () => {
  jest.useFakeTimers();
  Root.reaches = "open";
  const only = tab();
  await within(() => roots.length === 1, 1_000);
  await within(() => roots.length === 2, STUCK_LEAD_MS + 5_000);
  expect(roots[0].closed).toBe(true);
  await within(() => only.getSnapshot().generation === roots[1].generation, 1_000);
  await advance(stuckBound(1) - 3_000, 500);
  expect(roots).toHaveLength(2);
});

test("no tab takes over while the host is offline, the server's word is old, or nobody is looking", async () => {
  jest.useFakeTimers();
  Root.reaches = "open";
  const start = Date.now();
  let word: () => number = unheard;
  tab(() => word());
  tab(() => word());
  await advance(20 * 60_000, 500);
  expect(roots).toHaveLength(1);
  // Online, but said before the link was lost: what a list that stopped
  // refreshing leaves behind, a network down for everyone among them.
  word = () => start - 1;
  await advance(20 * 60_000, 500);
  expect(roots).toHaveLength(1);
  // Fresh word, but both tabs are hidden.
  word = online;
  Object.assign(globalThis.document, { visibilityState: "hidden" });
  await advance(20 * 60_000, 500);
  expect(roots).toHaveLength(1);
  // Someone looks: the link has been stuck all along, so the attempt comes at once.
  Object.assign(globalThis.document, { visibilityState: "visible" });
  await within(() => roots.length === 2, 5_000);
});

test("a ready owner keeps the lead, and so do one slow within the bound and one with a verdict to show", async () => {
  jest.useFakeTimers();
  tab();
  const waiting = tab();
  await within(() => waiting.getSnapshot().state === "ready", 1_000);
  await advance(10 * 60_000, 500);
  expect(roots).toHaveLength(1);
  // The link drops and comes back just inside the bound.
  roots[0].setState("connecting");
  await advance(STUCK_LEAD_MS - 3_000, 500);
  roots[0].setState("ready");
  await advance(10 * 60_000, 500);
  expect(roots).toHaveLength(1);
  // Retrying with an error to show (here, an unreadable device key): another
  // tab would read the same store.
  roots[0].error = "SPAWN D could not load this browser's device key. Retrying…";
  roots[0].setState("connecting");
  await advance(10 * 60_000, 500);
  expect(roots).toHaveLength(1);
  // Past the bound with nothing to wait on, the waiting tab gets its attempt.
  roots[0].error = null;
  roots[0].setState("open");
  const lost = performance.now();
  await within(() => roots.length === 2, STUCK_LEAD_MS + 5_000);
  expect(performance.now() - lost).toBeGreaterThanOrEqual(STUCK_LEAD_MS);
});

test("two tabs on a link that never comes up pass the lead at a falling rate, never straight back", async () => {
  jest.useFakeTimers();
  Root.reaches = "open";
  tab();
  tab();
  await advance(32 * 60_000, 500);
  const gaps = roots.slice(1).map((root, n) => root.createdAt - roots[n].createdAt);
  expect(gaps.length).toBeGreaterThanOrEqual(5);
  expect(gaps.length).toBeLessThanOrEqual(7);
  for (const [n, gap] of gaps.entries()) expect(gap).toBeGreaterThanOrEqual(stuckBound(n));
  expect(roots.slice(0, -1).every((root) => root.closed)).toBe(true);
  // A link that works is left alone, and once it has worked for five
  // minutes, a channel answered on it, the row ends.
  const count = roots.length;
  const working = roots[count - 1];
  working.daemon = speaks;
  working.setState("ready");
  await within(() => connections.every((each) => each.getSnapshot().state === "ready"), 1_000);
  const heard = heardOn(connections[0].createChannel(label("ctl")));
  await within(() => heard.length === 1, 1_000);
  await advance(30 * 60_000, 500);
  expect(roots).toHaveLength(count);
  expect(localStorage.getItem("spawn.daemon.takeover:account:host")).toBeNull();
});

test("a machine that slept does not count its sleep against the owner's link", async () => {
  jest.useFakeTimers();
  tab();
  const waiting = tab();
  await within(() => waiting.getSnapshot().state === "ready", 1_000);
  // The link drops as the lid closes; for an hour no timer runs.
  roots[0].setState("open");
  jest.setSystemTime(Date.now() + 3_600_000);
  await advance(STUCK_LEAD_MS - 3_000, 500);
  expect(roots).toHaveLength(1);
  await within(() => roots.length === 2, 6_000);
});

test("a row of take-overs from an earlier episode does not hold up a new one", async () => {
  jest.useFakeTimers();
  // Five in a row, the last 25 minutes ago, never ended by a ready link: the
  // ten-minute wait it would ask for belongs to another episode.
  localStorage.setItem("spawn.daemon.takeover:account:host", `5:${Date.now() - 25 * 60_000}`);
  Root.reaches = "open";
  tab();
  tab();
  await within(() => roots.length === 1, 1_000);
  await within(() => roots.length === 2, STUCK_LEAD_MS + 5_000);
  expect(localStorage.getItem("spawn.daemon.takeover:account:host")).toStartWith("1:");
});

test("with local storage unusable a tab still leads, and backs off on its own", async () => {
  jest.useFakeTimers();
  const refuse = () => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: refuse, setItem: refuse, removeItem: refuse },
    configurable: true,
  });
  Root.reaches = "open";
  const only = tab();
  await within(() => roots.length === 1, 1_000);
  await within(() => only.getSnapshot().state === "open", 1_000);
  await advance(5_000, 500);
  expect(roots).toHaveLength(1);
  await within(() => roots.length === 2, STUCK_LEAD_MS + 5_000);
  await advance(stuckBound(1) - 3_000, 500);
  expect(roots).toHaveLength(2);
});

test("a tab that fails while holding the lock asks again on its next heartbeat, not in a spin", async () => {
  jest.useFakeTimers();
  let attempts = 0;
  const connection = new SharedDaemonConnection("account:host", () => {
    attempts++;
    if (attempts <= 3) throw new Error("no client today");
    const root = new Root();
    roots.push(root);
    return root as unknown as HostControlClient;
  });
  connections.push(connection);
  await advance(1_000, 10);
  expect(attempts).toBe(1);
  await within(() => connection.getSnapshot().state === "ready", 10_000);
  expect(attempts).toBe(4);
  expect(roots).toHaveLength(1);
});

test("a link whose offers the host keeps refusing is not taken over; one gone quiet is", async () => {
  jest.useFakeTimers();
  Root.reaches = "open";
  tab();
  tab();
  await within(() => roots.length === 1, 1_000);
  // The daemon answers every offer `failed`, as it does a device it has not
  // approved; the owner retries each time.
  const refusing = setInterval(() => {
    roots[0].failedAt = Date.now();
    roots[0].setState("connecting");
    roots[0].setState("open");
  }, 2_000);
  await advance(10 * 60_000, 500);
  expect(roots).toHaveLength(1);
  clearInterval(refusing);
  const quiet = performance.now();
  await within(() => roots.length === 2, 60_000);
  expect(performance.now() - quiet).toBeGreaterThanOrEqual(STUCK_LEAD_MS);
});

// One row for every replacement of a host's connection that is not working:
// take-overs and the watch's rebuilds, never Retry (#186).
const ROW = "spawn.daemon.takeover:account:host";
function storedRow(): { count: number; at: number } | null {
  const stored = localStorage.getItem(ROW);
  if (stored === null) return null;
  const [count, at] = stored.split(":").map(Number);
  return { count, at };
}
/** Open terminal channels from `tab` until `until` holds or `ms` pass, as a
 *  view does that keeps retrying; each one is closed at once on a peer that
 *  cannot create channels. */
async function keepOpening(tab: SharedDaemonConnection, ms: number, until = () => false) {
  const end = Date.now() + ms;
  while (Date.now() < end && !until()) {
    if (tab.getSnapshot().state === "ready") tab.createChannel(label("ctl"));
    await advance(2_000, 500);
  }
}

test("a rebuild, the owner then starting its link afresh, and a rebuild again are paced as one row", async () => {
  jest.useFakeTimers();
  // The owner judges its own link; the waiting tab hears nothing from the server.
  tab();
  const waiting = tab(unheard);
  await within(() => waiting.getSnapshot().state === "ready", 1_000);
  const first = roots[0];
  first.daemon = speaks;
  // The peer cannot create a channel while ready: rebuilt at once, the first
  // in the row; and its replacement never comes up.
  first.cannotCreate = "ready";
  first.readyAfterRebuild = false;
  waiting.createChannel(label("ctl"));
  await advance(10, 1);
  expect(first.rebuilds).toBe(1);
  const rebuilt = storedRow();
  expect(rebuilt?.count).toBe(1);
  // The owner starts a new connection itself, but only once the bound for a
  // second in a row has passed since the rebuild, not thirty seconds after.
  await within(() => roots.length === 2, stuckBound(1) + 5_000);
  expect(Date.now() - (rebuilt?.at ?? 0)).toBeGreaterThanOrEqual(stuckBound(1));
  const restarted = storedRow();
  expect(restarted?.count).toBe(2);
  // The new connection, under a new watch, cannot create channels either:
  // its first rebuild is the third in the row, and waits for it: a minute,
  // not at once as a new watch's first would.
  const second = roots[1];
  await within(() => waiting.getSnapshot().generation === second.generation, 1_000);
  second.daemon = speaks;
  second.cannotCreate = "ready";
  await keepOpening(waiting, stuckBound(1) - 3_000);
  expect(second.rebuilds).toBe(0);
  await keepOpening(waiting, 10_000, () => second.rebuilds > 0);
  expect(second.rebuilds).toBe(1);
  expect(Date.now() - (restarted?.at ?? 0)).toBeGreaterThanOrEqual(stuckBound(1));
  expect(storedRow()?.count).toBe(3);
  expect(String(warn.mock.calls.at(-1)?.[0])).toContain("(3 in a row)");
});

test("a waiting tab's take-over right after the owner's rebuild waits the bound the rebuild set", async () => {
  jest.useFakeTimers();
  // Only the waiting tab hears the server say the host is online.
  tab(unheard);
  const waiting = tab();
  await within(() => waiting.getSnapshot().state === "ready", 1_000);
  const first = roots[0];
  first.cannotCreate = "ready";
  first.readyAfterRebuild = false;
  waiting.createChannel(label("ctl"));
  await advance(10, 1);
  expect(first.rebuilds).toBe(1);
  const rebuiltAt = storedRow()?.at ?? 0;
  await advance(stuckBound(1) - 3_000, 500);
  expect(roots).toHaveLength(1);
  await within(() => roots.length === 2, 6_000);
  expect(Date.now() - rebuiltAt).toBeGreaterThanOrEqual(stuckBound(1));
  expect(storedRow()?.count).toBe(2);
});

test("rebuilds for a fault each new peer has back off by the row: at once, then 30 s, 1, 2, 4, 8 and 10 minutes", async () => {
  const { follower, root } = await readyPair();
  root.daemon = speaks;
  // Every peer, the replacements too, cannot create a terminal's channel.
  const rebuildPeer = root.rebuildPeer.bind(root);
  const rebuiltAt: number[] = [];
  root.rebuildPeer = () => {
    const rebuilt = rebuildPeer();
    if (rebuilt) rebuiltAt.push(Date.now());
    root.cannotCreate = "terminals";
    return rebuilt;
  };
  root.cannotCreate = "terminals";
  await keepOpening(follower, 40 * 60_000);
  const gaps = rebuiltAt.slice(1).map((at, n) => at - rebuiltAt[n]);
  expect(gaps.length).toBeGreaterThanOrEqual(5);
  for (const [n, gap] of gaps.entries()) {
    expect(gap).toBeGreaterThanOrEqual(stuckBound(n));
    expect(gap).toBeLessThan(stuckBound(n) + 3_000);
  }
  expect(gaps.slice(0, 5).map((gap) => Math.floor(gap / 1000))).toEqual([30, 60, 120, 240, 480]);
  expect(gaps.slice(5).every((gap) => gap >= STUCK_LEAD_CAP_MS)).toBe(true);
});

/** A tab still open on page code from before the row was shared (f8e00ed3 and
 *  earlier): whenever its link becomes ready, it deletes the row. */
function olderTab() {
  const older = connect();
  let wasReady = false;
  older.subscribe(() => {
    const ready = older.getSnapshot().state === "ready";
    if (ready && !wasReady) localStorage.removeItem(ROW);
    wasReady = ready;
  });
  return older;
}

/** When the owner rebuilds, over `ms`, for a fault every new peer has: a
 *  channel acceptor that never answers, or terminal channels that cannot be
 *  created. A view keeps retrying meanwhile, as one does. */
async function rebuildsFor(fault: "silent" | "uncreatable", withOlderTab: boolean, ms: number) {
  const { follower, root } = await readyPair();
  if (withOlderTab) {
    const older = olderTab();
    await within(() => older.getSnapshot().state === "ready", 1_000);
  }
  const rebuildPeer = root.rebuildPeer.bind(root);
  const rebuiltAt: number[] = [];
  root.rebuildPeer = () => {
    const rebuilt = rebuildPeer();
    if (rebuilt) rebuiltAt.push(Date.now());
    if (fault === "uncreatable") root.cannotCreate = "terminals";
    return rebuilt;
  };
  if (fault === "uncreatable") {
    root.daemon = speaks;
    root.cannotCreate = "terminals";
  }
  let told = false;
  follower.subscribe(() => {
    if (follower.getSnapshot().cannotOpen) told = true;
  });
  await keepOpening(follower, ms);
  return { gaps: rebuiltAt.slice(1).map((at, n) => at - rebuiltAt[n]), told };
}

test("a tab on older page code that deletes the row whenever its link is ready cannot collapse the bound", async () => {
  for (const fault of ["silent", "uncreatable"] as const) {
    const runs: number[][] = [];
    for (const withOlderTab of [false, true]) {
      const { gaps, told } = await rebuildsFor(fault, withOlderTab, 20 * 60_000);
      expect(gaps.length).toBeGreaterThanOrEqual(4);
      expect(gaps.length).toBeLessThanOrEqual(6);
      for (const [n, gap] of gaps.entries()) expect(gap).toBeGreaterThanOrEqual(stuckBound(n));
      // And the person is still told, at the third.
      expect(told).toBe(true);
      runs.push(gaps);
      for (const connection of connections.splice(0)) connection.close();
      roots.length = 0;
      localStorage.removeItem(ROW);
    }
    // The older tab changes nothing about the rhythm.
    expect(runs[1]).toEqual(runs[0]);
  }
});

test("a tab that loses the lead forgets its own count: leading again after the row was ended, it starts from nothing", async () => {
  jest.useFakeTimers();
  const a = tab();
  const aBus = [...Bus.instances].at(-1)!;
  await within(() => a.getSnapshot().state === "ready", 1_000);
  const b = tab();
  await within(() => b.getSnapshot().state === "ready", 1_000);
  // A makes its fifth replacement in a row: four before it, the last five
  // minutes ago, so this one is due at once.
  localStorage.setItem(ROW, `4:${Date.now() - 5 * 60_000}`);
  const first = roots[0];
  first.daemon = speaks;
  first.cannotCreate = "ready";
  a.createChannel(label("ctl"));
  await advance(10, 1);
  expect(first.rebuilds).toBe(1);
  expect(storedRow()?.count).toBe(5);
  // A hangs, and B, which a person is looking at, takes the lead.
  Bus.hung.add(aBus);
  await within(() => roots.length === 2, 30_000);
  Bus.hung.delete(aBus);
  const second = roots[1];
  second.daemon = speaks;
  await within(
    () => a.getSnapshot().generation === second.generation && a.getSnapshot().state === "ready",
    5_000,
  );
  // B's connection works for five minutes, a channel answered: B ends the row.
  const heard = heardOn(b.createChannel(label("ctl")));
  await within(() => heard.length === 1, 1_000);
  await advance(ROW_ENDS_AFTER_WORKING_MS + 5_000, 500);
  expect(storedRow()).toBeNull();
  // B is closed. A leads again, well within twenty minutes of its own last
  // write, and nothing of its old count comes back.
  b.close();
  await within(() => roots.length === 3 && a.getSnapshot().state === "ready", 5_000);
  const third = roots[2];
  await advance(2_500, 500);
  expect(a.getSnapshot().cannotOpen).toBeUndefined();
  // A new fault is the first of a new row: replaced at once.
  third.daemon = speaks;
  third.cannotCreate = "ready";
  a.createChannel(label("ctl"));
  await advance(10, 1);
  expect(third.rebuilds).toBe(1);
  expect(storedRow()?.count).toBe(1);
  expect(String(warn.mock.calls.at(-1)?.[0])).toContain("(1 in a row)");
});

test("the row ends after five working minutes: not on becoming ready, and a suspicion starts them again", async () => {
  const { follower, root } = await readyPair();
  root.daemon = speaks;
  root.cannotCreate = "ready";
  follower.createChannel(label("ctl"));
  await within(() => root.rebuilds === 1, 1_000);
  await within(() => follower.getSnapshot().state === "ready", 1_000);
  // Ready and quiet for longer than five minutes, but no channel has been
  // answered on it: that says nothing about whether one opens.
  await advance(ROW_ENDS_AFTER_WORKING_MS + 30_000, 500);
  expect(storedRow()?.count).toBe(1);
  // A slow session: its channel is suspected after ten seconds, and the
  // probe is answered at once, which stands the watch down.
  root.daemon = (dc) => {
    if (dc.label.startsWith("spawn.host.ctl/")) speaks(dc);
  };
  follower.createChannel(label("ctl"));
  await within(() => root.probes().length === 1);
  await advance(ROW_ENDS_AFTER_WORKING_MS - 5_000, 500);
  expect(storedRow()?.count).toBe(1);
  await advance(10_000, 500);
  expect(storedRow()).toBeNull();
  expect(root.rebuilds).toBe(1);
});

test("a row a tab on older page code wrote is honoured, and what this one writes it can read", async () => {
  const { follower, root } = await readyPair();
  // Two take-overs in a row by a tab on older page code, the last one just
  // now, in the format it writes.
  localStorage.setItem(ROW, `2:${Date.now()}`);
  const writtenAt = Date.now();
  root.daemon = speaks;
  root.cannotCreate = "ready";
  await keepOpening(follower, stuckBound(1) - 3_000);
  expect(root.rebuilds).toBe(0);
  await keepOpening(follower, 10_000, () => root.rebuilds > 0);
  expect(root.rebuilds).toBe(1);
  expect(Date.now() - writtenAt).toBeGreaterThanOrEqual(stuckBound(1));
  expect(localStorage.getItem(ROW)).toMatch(/^3:\d+$/);
});

test("Retry, or a change of host approvals, is never held back by the bound and never counts in the row", async () => {
  const { follower, root } = await readyPair();
  // Three replacements in a row, the last just now: the next would wait a minute.
  const row = `3:${Date.now()}`;
  localStorage.setItem(ROW, row);
  for (let press = 1; press <= 5; press++) {
    follower.retry();
    await advance(10, 1);
    expect(root.retryCalls).toBe(press);
  }
  expect(localStorage.getItem(ROW)).toBe(row);
  // An approval retry that finds nothing refused does nothing at all.
  follower.retry(true);
  await advance(10, 1);
  expect(root.retryCalls).toBe(5);
  expect(localStorage.getItem(ROW)).toBe(row);
});

test("Retry pressed three times, with no replacement for failure, tells the person nothing", async () => {
  const { follower, root } = await readyPair();
  for (let press = 0; press < 3; press++) {
    follower.retry();
    await advance(10, 1);
    root.setState("ready");
    await advance(2_500, 500);
  }
  expect(storedRow()).toBeNull();
  expect(follower.getSnapshot().cannotOpen).toBeUndefined();
});

test("three replacements in a row that did not work are told, in every tab, until a channel opens", async () => {
  const { owner, follower, root } = await readyPair();
  root.daemon = speaks;
  // Every peer, the replacements too, cannot create a terminal's channel.
  const rebuildPeer = root.rebuildPeer.bind(root);
  root.rebuildPeer = () => {
    const rebuilt = rebuildPeer();
    root.cannotCreate = "terminals";
    return rebuilt;
  };
  root.cannotCreate = "terminals";
  const told: number[] = [];
  follower.subscribe(() => {
    if (follower.getSnapshot().cannotOpen && told.length === 0) told.push(root.rebuilds);
  });
  await keepOpening(follower, 10 * 60_000, () => root.rebuilds === 2);
  // Two in a row: not yet.
  await advance(5_000, 500);
  expect(root.rebuilds).toBe(2);
  expect(follower.getSnapshot().cannotOpen).toBeUndefined();
  expect(owner.getSnapshot().cannotOpen).toBeUndefined();
  // The third: in the owner and in the waiting tab, from the owner's snapshot,
  // while the new peer comes up and again once a terminal fails on it.
  await keepOpening(follower, 10 * 60_000, () => root.rebuilds === 3);
  await within(() => follower.getSnapshot().state === "ready", 1_000);
  expect(told).toEqual([3]);
  await keepOpening(follower, 4_000);
  expect(follower.getSnapshot().cannotOpen).toBe(true);
  expect(owner.getSnapshot().cannotOpen).toBe(true);
  // It stays while nothing is answered, and the slow attempts carry on.
  await advance(60_000, 500);
  expect(follower.getSnapshot().cannotOpen).toBe(true);

  // The fault clears and a channel opens: the text goes at once, not at the
  // next heartbeat or after five minutes; the row itself waits its five.
  root.cannotCreate = false;
  const heard = heardOn(follower.createChannel(label("ctl")));
  await within(() => heard.length === 1, 1_000);
  await advance(20, 1);
  expect(follower.getSnapshot().cannotOpen).toBeUndefined();
  expect(owner.getSnapshot().cannotOpen).toBeUndefined();
  expect(storedRow()?.count).toBe(3);
});

test("Retry replaces a connection that reads as ready, at once, and the text stays until one works", async () => {
  const { follower, root } = await readyPair();
  localStorage.setItem(ROW, `3:${Date.now()}`);
  // A terminal goes unanswered on the ready link: trouble, so the person is told.
  follower.createChannel(label("ctl"));
  await advance(T.unansweredMs + 2_500, 500);
  expect(follower.getSnapshot().cannotOpen).toBe(true);
  expect(follower.getSnapshot().state).toBe("ready");
  follower.retry();
  await advance(10, 1);
  expect(root.retryCalls).toBe(1);
  expect(storedRow()?.count).toBe(3);
  expect(follower.getSnapshot().cannotOpen).toBe(true);
});

test("on a ready link the sentence waits for trouble since it came up; on one that is not ready it shows as before", async () => {
  const { follower, root } = await readyPair();
  // Three replacements in a row, the last just now, nothing answered since.
  localStorage.setItem(ROW, `3:${Date.now()}`);
  // Ready, and nothing has failed on it: not known to be failing.
  await advance(60_000, 500);
  expect(follower.getSnapshot().state).toBe("ready");
  expect(follower.getSnapshot().cannotOpen).toBeUndefined();
  // Not ready: shown, as before.
  root.setState("open");
  await advance(10, 1);
  expect(follower.getSnapshot().cannotOpen).toBe(true);
  // Ready again: a new readiness, not known to be failing either.
  root.setState("ready");
  await advance(2_500, 500);
  expect(follower.getSnapshot().cannotOpen).toBeUndefined();
  // A terminal goes unanswered on it: trouble since it came up, so shown.
  follower.createChannel(label("ctl"));
  await advance(T.unansweredMs - 1_000, 500);
  expect(follower.getSnapshot().cannotOpen).toBeUndefined();
  await advance(3_500, 500);
  expect(follower.getSnapshot().cannotOpen).toBe(true);
  // So is a terminal that cannot be created, at once, after the next readiness.
  root.setState("open");
  root.setState("ready");
  await advance(2_500, 500);
  expect(follower.getSnapshot().cannotOpen).toBeUndefined();
  root.cannotCreate = "terminals";
  follower.createChannel(label("ctl"));
  await advance(2_500, 500);
  expect(follower.getSnapshot().cannotOpen).toBe(true);
  // An answer still clears it.
  root.cannotCreate = false;
  root.daemon = speaks;
  const heard = heardOn(follower.createChannel(label("ctl")));
  await within(() => heard.length === 1, 1_000);
  await advance(20, 1);
  expect(follower.getSnapshot().cannotOpen).toBeUndefined();
});

test("a host with no room for another connection is its answer: no take-over, no rebuild, nothing in the row", async () => {
  jest.useFakeTimers();
  Root.reaches = "open";
  tab();
  tab();
  await within(() => roots.length === 1, 1_000);
  // As HostControlClient reports a `capacity` answer: its text to show while
  // it retries on its own backoff, never a refused offer.
  const full = setInterval(() => {
    roots[0].error = HOST_FULL_MESSAGE;
    roots[0].setState("connecting");
    roots[0].setState("open");
  }, 2_000);
  await advance(20 * 60_000, 500);
  clearInterval(full);
  expect(roots).toHaveLength(1);
  expect(roots[0].rebuilds).toBe(0);
  expect(storedRow()).toBeNull();
  for (const each of connections) {
    expect(each.getSnapshot().error).toBe(HOST_FULL_MESSAGE);
    expect(each.getSnapshot().offerFailedAt).toBeUndefined();
    expect(each.getSnapshot().refusal).toBeNull();
  }
});

// Retiring a connection before it is old (#184, #186).
/** Open and close terminal channels from `tab` until the owner has created
 *  `total` on the peer, as views opening and closing over a long day do. */
async function spendUntil(tab: SharedDaemonConnection, root: Root, total: number) {
  while (root.asked.length < total) {
    const batch = Math.min(200, total - root.asked.length);
    const views = Array.from({ length: batch }, () => tab.createChannel(label("pty")));
    for (let turn = 0; turn < 6; turn++) await Promise.resolve();
    for (const view of views) view.close();
    for (let turn = 0; turn < 6; turn++) await Promise.resolve();
  }
  expect(root.asked.length).toBe(total);
}
/** A terminal whose shell keeps printing: data on one of the peer's channels
 *  every few seconds. */
async function busyShell(tab: SharedDaemonConnection, root: Root) {
  const view = tab.createChannel(label("pty"));
  await within(() => view.readyState === "open", 1_000);
  const channel = root.channels.at(-1)!;
  const printing = setInterval(() => channel.onmessage?.({ data: "output" }), 5_000);
  return () => clearInterval(printing);
}

test("a peer that has created 4,000 channels is retired once, at a quiet moment, and it is no failure", async () => {
  const { follower, root } = await readyPair();
  const seen: DaemonSnapshot[] = [];
  follower.subscribe(() => seen.push(follower.getSnapshot()));
  const before = root.generation;
  await spendUntil(follower, root, RETIRE_AFTER_CHANNELS - 1);
  await advance(RETIRE_QUIET_MS + 5_000, 500);
  expect(root.rebuilds).toBe(0);
  await spendUntil(follower, root, RETIRE_AFTER_CHANNELS);
  await advance(2_500, 500);
  expect(root.rebuilds).toBe(1);
  expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
    "SPAWN D: host host-under-test: retiring its connection before it is old " +
      "(4,000 channels created on it, at a quiet moment); making a new connection.",
  );
  // Views open again on the new peer, as after any rebuild.
  await within(
    () => follower.getSnapshot().state === "ready" && follower.getSnapshot().generation !== before,
    1_000,
  );
  root.daemon = speaks;
  const heard = heardOn(follower.createChannel(label("ctl")));
  await within(() => heard.length === 1, 1_000);
  // Not counted, not told, not shown as a rebuild; and the new peer starts
  // its count from nothing.
  expect(storedRow()).toBeNull();
  expect(seen.some((snapshot) => snapshot.cannotOpen || snapshot.rebuilding)).toBe(false);
  await advance(10 * 60_000, 500);
  expect(root.rebuilds).toBe(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

test("with no quiet moment a peer waits for one past 4,000 channels, and is retired anyway at 6,000", async () => {
  const { follower, root } = await readyPair();
  const stop = await busyShell(follower, root);
  await spendUntil(follower, root, RETIRE_AFTER_CHANNELS + 500);
  await advance(10 * 60_000, 500);
  expect(root.rebuilds).toBe(0);
  await spendUntil(follower, root, RETIRE_ANYWAY_AFTER_CHANNELS - 1);
  await advance(10_000, 500);
  expect(root.rebuilds).toBe(0);
  await spendUntil(follower, root, RETIRE_ANYWAY_AFTER_CHANNELS);
  await advance(2_500, 500);
  expect(root.rebuilds).toBe(1);
  expect(String(warn.mock.calls.at(-1)?.[0])).toContain(
    "(6,000 channels created on it, with no quiet moment)",
  );
  stop();
});

test("a peer ready for 20 hours is retired at a quiet moment; one never quiet, at 24", async () => {
  const quiet = await readyPair();
  await advance(RETIRE_AFTER_READY_MS - 60_000, 5_000);
  expect(quiet.root.rebuilds).toBe(0);
  await advance(65_000, 5_000);
  expect(quiet.root.rebuilds).toBe(1);
  expect(String(warn.mock.calls.at(-1)?.[0])).toContain("(ready for 20 hours, at a quiet moment)");
  for (const connection of connections.splice(0)) connection.close();
  roots.length = 0;
  warn.mockClear();

  const busy = await readyPair();
  const stop = await busyShell(busy.follower, busy.root);
  await advance(RETIRE_ANYWAY_AFTER_READY_MS - 60_000, 5_000);
  expect(busy.root.rebuilds).toBe(0);
  await advance(65_000, 5_000);
  expect(busy.root.rebuilds).toBe(1);
  expect(String(warn.mock.calls.at(-1)?.[0])).toContain(
    "(ready for 24 hours, with no quiet moment)",
  );
  expect(storedRow()).toBeNull();
  stop();
});

test("a peer is not retired while the row has a replacement for failure in it", async () => {
  const { follower, root } = await readyPair();
  // A rebuild a moment ago, by this tab or another: the row has not ended.
  const row = `1:${Date.now()}`;
  localStorage.setItem(ROW, row);
  await spendUntil(follower, root, RETIRE_ANYWAY_AFTER_CHANNELS);
  await advance(RETIRE_QUIET_MS + 60_000, 500);
  expect(root.rebuilds).toBe(0);
  // Once the row reads as none (here it ages out), the retirement goes ahead,
  // and adds nothing to the row.
  await advance(20 * 60_000, 500);
  expect(root.rebuilds).toBe(1);
  expect(localStorage.getItem(ROW)).toBe(row);
});

// Chrome runs the timers of a tab hidden for more than five minutes about once
// a minute, unless the page holds an open data channel; a waiting tab holds
// none (https://developer.chrome.com/blog/timer-throttling-in-chrome-88).
// Messages still reach it at once.
const THROTTLED_MS = 60_000;
const LEASE_MS = 12_000;
/** A waiting tab whose own timers run as Chrome runs a long-hidden tab's. */
function throttledTab() {
  const running = globalThis.setInterval;
  const throttled = ((handler: () => void, _ms?: number) =>
    running(handler, THROTTLED_MS)) as unknown as typeof setInterval;
  globalThis.setInterval = throttled;
  const before = Bus.messages.length;
  try {
    const connection = connect();
    const bus = [...Bus.instances].at(-1)!;
    const id = (Bus.messages[before] as Said).from;
    return { connection, bus, id };
  } finally {
    globalThis.setInterval = running;
  }
}
function saidBy(id: string) {
  return (Bus.messages as Said[]).filter((message) => message.from === id);
}

test("a background tab whose timers run once a minute keeps its channels; one that stops answering loses them at the lease", async () => {
  jest.useFakeTimers();
  connect();
  const waiting = throttledTab();
  await within(() => waiting.connection.getSnapshot().state === "ready", 1_000);
  const root = roots[0];
  Object.assign(globalThis.document, { visibilityState: "hidden" });
  // A quiet shell: nothing arrives on its channels to acknowledge.
  const view = waiting.connection.createChannel(label("pty"));
  await within(() => view.readyState === "open", 1_000);
  // When the owner last heard this tab.
  let lastWord = performance.now();
  const post = waiting.bus.postMessage.bind(waiting.bus);
  waiting.bus.postMessage = (data: unknown) => {
    if (!Bus.hung.has(waiting.bus)) lastWord = performance.now();
    post(data);
  };
  const said = saidBy(waiting.id).length;

  await advance(10 * 60_000, 500);
  expect(view.readyState).toBe("open");
  expect(root.channels[0].readyState).toBe("open");
  // It renewed the lease on the owner's word, at most every few seconds.
  expect(saidBy(waiting.id).length - said).toBeLessThanOrEqual(
    (10 * 60_000) / 4_000 + 2 * ((10 * 60_000) / THROTTLED_MS) + 2,
  );

  // A tab that stops answering altogether, hung or gone without a word,
  // loses them when the lease since its last word runs out, at the owner's
  // next heartbeat.
  Bus.hung.add(waiting.bus);
  await advance(lastWord + LEASE_MS - 100 - performance.now(), 50);
  expect(root.channels[0].readyState).toBe("open");
  await advance(2_000 + 200, 50);
  expect(root.channels[0].readyState).toBe("closed");
});

test("a waiting tab that is shown renews its lease at once, not on its next timer", async () => {
  jest.useFakeTimers();
  connect();
  const waiting = throttledTab();
  await within(() => waiting.connection.getSnapshot().state === "ready", 1_000);
  Object.assign(globalThis.document, { visibilityState: "hidden" });
  await advance(1_000);
  const said = saidBy(waiting.id).length;
  Object.assign(globalThis.document, { visibilityState: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  const renewed = saidBy(waiting.id).slice(said);
  expect(renewed.map((message) => message.type)).toEqual(["heartbeat"]);
});

test("a hidden stale owner relaying another tab's traffic does not reload quietly; after 30 quiet seconds it may", async () => {
  const { owner, follower, root } = await readyPair();
  root.daemon = speaks;
  // Another tab's upload, relayed by the owner.
  const upload = follower.createChannel(label("ctl"));
  await within(() => upload.readyState === "open", 1_000);
  expect(ownsConnection()).toBe(true);
  const kept = new Map<string, string>([
    [
      "spawn.release.behindSince",
      JSON.stringify({ buildId: "old-build", since: Date.now() - QUIET_RELOAD_BEHIND_MS }),
    ],
  ]);
  let skew = 0;
  let reloads = 0;
  const quiet = new QuietReload({
    buildId: "old-build",
    reloadDidNotTake: false,
    hidden: () => true,
    busy: inFlight,
    ownsConnection,
    checkBehind: async () => true,
    reload: () => {
      reloads += 1;
    },
    storage: {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    },
    random: () => 0,
    now: () => Date.now() + skew,
  });
  // Hidden for five minutes already, and behind for six hours.
  skew = QUIET_RELOAD_HIDDEN_MS;
  try {
    for (let second = 0; second < 20 * 60; second += 5) {
      upload.send("chunk");
      if (second % 300 === 0) quiet.observe(true);
      await advance(5_000, 500);
      expect(inFlight()).toBe(true);
    }
    expect(reloads).toBe(0);
    // Quiet for thirty seconds: no tab's channel has carried anything.
    await advance(RETIRE_QUIET_MS, 500);
    expect(inFlight()).toBe(false);
    quiet.observe(true);
    // An owner reloads last: 10 to 15 minutes after the check that starts it.
    await advance(QUIET_RELOAD_OWNER_WAIT_MS - 1_000, 500);
    expect(reloads).toBe(0);
    await advance(2_000, 500);
    expect(reloads).toBe(1);
  } finally {
    quiet.stop();
  }
  // Closed, a connection is asked nothing more: the tab that took the lead
  // owned it next, and once that one closes nothing here owns or relays.
  owner.close();
  await within(() => follower.getSnapshot().state === "ready", 1_000);
  follower.close();
  expect(ownsConnection()).toBe(false);
  expect(inFlight()).toBe(false);
});
