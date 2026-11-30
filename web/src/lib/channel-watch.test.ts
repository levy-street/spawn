import { afterEach, beforeEach, expect, jest, type Mock, spyOn, test } from "bun:test";
import {
  CHANNEL_WATCH_TIMING,
  ChannelOpenWatch,
  REBUILDING_MESSAGE,
  type WatchedPeer,
} from "./channel-watch";

// Every test runs on fake timers with the production timings: what is
// asserted is exactly what a person's browser would do, without wall-clock
// sleeps that a loaded runner could stretch.
const T = CHANNEL_WATCH_TIMING;
const SUSPECT = T.unansweredMs;
const PROOF = 2 * T.probeMs;

class Probe {
  closed = false;
  onmessage: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly label: string) {}
  close() {
    this.closed = true;
  }
}

class Peer implements WatchedPeer {
  probes: Probe[] = [];
  pings = 0;
  /** How the root answers a ping: at once, after a delay, never, or not sent at all. */
  root: "answers" | "silent" | "fails" | number = "answers";
  /** After how long the n-th probe hears a hello; null, never. */
  hello: (index: number) => number | null = () => null;
  rebuiltAt: number[] = [];
  onRebuild: () => void = () => {};
  /** Whether the bound shared with every other replacement allows one now
   *  (`daemon-connection.ts` keeps it; here a test says). */
  allowed = true;
  /** Every answer and suspicion the watch reported, in order. */
  seen: Array<"answered" | "suspected"> = [];
  /** Whether the peer reads as ready, and whether a channel can be created on
   *  it: a connected peer with no stream id left to give cannot (#184). */
  isReady = true;
  creates = true;
  creations = 0;
  ready() {
    return this.isReady;
  }
  mayRebuild() {
    return this.allowed;
  }
  saw(evidence: "answered" | "suspected") {
    this.seen.push(evidence);
  }
  openProbe(label: string) {
    this.creations++;
    if (!this.creates) throw new DOMException("RTCDataChannel creation failed", "OperationError");
    const probe = new Probe(label);
    const delay = this.hello(this.probes.length);
    this.probes.push(probe);
    if (delay !== null) setTimeout(() => probe.onmessage?.(), delay);
    return probe as unknown as RTCDataChannel;
  }
  ping(timeoutMs: number) {
    this.pings++;
    const root = this.root;
    if (root === "answers") return Promise.resolve({ pong: true });
    if (root === "fails") return Promise.reject(new Error("not ready"));
    return new Promise((resolve, reject) => {
      if (typeof root === "number" && root < timeoutMs) setTimeout(() => resolve({}), root);
      else setTimeout(() => reject(new Error("timed out")), timeoutMs);
    });
  }
  rebuild() {
    if (!this.allowed) return 0;
    this.rebuiltAt.push(performance.now());
    this.onRebuild();
    return this.rebuiltAt.length;
  }
}

const ctl = () => `spawn.ctl/${crypto.randomUUID()}/${crypto.randomUUID()}/${crypto.randomUUID()}`;
const pty = () => `spawn.pty/${crypto.randomUUID()}/${crypto.randomUUID()}/${crypto.randomUUID()}`;

/** Move the fake clock, letting promise callbacks run between timers. */
async function advance(ms: number, step = 50) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    jest.advanceTimersByTime(Math.min(step, end - performance.now()));
    for (let turn = 0; turn < 6; turn++) await Promise.resolve();
  }
}

let warn: Mock<typeof console.warn>;
const watches: ChannelOpenWatch[] = [];
function watching(peer: Peer) {
  const watch = new ChannelOpenWatch(peer, "host-under-test", T);
  watches.push(watch);
  return watch;
}
beforeEach(() => {
  jest.useFakeTimers();
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  for (const watch of watches.splice(0)) watch.close();
  jest.useRealTimers();
  warn.mockRestore();
});

test("the production timings keep the order the trigger depends on", () => {
  // A terminal gives up on an open after ten seconds; a give-up that late
  // has to count, and the watch's own deadline must not come after it.
  expect(T.abandonedAfterMs).toBeLessThan(10_000);
  expect(T.unansweredMs).toBeLessThanOrEqual(10_000);
  // A silent root, the path a merely slow host could reach, asks for the most.
  expect(T.rootSilenceMs).toBeGreaterThan(T.probeMs);
  // The wait between rebuilds is not the watch's: it is the row every
  // replacement shares (daemon-connection.test.ts).
  expect(Object.keys(T).sort()).toEqual([
    "abandonedAfterMs",
    "probeMs",
    "rootSilenceMs",
    "unansweredMs",
  ]);
});

test("the notice says the same as the phone's, word for word", () => {
  expect(REBUILDING_MESSAGE).toBe(
    "The connection stopped opening new terminals and tools. SPAWN D is making a new one.",
  );
});

test("a real wedge: two silent probes while the root answers rebuild, thirty seconds after the open", async () => {
  const peer = new Peer();
  watching(peer).opened("stuck", ctl());
  const opened = performance.now();
  await advance(SUSPECT);
  expect(peer.probes).toHaveLength(1);
  await advance(T.probeMs);
  expect(peer.probes).toHaveLength(2);
  expect(peer.pings).toBe(1);
  // The root answered at once; the second probe still gets its full window.
  await advance(T.probeMs - 100);
  expect(peer.rebuiltAt).toHaveLength(0);
  await advance(100);
  expect(peer.rebuiltAt).toEqual([opened + SUSPECT + PROOF]);
  expect(peer.probes.every((probe) => probe.closed)).toBe(true);
  expect(String(warn.mock.calls[0]?.[0])).toBe(
    "SPAWN D: host host-under-test: no new channel opens on its connection (one waited 10.0 s, " +
      "two probes 20.0 s, while the root channel answered a ping in 0 ms); " +
      "making a new connection (1 in a row).",
  );
});

test("a hello slower than the pong on a working peer stands the watch down", async () => {
  // The first probe's hello comes five seconds after the root's pong; or only
  // the second probe is answered, late in its window.
  for (const hello of [
    (index: number) => (index === 0 ? T.probeMs + 5_000 : null),
    (index: number) => (index === 1 ? T.probeMs - 2_000 : null),
  ]) {
    const peer = new Peer();
    peer.hello = hello;
    watching(peer).opened("slow", ctl());
    await advance(SUSPECT + PROOF + 2 * T.rootSilenceMs);
    expect(peer.pings).toBe(1);
    expect(peer.rebuiltAt).toHaveLength(0);
    expect(peer.probes.every((probe) => probe.closed)).toBe(true);
  }
  // A hello slower than both windows is what patience cannot tell from a
  // wedge: that one host is rebuilt.
  const slowest = new Peer();
  slowest.hello = (index) => (index === 0 ? PROOF + 1_000 : null);
  watching(slowest).opened("slowest", ctl());
  await advance(SUSPECT + PROOF + 2_000);
  expect(slowest.rebuiltAt).toHaveLength(1);
});

test("a pty channel's silence is not a symptom", async () => {
  const peer = new Peer();
  watching(peer).opened("quiet-shell", pty());
  await advance(5 * SUSPECT);
  expect(peer.probes).toHaveLength(0);
});

test("an answer on any watched channel while the probes wait ends them", async () => {
  const peer = new Peer();
  const watch = watching(peer);
  watch.opened("stuck", ctl());
  await advance(SUSPECT + T.probeMs + 1_000);
  expect(peer.probes).toHaveLength(2);
  watch.opened("later", ctl());
  watch.answered("later");
  expect(peer.probes.every((probe) => probe.closed)).toBe(true);
  await advance(PROOF + 2 * T.rootSilenceMs);
  expect(peer.rebuiltAt).toHaveLength(0);
});

test("a silent root gets two pings before the peer is replaced; one that never left is no evidence", async () => {
  const silent = new Peer();
  silent.root = "silent";
  watching(silent).opened("stuck", ctl());
  const opened = performance.now();
  await advance(SUSPECT + T.probeMs + T.rootSilenceMs);
  expect(silent.pings).toBe(2);
  expect(silent.rebuiltAt).toHaveLength(0);
  await advance(T.rootSilenceMs);
  expect(silent.rebuiltAt).toEqual([opened + SUSPECT + T.probeMs + 2 * T.rootSilenceMs]);
  expect(String(warn.mock.calls.at(-1)?.[0])).toContain(
    "and the root channel did not answer two pings in 40.0 s",
  );

  // A root that answers its second ping late, the probes still silent: rebuilt then.
  const late = new Peer();
  late.ping = (timeoutMs) =>
    ++late.pings === 1
      ? new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), timeoutMs))
      : new Promise((resolve) => setTimeout(() => resolve({}), 3_000));
  watching(late).opened("stuck", ctl());
  const lateOpened = performance.now();
  await advance(SUSPECT + T.probeMs + T.rootSilenceMs + 3_000 + 100);
  expect(late.rebuiltAt).toEqual([lateOpened + SUSPECT + T.probeMs + T.rootSilenceMs + 3_000]);

  const unsent = new Peer();
  unsent.root = "fails";
  watching(unsent).opened("stuck", ctl());
  await advance(SUSPECT + PROOF + 2 * T.rootSilenceMs);
  expect(unsent.pings).toBe(1);
  expect(unsent.rebuiltAt).toHaveLength(0);
  expect(unsent.probes.every((probe) => probe.closed)).toBe(true);
});

test("readiness ending forgets what was pending without suspecting anything", async () => {
  const peer = new Peer();
  const watch = watching(peer);
  watch.opened("pending", ctl());
  watch.reset();
  await advance(2 * SUSPECT);
  expect(peer.probes).toHaveLength(0);
  watch.opened("probed", ctl());
  await advance(SUSPECT + T.probeMs + 1_000);
  watch.reset();
  expect(peer.probes.map((probe) => probe.closed)).toEqual([true, true]);
  await advance(PROOF + 2 * T.rootSilenceMs);
  expect(peer.rebuiltAt).toHaveLength(0);
});

test("inside the shared bound the watch neither proves nor replaces; it asks again when it would", async () => {
  // The wait between replacements is the row every replacement shares
  // (daemon-connection.ts), not the watch's; here the peer says "not yet".
  const peer = new Peer();
  peer.allowed = false;
  const watch = watching(peer);
  watch.opened("stuck", ctl());
  await advance(SUSPECT + PROOF + 2 * T.rootSilenceMs);
  expect(peer.probes).toHaveLength(0);
  expect(peer.pings).toBe(0);
  peer.creates = false;
  watch.creationFailed();
  expect(peer.rebuiltAt).toHaveLength(0);
  expect(warn).not.toHaveBeenCalled();
  // Both still count as trouble, for the row's five working minutes.
  expect(peer.seen).toEqual(["suspected", "suspected"]);

  // Once the bound allows it, the next suspicion is proved as before, and a
  // creation failure replaces the peer at once.
  peer.allowed = true;
  peer.creates = true;
  watch.opened("still-stuck", ctl());
  const opened = performance.now();
  await advance(SUSPECT + PROOF);
  expect(peer.rebuiltAt).toEqual([opened + SUSPECT + PROOF]);
  peer.creates = false;
  watch.creationFailed();
  expect(peer.rebuiltAt).toHaveLength(2);
  // The count in the line is the row's, whoever else replaced the connection.
  expect(String(warn.mock.calls.at(-1)?.[0])).toContain("(2 in a row)");
});

test("a proof that finds the bound has closed meanwhile replaces nothing", async () => {
  const peer = new Peer();
  watching(peer).opened("stuck", ctl());
  await advance(SUSPECT + T.probeMs);
  expect(peer.probes).toHaveLength(2);
  // Another replacement (a take-over by another tab, a Retry) happens while
  // the probes wait: the bound starts again from it.
  peer.allowed = false;
  await advance(T.probeMs + 2 * T.rootSilenceMs);
  expect(peer.rebuiltAt).toHaveLength(0);
  expect(peer.probes.every((probe) => probe.closed)).toBe(true);
  expect(warn).not.toHaveBeenCalled();
});

test("the watch says what it saw: an answer on a watched channel or a probe, and every suspicion", async () => {
  const peer = new Peer();
  const watch = watching(peer);
  // A pty channel says nothing either way.
  watch.opened("shell", pty());
  watch.answered("shell");
  expect(peer.seen).toEqual([]);
  watch.opened("terminal", ctl());
  watch.answered("terminal");
  expect(peer.seen).toEqual(["answered"]);
  // A suspicion, and a probe answered late in its window.
  peer.hello = (index) => (index === 0 ? T.probeMs - 1_000 : null);
  watch.opened("slow", ctl());
  await advance(SUSPECT + T.probeMs);
  expect(peer.seen).toEqual(["answered", "suspected", "answered"]);
  // A view given up on late is a suspicion; one given up on early is nothing.
  watch.opened("given-up-late", ctl());
  await advance(T.abandonedAfterMs);
  watch.abandoned("given-up-late");
  watch.opened("given-up-early", ctl());
  watch.abandoned("given-up-early");
  expect(peer.seen).toEqual(["answered", "suspected", "answered", "suspected"]);
});

test("a channel the owner cannot create on a ready peer gets the peer rebuilt at once", async () => {
  const peer = new Peer();
  peer.creates = false;
  const failedAt = performance.now();
  watching(peer).creationFailed();
  expect(peer.rebuiltAt).toEqual([failedAt]);
  expect(String(warn.mock.calls[0]?.[0])).toBe(
    "SPAWN D: host host-under-test: no new channel opens on its connection " +
      "(a channel could not be created on it while it was ready); " +
      "making a new connection (1 in a row).",
  );
  await advance(10 * 60_000, 500);
  expect(peer.rebuiltAt).toHaveLength(1);
});

test("a terminal's channel that cannot be created while a probe's still could be: rebuilt at once, never probed", async () => {
  // Chrome's label budget: what the peer still holds leaves room for a
  // probe's 51-byte label but not a terminal's 120. A probe would be created
  // and answered, and say nothing about the terminals that keep failing.
  const peer = new Peer();
  peer.hello = () => 0;
  const watch = watching(peer);
  const failedAt = performance.now();
  watch.creationFailed();
  expect(peer.rebuiltAt).toEqual([failedAt]);
  // Held while the shared bound says not yet; at once when it allows one.
  peer.allowed = false;
  await advance(1_000);
  watch.creationFailed();
  expect(peer.rebuiltAt).toHaveLength(1);
  peer.allowed = true;
  watch.creationFailed();
  expect(peer.rebuiltAt).toEqual([failedAt, failedAt + 1_000]);
  expect(peer.probes).toHaveLength(0);
});

test("a channel that cannot be created on a peer that is not ready is no evidence", async () => {
  const peer = new Peer();
  peer.creates = false;
  peer.isReady = false;
  const watch = watching(peer);
  watch.creationFailed();
  // Nor is a suspicion whose probe meets the same.
  watch.opened("pending", ctl());
  await advance(SUSPECT + PROOF + 2 * T.rootSilenceMs);
  expect(peer.creations).toBe(1);
  expect(peer.rebuiltAt).toHaveLength(0);
  expect(warn).not.toHaveBeenCalled();
});

test("a probe that cannot be created on a ready peer is proof, in either round", async () => {
  const first = new Peer();
  first.creates = false;
  watching(first).opened("stuck", ctl());
  const firstOpened = performance.now();
  await advance(SUSPECT);
  expect(first.rebuiltAt).toEqual([firstOpened + SUSPECT]);

  const peer = new Peer();
  watching(peer).opened("stuck", ctl());
  const opened = performance.now();
  await advance(SUSPECT);
  expect(peer.probes).toHaveLength(1);
  peer.creates = false;
  await advance(T.probeMs);
  expect(peer.rebuiltAt).toEqual([opened + SUSPECT + T.probeMs]);
  expect(peer.probes[0].closed).toBe(true);
  expect(peer.pings).toBe(0);
});

test("a view given up on after the abandon threshold raises suspicion; one closed sooner does not", async () => {
  const peer = new Peer();
  const watch = watching(peer);
  watch.opened("early", ctl());
  await advance(T.abandonedAfterMs - 1_000);
  watch.abandoned("early");
  await advance(2 * SUSPECT);
  expect(peer.probes).toHaveLength(0);
  watch.opened("late", ctl());
  await advance(T.abandonedAfterMs);
  watch.abandoned("late");
  expect(peer.probes).toHaveLength(1);
});
