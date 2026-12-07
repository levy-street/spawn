import { CHANNEL_WATCH_TIMING, ChannelOpenWatch, type ChannelWatchTiming } from "./channel-watch";
import {
  type ChannelBytes,
  type DaemonChannel,
  DaemonSendScheduler,
  RemoteDaemonChannel,
} from "./daemon-channel";
import type { HostControlClient, HostControlState } from "./hostControl";
import { askInFlight } from "./in-flight";
import { askOwnsConnection } from "./quiet-reload";
import type { SignedRtcRefusalReason } from "./signed-rtc-trust";

export interface DaemonSnapshot {
  state: HostControlState;
  generation: string | null;
  capabilities: readonly string[];
  refusal: SignedRtcRefusalReason | null;
  trust: "verified" | "first_contact" | "raw" | null;
  info?: {
    kind: "direct" | "stun" | "relay" | null;
    rttMs: number | null;
    protocol: string | null;
  };
  error?: string | null;
  /** The owner is replacing a peer on which no new channel opened
   *  (`channel-watch.ts`); set until a fresh peer is ready. */
  rebuilding?: boolean;
  /** Three or more replacements in a row (`CANNOT_OPEN_AFTER_REPLACEMENTS`)
   *  and no channel the daemon speaks on first answered since the last: the
   *  person is told (`CANNOT_OPEN_MESSAGE`), with Retry. Gone the moment one
   *  is answered. Tabs on older page code neither send nor read it. */
  cannotOpen?: boolean;
  /** When the server or daemon last answered the owner's offer with a
   *  refusal (`HostControlClient.getOfferFailedAt`). */
  offerFailedAt?: number;
}
export interface DaemonConnection {
  getSnapshot(): DaemonSnapshot;
  subscribe(listener: () => void): () => void;
  createChannel(label: string): DaemonChannel;
  retry(onlyIfFailed?: boolean): void;
}
const INITIAL: DaemonSnapshot = {
  state: "idle",
  generation: null,
  capabilities: [],
  refusal: null,
  trust: null,
};
const HEARTBEAT_MS = 2_000;
// A live owner announces every heartbeat. A visible tab that hears nothing for
// this long while it waits for the lock takes it: the owner is hung, or frozen
// without the freeze event releasing it, and waiting on it was indefinite.
const OWNER_SILENCE_MS = 10_000;
// An owner can also announce faithfully and still hold nothing usable: page
// code from before a fix, or a client that lost track of its own peer. A
// connection that has gone this long without a usable link, while it keeps
// trying and the server keeps saying its host is online, gets a fresh attempt
// from the tab a person is looking at (`stuck`).
//
// A take-over is one of the two ways this browser replaces a host's
// connection because it is not working; the owner's rebuild of a peer on
// which no channel opens (`channel-watch.ts`) is the other. Both count in one
// row kept in local storage, `<count>:<when>` under
// `spawn.daemon.takeover:<key>`, the format tabs on older page code read and
// write too, and wait on it: a rebuild `stuckBound(count - 1)` after the row's
// last action (the first in a row at once, then thirty seconds, doubling, up
// to the cap), a take-over as `stuck` says. A new owner, a new connection or a
// new watch inherits the row instead of starting again from nothing. A
// person's Retry is neither counted nor held back.
export const STUCK_LEAD_MS = 30_000;
export const STUCK_LEAD_CAP_MS = 600_000;
// A row of take-overs this old belongs to an earlier episode: it reads as none.
const TAKEOVER_ROW_MS = 2 * STUCK_LEAD_CAP_MS;
// The row ends when the connection has demonstrably worked this long: ready,
// with a channel the daemon speaks on first answered since the row's last
// action, and no suspicion or replacement since. Becoming ready is not enough:
// a peer can be ready while no new channel opens on it (#120, #184).
export const ROW_ENDS_AFTER_WORKING_MS = 5 * 60_000;
// After this many replacements in a row with nothing answered since the last,
// the person is told, with Retry (`DaemonSnapshot.cannotOpen`). The slow
// attempts carry on at the bound while views keep opening channels on the
// host, or, before the link is ready, while a take-over is allowed; a ready
// link with nothing opened on it is not tried again until something is.
export const CANNOT_OPEN_AFTER_REPLACEMENTS = 3;
// Nothing else ever ages a connection (#184), and Chrome (from M153) refuses
// a new data channel once the labels and protocols of the channels a peer
// still holds pass 1 MiB, about 8,700 channels at this app's label size. So
// the owner retires its own peer, by the same road as a rebuild, once it has
// created this many channels on it or it has been ready this long, at a quiet
// moment: no channel on it has carried data either way for `RETIRE_QUIET_MS`.
// With no quiet moment it retires anyway at the second pair of limits. A
// retirement is not a failure: it is not counted in the row, and it waits
// while the row has a replacement for failure in it.
export const RETIRE_AFTER_CHANNELS = 4_000;
export const RETIRE_AFTER_READY_MS = 20 * 60 * 60_000;
export const RETIRE_QUIET_MS = 30_000;
export const RETIRE_ANYWAY_AFTER_CHANNELS = 6_000;
export const RETIRE_ANYWAY_AFTER_READY_MS = 24 * 60 * 60_000;
// How recent the server's word that the host is online must be to count.
const HOST_CONFIRMED_MS = 75_000;
// An offer refused this recently (a device the host has not approved, say) is
// the host's answer, which any tab of this browser would get: not stuck.
const OFFER_REFUSED_MS = 15_000;
// The owner closes every channel of a tab it has not heard from for this long:
// a tab that is gone without saying so (`depart`) holds nothing for long.
const VIEW_LEASE_MS = 12_000;
// A waiting tab renews that lease when it hears its owner announce, if it has
// said nothing itself for this long. Chrome runs the timers of a tab hidden
// for more than five minutes about once a minute unless the page holds an
// open data channel, which a waiting tab never does, so its own heartbeat
// cannot keep the lease; the owner's messages still reach it at once.
const LEASE_RENEW_MS = 4_000;
const MAX_CHANNELS = 256;
const RECEIVE_WINDOW_BYTES = 2 * 1024 * 1024;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CHANNEL_LABEL = new RegExp(
  `^(spawn\\.host\\.ctl/${UUID}|spawn\\.(pty|ctl)/${UUID}/${UUID}/${UUID})$`,
);

type Wire = {
  v: 1;
  from: string;
  to?: string;
  owner?: string;
  term?: number;
  epoch?: number;
  type: string;
  channel?: string;
  label?: string;
  sequence?: number;
  data?: ChannelBytes;
  snapshot?: DaemonSnapshot;
};
type OwnedChannel = {
  channel: RTCDataChannel;
  tab: string;
  receiveBytes: number;
  sequence: number;
  sendSequence: number;
  receipts: Map<number, number>;
  /** The daemon has said something on it. */
  heard: boolean;
};

/** The owner is trying with nothing to show for it: connecting, or signalling
 *  with no working peer, with no refusal or error that explains why, and no
 *  offer refused lately. Only time spent like this counts towards a take-over;
 *  ready, or a verdict, resets it. */
function trying(snapshot: DaemonSnapshot, now: number): boolean {
  return (
    (snapshot.state === "open" || snapshot.state === "connecting") &&
    !snapshot.refusal &&
    !snapshot.error &&
    !(
      snapshot.offerFailedAt !== undefined &&
      now - snapshot.offerFailedAt >= 0 &&
      now - snapshot.offerFailedAt < OFFER_REFUSED_MS
    )
  );
}

/** How long a link must be stuck before the next take-over in a row. */
export function stuckBound(takeovers: number): number {
  return Math.min(STUCK_LEAD_MS * 2 ** Math.min(takeovers, 16), STUCK_LEAD_CAP_MS);
}

/** One physical connection across same-origin tabs, with bounded per-view channels. */
export class SharedDaemonConnection implements DaemonConnection {
  private snapshot: DaemonSnapshot = INITIAL;
  private readonly tab = crypto.randomUUID();
  private readonly listeners = new Set<() => void>();
  private readonly channels = new Map<string, RemoteDaemonChannel>();
  private readonly owned = new Map<string, OwnedChannel>();
  private readonly leases = new Map<string, number>();
  private readonly bus: BroadcastChannel | null;
  private root: HostControlClient | null = null;
  private owner: string | null = null;
  private leader: string | null = null;
  private term = 0;
  private epoch = 0;
  private ownerSeen = 0;
  private waitingSince = 0;
  private lastBeat = Date.now();
  // When this tab last said anything on the bus: anything a waiting tab says
  // renews the owner's lease on its channels.
  private saidAt = 0;
  // When this tab last knew the link to be usable, or had no grounds to judge
  // it: while it is not `trying` (ready, or with a verdict), when an owner
  // appears, after this tab's own timers stood still. `stuck` measures from here.
  private usableAt = Date.now();
  private takingOver = false;
  // What this connection could not keep in local storage (storage disabled,
  // quota spent): read back before local storage, so the term and the row of
  // take-overs still hold for this tab when they cannot be shared.
  private readonly unstored = new Map<string, string>();
  // The row as this tab last wrote it, kept while it leads (`readTakeovers`).
  private ownRow = { count: 0, at: 0 };
  private lockAbort: AbortController | null = null;
  private releaseLock: (() => void) | null = null;
  private stopRoot: (() => void) | null = null;
  // Owner only: whether a child channel can still open on the peer, and
  // whether the peer is being replaced because none could.
  private watch: ChannelOpenWatch | null = null;
  private rebuilding = false;
  // Owner only, what its watch saw, and when its link became ready: whether
  // the connection has worked since the row's last action (`endRowIfWorking`).
  private answeredAt = 0;
  private troubleAt = 0;
  private readySince = 0;
  // Owner only, for the peer of `peerGeneration`: the channels created on it,
  // when it first became ready, and when a channel on it last carried data.
  private peerGeneration: string | null = null;
  private channelsCreated = 0;
  private peerReadyAt = 0;
  private trafficAt = 0;
  private scheduler = new DaemonSendScheduler();
  private heartbeat: ReturnType<typeof setInterval>;
  private closed = false;
  // A quiet reload of this page (`lib/quiet-reload.ts`) would close every
  // channel the owner relays, for every tab. While any of them has carried
  // data within `RETIRE_QUIET_MS`, the quiet moment a retirement waits for,
  // the page counts as busy; owning at all makes it reload after the others.
  private readonly stopAskingInFlight = askInFlight(
    () => this.root !== null && Date.now() - this.trafficAt < RETIRE_QUIET_MS,
  );
  private readonly stopTellingOwnership = askOwnsConnection(() => this.root !== null);
  private readonly onHide = () => this.relinquish();
  private readonly onShow = () => this.elect();
  // Shown again: renew the lease now, not on this tab's next timer, which a
  // background tab runs late.
  private readonly onVisible = () => {
    if (document.visibilityState === "visible" && !this.root && !this.closed)
      this.post({ type: "heartbeat" });
  };

  constructor(
    private readonly key: string,
    private readonly createRoot: () => HostControlClient,
    private readonly isActive: () => boolean = () => true,
    private readonly onRetired: () => void = () => {},
    /** When the server last said, in this tab, that the host is online; 0 when
     *  it does not say so. Without it this tab never judges a link stuck. */
    private readonly hostOnlineAt: () => number = () => 0,
    private readonly timing: {
      heartbeatMs: number;
      ownerSilenceMs: number;
      watch?: ChannelWatchTiming;
    } = { heartbeatMs: HEARTBEAT_MS, ownerSilenceMs: OWNER_SILENCE_MS },
  ) {
    try {
      this.bus = new BroadcastChannel(`spawn.daemon.v2:${key}`);
      this.bus.onmessage = ({ data }) => this.receive(data);
    } catch {
      this.bus = null;
    }
    this.heartbeat = setInterval(() => {
      if (!this.isActive()) {
        this.close();
        this.onRetired();
        return;
      }
      if (!this.root && this.ownerSeen && Date.now() - this.ownerSeen > 6_000) {
        this.publish({ ...this.snapshot, state: "connecting", generation: null });
      }
      const now = Date.now();
      const gap = now - this.lastBeat;
      const suspended = gap > 3 * this.timing.heartbeatMs;
      this.lastBeat = now;
      // A machine that slept, or a tab frozen in the background, says nothing
      // about the owner's link: judge it afresh from now.
      if (suspended || gap < 0 || !trying(this.snapshot, now)) this.usableAt = now;
      if (!this.root && suspended) {
        // This tab was frozen or throttled, not the owner: ask it to announce
        // and measure its silence from now.
        this.waitingSince = now;
        this.post({ type: "hello" });
      } else if (!this.root) {
        const heard = Math.max(this.ownerSeen, this.waitingSince);
        if (!this.lockAbort) this.elect();
        else if (document.visibilityState === "visible" && now - heard > this.timing.ownerSilenceMs)
          this.elect(true);
        else if (this.stuck(now)) this.takeOver();
      }
      this.post({ type: "heartbeat" });
      if (this.root) {
        this.announce();
        for (const [id, entry] of this.owned) {
          if (now - (this.leases.get(entry.tab) ?? 0) > VIEW_LEASE_MS) this.closeOwned(id);
        }
        this.endRowIfWorking(now);
        this.retireIfOld(now);
        if (this.stuck(now)) this.takeOver();
      }
    }, this.timing.heartbeatMs);
    window.addEventListener("pagehide", this.onHide);
    window.addEventListener("pageshow", this.onShow);
    document.addEventListener("freeze", this.onHide);
    document.addEventListener("resume", this.onShow);
    document.addEventListener("visibilitychange", this.onVisible);
    this.post({ type: "hello" });
    this.elect();
  }

  getSnapshot = (): DaemonSnapshot => this.snapshot;
  isClosed = (): boolean => this.closed;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  createChannel(label: string): DaemonChannel {
    if (!CHANNEL_LABEL.test(label)) throw new Error("Invalid daemon channel label");
    if (this.snapshot.state !== "ready" || !this.owner || this.closed || !this.isActive())
      throw new Error("Daemon is not connected");
    if (this.channels.size >= MAX_CHANNELS) throw new Error("Too many open views");
    const id = crypto.randomUUID();
    const owner = this.owner;
    const epoch = this.epoch;
    const channel = new RemoteDaemonChannel(label, (event) => {
      if (event.type === "close") {
        this.channels.delete(id);
        this.post({ type: "channel-close", channel: id, owner, epoch });
        return;
      }
      if (
        this.owner !== owner ||
        this.epoch !== epoch ||
        this.snapshot.state !== "ready" ||
        !this.isActive()
      ) {
        channel.retired();
        this.channels.delete(id);
        return;
      }
      this.post({
        type: "channel-send",
        channel: id,
        owner,
        epoch,
        sequence: event.sequence,
        data: event.data,
      });
    });
    this.channels.set(id, channel);
    // Let consumers install message callbacks before an already-open local
    // connection can deliver its first channel events.
    queueMicrotask(() => {
      if (channel.readyState === "connecting")
        this.post({ type: "channel-open", channel: id, label, owner, epoch });
    });
    return channel;
  }

  retry(onlyIfFailed = false): void {
    this.post({ type: onlyIfFailed ? "retry-refused" : "retry", owner: this.owner ?? undefined });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopAskingInFlight();
    this.stopTellingOwnership();
    for (const channel of [...this.channels.values()]) channel.close();
    this.post({ type: "depart" });
    this.relinquish();
    this.publish({ ...INITIAL, state: "closed" });
    clearInterval(this.heartbeat);
    this.bus?.close();
    window.removeEventListener("pagehide", this.onHide);
    window.removeEventListener("pageshow", this.onShow);
    document.removeEventListener("freeze", this.onHide);
    document.removeEventListener("resume", this.onShow);
    document.removeEventListener("visibilitychange", this.onVisible);
    this.listeners.clear();
  }

  /**
   * Queue for the owner lock, or with `steal` take it from a silent or stuck
   * owner. A stolen owner's request rejects; it stands down and queues again
   * (so does one that hears a newer owner's term first). Page code from before
   * #101 does neither: see the owner fence in `receive`.
   */
  private elect(steal = false): void {
    if (this.closed || (this.lockAbort && !steal)) return;
    if (!navigator.locks || !this.bus) {
      this.publish({
        ...INITIAL,
        state: "error",
        error: "This browser cannot share daemon connections. Update your browser to continue.",
      });
      return;
    }
    this.lockAbort?.abort();
    const abort = new AbortController();
    this.lockAbort = abort;
    this.waitingSince = Date.now();
    let held = false;
    // The API refuses `signal` together with `steal`; a steal is granted at once.
    const options: LockOptions = steal ? { steal: true } : { signal: abort.signal };
    void navigator.locks
      .request(`spawn.daemon.v2:${this.key}`, options, async () => {
        if (this.closed || abort.signal.aborted) return;
        if (!this.isActive()) return;
        held = true;
        const termKey = `spawn.daemon.term:${this.key}`;
        const saved = Number(this.readStored(termKey)) || 0;
        this.term = Math.max(Date.now(), saved + 1, this.term + 1);
        this.writeStored(termKey, String(this.term));
        this.leader = `${this.tab}:${this.term}`;
        this.epoch = 0;
        this.owner = null;
        this.startRoot();
        await new Promise<void>((resolve) => {
          this.releaseLock = resolve;
        });
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted || this.closed) return;
        if (held) {
          this.relinquish();
          // Another tab took the lock while this one looked hung: follow it,
          // and queue again at once. Anything else that went wrong while this
          // tab held the lock waits for the next heartbeat to ask again, so a
          // failure that repeats cannot spin.
          if ((error as { name?: unknown } | null)?.name === "AbortError") this.elect();
          return;
        }
        this.publish({
          ...INITIAL,
          state: "error",
          error: "SPAWN D could not coordinate this browser's daemon connection.",
        });
      })
      .finally(() => {
        if (this.lockAbort === abort) this.lockAbort = null;
      });
  }

  /** The owner's physical connection: a new client, its channel watch and a
   *  fresh send queue, announced from its first state. */
  private startRoot(): void {
    this.usableAt = Date.now();
    this.scheduler = new DaemonSendScheduler();
    const root = this.createRoot();
    this.root = root;
    this.rebuilding = false;
    this.watch = new ChannelOpenWatch(
      {
        openProbe: (label) => {
          const probe = root.createDeviceChannel(label);
          this.channelsCreated += 1;
          return probe;
        },
        ready: () => root.getState() === "ready",
        ping: (timeoutMs) => root.ping({ timeoutMs }),
        mayRebuild: () => this.root === root && this.replacementDue(Date.now()),
        rebuild: () => {
          const now = Date.now();
          if (this.root !== root || !this.replacementDue(now)) return 0;
          // Set first: the peer's teardown announces synchronously.
          this.rebuilding = true;
          if (!root.rebuildPeer()) {
            this.rebuilding = false;
            return 0;
          }
          const inRow = this.recordReplacement(now);
          this.announce();
          return inRow;
        },
        saw: (evidence) => {
          if (evidence === "suspected") {
            this.troubleAt = Date.now();
            return;
          }
          const told = this.snapshot.cannotOpen === true;
          this.answeredAt = Date.now();
          // It works again: the person hears so now, not at the next heartbeat.
          if (told) this.announce();
        },
      },
      root.hostId,
      this.timing.watch ?? CHANNEL_WATCH_TIMING,
    );
    this.stopRoot = root.subscribe(() => this.announce());
    root.connect();
  }

  /** Close the owner's physical connection and every channel on it. */
  private stopRootConnection(): void {
    this.stopRoot?.();
    this.stopRoot = null;
    this.watch?.close();
    this.watch = null;
    this.rebuilding = false;
    for (const id of [...this.owned.keys()]) this.closeOwned(id);
    this.root?.close();
    this.root = null;
    this.scheduler.close();
  }

  /**
   * Whether the link this tab sees has been stuck for the current bound: its
   * owner, whichever tab and page code that is, has had nothing usable while
   * it keeps trying (connecting, or signalling with no working peer), nothing
   * has given it a verdict to wait on (a refusal, an error to show), and the
   * server has said since then, recently, that the host is online. Only a
   * visible tab judges: hidden tabs do not poll the host list, and the tab a
   * person is looking at is the one worth giving the next attempt to.
   */
  private stuck(now: number): boolean {
    if (!trying(this.snapshot, now) || !this.owner || document.visibilityState !== "visible")
      return false;
    const confirmed = this.hostOnlineAt();
    if (confirmed <= this.usableAt || now - confirmed > HOST_CONFIRMED_MS) return false;
    const { count, at } = this.readTakeovers(now);
    const bound = stuckBound(count);
    return now - this.usableAt >= bound && now - at >= bound;
  }

  /**
   * Give a stuck link a fresh attempt, from the tab a person is looking at. A
   * waiting tab takes the lock, as from a silent owner. An owner keeps the
   * lock and replaces its own connection: handing the lock on would give it to
   * the tab that has waited longest, as likely as not a hidden one on older
   * page code. One tab acts per bound, whatever code the others run: every tab
   * reads the same row of take-overs, and writes it holding a lock of its own.
   */
  private takeOver(): void {
    if (this.takingOver || !navigator.locks) return;
    this.takingOver = true;
    const owner = this.owner;
    void navigator.locks
      .request(`spawn.daemon.takeover:${this.key}`, { ifAvailable: true }, async (lock) => {
        const now = Date.now();
        if (!lock || this.closed || this.owner !== owner || !this.stuck(now)) return;
        const count = this.recordReplacement(now);
        console.warn(
          `SPAWN D: host ${this.key.split(":").at(-1)} has had no usable connection for ${Math.round((now - this.usableAt) / 1000)} s; ${this.root ? "this tab starts a new one" : "this tab takes it over"} (${count} in a row).`,
        );
        if (this.root) {
          // Same lock and term; the epoch moves on, so nothing a tab opened on
          // the old connection can land on the new one.
          try {
            this.stopRootConnection();
            this.epoch++;
            this.startRoot();
          } catch {
            // Never hold the lock with no connection: the heartbeat asks again.
            this.relinquish();
          }
        } else this.elect(true);
      })
      .catch(() => {})
      .finally(() => {
        this.takingOver = false;
      });
  }

  /** Replacements in the current row (take-overs and rebuilds, by any tab),
   *  and when the last one was: the stored row, or this tab's own record of
   *  the row where that is further on. A tab on page code from before the row
   *  was shared deletes the stored row whenever its link becomes ready, so a
   *  replacement that comes up ready would otherwise start the row again from
   *  nothing, and the next one would be due at once. A row older than
   *  `TAKEOVER_ROW_MS`, or from a clock that has since gone back, belongs to
   *  an earlier episode and reads as none. */
  private readTakeovers(now: number): { count: number; at: number } {
    const recent = (count: number, at: number) =>
      Number.isSafeInteger(count) && count >= 1 && now - at >= 0 && now - at <= TAKEOVER_ROW_MS;
    const [count, at] = (this.readStored(`spawn.daemon.takeover:${this.key}`) ?? "")
      .split(":")
      .map(Number);
    const stored = recent(count, at) ? { count, at } : { count: 0, at: 0 };
    const own = recent(this.ownRow.count, this.ownRow.at) ? this.ownRow : { count: 0, at: 0 };
    return { count: Math.max(stored.count, own.count), at: Math.max(stored.at, own.at) };
  }

  /** Whether a rebuild is due: the first in a row at once, the second thirty
   *  seconds after the first, each further one twice the wait before, to at
   *  most the cap. (A take-over is paced by `stuck`, from the link's loss.) */
  private replacementDue(now: number): boolean {
    const { count, at } = this.readTakeovers(now);
    return now - at >= stuckBound(Math.max(0, count - 1));
  }

  /** One more replacement in the row, now; how many that makes. */
  private recordReplacement(now: number): number {
    const count = this.readTakeovers(now).count + 1;
    this.ownRow = { count, at: now };
    this.writeStored(`spawn.daemon.takeover:${this.key}`, `${count}:${now}`);
    return count;
  }

  /** Owner only: replace a working peer before it is old (`RETIRE_*`). */
  private retireIfOld(now: number): void {
    const root = this.root;
    if (!root || root.getState() !== "ready" || !this.peerReadyAt) return;
    // A replacement for failure is under way, or its row has not ended: the
    // retirement waits rather than replace the connection outside the bound.
    if (this.rebuilding || this.takingOver || this.readTakeovers(now).count) return;
    const created = this.channelsCreated;
    const readyFor = now - this.peerReadyAt;
    const quiet = now - Math.max(this.trafficAt, this.peerReadyAt) >= RETIRE_QUIET_MS;
    const old = created >= RETIRE_AFTER_CHANNELS || readyFor >= RETIRE_AFTER_READY_MS;
    const overdue =
      created >= RETIRE_ANYWAY_AFTER_CHANNELS || readyFor >= RETIRE_ANYWAY_AFTER_READY_MS;
    if (!(old && quiet) && !overdue) return;
    const byChannels = quiet
      ? created >= RETIRE_AFTER_CHANNELS
      : created >= RETIRE_ANYWAY_AFTER_CHANNELS;
    const limit = byChannels
      ? `${created.toLocaleString("en-US")} channels created on it`
      : `ready for ${Math.floor(readyFor / 3_600_000)} hours`;
    if (!root.rebuildPeer()) return;
    console.warn(
      `SPAWN D: host ${root.hostId}: retiring its connection before it is old (${limit}` +
        `${quiet ? ", at a quiet moment" : ", with no quiet moment"}); making a new connection.`,
    );
  }

  /** Owner only: end the row once the connection has demonstrably worked for
   *  `ROW_ENDS_AFTER_WORKING_MS` since its last action. */
  private endRowIfWorking(now: number): void {
    if (this.root?.getState() !== "ready" || !this.readySince) return;
    const { count, at } = this.readTakeovers(now);
    if (!count || this.answeredAt <= at) return;
    if (now - Math.max(at, this.troubleAt, this.readySince) < ROW_ENDS_AFTER_WORKING_MS) return;
    this.ownRow = { count: 0, at: 0 };
    this.removeStored(`spawn.daemon.takeover:${this.key}`);
  }

  private readStored(key: string): string | null {
    const kept = this.unstored.get(key);
    if (kept !== undefined) return kept;
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  private writeStored(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
      this.unstored.delete(key);
    } catch {
      this.unstored.set(key, value);
    }
  }

  private removeStored(key: string): void {
    this.unstored.delete(key);
    try {
      if (localStorage.getItem(key) !== null) localStorage.removeItem(key);
    } catch {
      // Nothing more to clear in a store this tab cannot use.
    }
  }

  private relinquish(): void {
    if (this.leader)
      this.post({
        type: "snapshot",
        owner: this.leader,
        term: this.term,
        snapshot: { ...INITIAL, state: "connecting" },
      });
    this.stopRootConnection();
    this.leader = null;
    // A tab that loses the lead forgets its copy of the row: whichever tab
    // leads next reads or writes the stored row itself, and may end it, and
    // this copy would otherwise come back if this tab led again.
    this.ownRow = { count: 0, at: 0 };
    this.releaseLock?.();
    this.releaseLock = null;
    this.lockAbort?.abort();
    this.lockAbort = null;
  }

  private announce(): void {
    const root = this.root;
    if (!root || !this.leader) return;
    // The peer UUID can survive ICE recovery. A separate child epoch fences
    // opens still in another tab's dispatch queue when readiness is lost.
    if (
      this.snapshot.generation !== root.getConnectionGeneration() ||
      (this.snapshot.state === "ready" && root.getState() !== "ready")
    ) {
      this.epoch++;
      // What the watch was waiting on belonged to the readiness that ended.
      this.watch?.reset();
    }
    if (this.rebuilding && (root.getState() === "ready" || root.getState() === "error"))
      this.rebuilding = false;
    if (root.getState() !== "ready") this.readySince = 0;
    else if (!this.readySince) this.readySince = Date.now();
    // A new peer starts its age and its count of channels from nothing; one
    // that ICE recovery kept (the same generation) keeps both.
    if (root.getConnectionGeneration() !== this.peerGeneration) {
      this.peerGeneration = root.getConnectionGeneration();
      this.channelsCreated = 0;
      this.peerReadyAt = 0;
      this.trafficAt = 0;
    }
    if (root.getState() === "ready" && !this.peerReadyAt) this.peerReadyAt = Date.now();
    const row = this.readTakeovers(Date.now());
    // On a link that is ready, only once something has failed on it since it
    // came up (a channel unanswered, given up on, or not created): one that
    // has had no trouble is not known to be failing, and with nothing opened
    // on it nothing is trying it either.
    const cannotOpen =
      row.count >= CANNOT_OPEN_AFTER_REPLACEMENTS &&
      this.answeredAt <= row.at &&
      (root.getState() !== "ready" || this.troubleAt >= this.readySince);
    const offerFailedAt = root.getOfferFailedAt();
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
        ...(this.rebuilding ? { rebuilding: true } : {}),
        ...(cannotOpen ? { cannotOpen: true } : {}),
        ...(offerFailedAt ? { offerFailedAt } : {}),
      },
    });
  }

  private publish(snapshot: DaemonSnapshot, retireChildren = false): void {
    if (!retireChildren && JSON.stringify(this.snapshot) === JSON.stringify(snapshot)) return;
    const changed =
      retireChildren ||
      this.snapshot.generation !== snapshot.generation ||
      (this.snapshot.state === "ready" && snapshot.state !== "ready");
    const now = Date.now();
    const wasTrying = trying(this.snapshot, now);
    this.snapshot = snapshot;
    if (!wasTrying || !trying(snapshot, now)) this.usableAt = now;
    if (changed) {
      // Readiness can be lost without replacing the physical peer. Retire
      // every child at that boundary, including the owner's unsent queues;
      // a later same-peer recovery must attach afresh, never replay input.
      const retired = [...this.channels.values()];
      this.channels.clear();
      for (const id of [...this.owned.keys()]) this.closeOwned(id);
      for (const channel of retired) channel.retired();
    }
    for (const listener of this.listeners) listener();
  }

  private post(message: Omit<Wire, "v" | "from">): void {
    const wire: Wire = { v: 1, from: this.tab, epoch: this.epoch, ...message };
    this.saidAt = Date.now();
    // BroadcastChannel does not echo to the sender. Use the same route for
    // local consumers so they have the same ordering and credit semantics.
    this.bus?.postMessage(wire);
    this.receive(wire);
  }

  private receive(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const message = raw as Wire;
    if (message.v !== 1 || typeof message.from !== "string" || typeof message.type !== "string")
      return;
    if (message.to && message.to !== this.tab) return;
    if (message.type === "snapshot" && message.owner && message.snapshot) {
      if (!Number.isSafeInteger(message.term) || (message.term ?? 0) < this.term) return;
      if (!Number.isSafeInteger(message.epoch) || (message.epoch ?? -1) < 0) return;
      // Every owner since the first shared connection names itself
      // `<tab>:<term>` and announces under that term while it leads. A tab on
      // page code from before #101 whose lock was taken copies the newer term
      // it hears and goes on announcing its own name under it: no owner at
      // all, though a tab that has followed no one yet would follow it.
      if (typeof message.owner !== "string" || !message.owner.endsWith(`:${message.term}`)) return;
      if (this.leader && message.owner !== this.leader && message.term! > this.term) {
        // A newer owner took the lock from this tab: stand down before following it.
        this.relinquish();
        queueMicrotask(() => this.elect());
      }
      if (message.term === this.term && this.owner && this.owner !== message.owner) return;
      if (message.term === this.term && message.epoch! < this.epoch) return;
      this.term = message.term!;
      this.ownerSeen = Date.now();
      const retireChildren = this.owner !== message.owner || this.epoch !== message.epoch;
      if (this.owner !== message.owner) this.usableAt = Date.now();
      this.owner = message.owner;
      this.epoch = message.epoch!;
      this.publish(message.snapshot, retireChildren);
      // The owner announces every heartbeat, and its word arrives however
      // late this tab's own timers run: renew the lease on its channels.
      if (!this.root && !this.closed && Date.now() - this.saidAt >= LEASE_RENEW_MS)
        this.post({ type: "heartbeat" });
      return;
    }
    if (
      ["channel-opened", "channel-data", "channel-ack", "channel-closed"].includes(message.type)
    ) {
      if (message.owner !== this.owner || message.epoch !== this.epoch || !message.channel) return;
      const channel = this.channels.get(message.channel);
      if (!channel) {
        // A local timeout can retire a proxy while its owner is still ready.
        // Close a late allocation whose consumer has already gone away.
        if (message.type === "channel-opened")
          this.post({ type: "channel-close", owner: message.owner, channel: message.channel });
        return;
      }
      if (message.type === "channel-opened") channel.opened();
      else if (message.type === "channel-closed") {
        this.channels.delete(message.channel);
        channel.retired();
      } else if (message.type === "channel-ack" && typeof message.sequence === "number")
        channel.acknowledge(message.sequence);
      else if (
        message.type === "channel-data" &&
        (typeof message.data === "string" || message.data instanceof ArrayBuffer)
      ) {
        channel.receive(message.data);
        this.post({
          type: "channel-received",
          owner: message.owner,
          channel: message.channel,
          sequence: message.sequence,
        });
      }
      return;
    }
    const root = this.root;
    if (!root || !this.leader || !this.isActive()) return;
    this.leases.set(message.from, Date.now());
    if (message.type === "hello") {
      this.announce();
      return;
    }
    if (message.type === "depart") {
      for (const [id, entry] of this.owned) if (entry.tab === message.from) this.closeOwned(id);
      this.leases.delete(message.from);
      return;
    }
    if (message.owner !== this.leader) return;
    if (message.type === "retry") {
      // A person's Retry, or a change to this browser's host approvals (which
      // retries every host), replaces the connection now, ready or not,
      // whatever the bound says. It is not counted in the row: Retry pressed
      // three times would tell the person replacing is not working, and an
      // approval for one host would hold back every other host's next
      // replacement.
      root.retryConnection();
      return;
    }
    if (message.type === "retry-refused") {
      // Check at the owner: a follower's error snapshot can be stale, and
      // another tab may already have started the approval retry.
      if (root.getState() === "error") root.retryConnection();
      return;
    }
    if (message.epoch !== this.epoch) return;
    const id = message.channel;
    if (typeof id !== "string" || id.length > 64) return;
    if (message.type === "channel-open") {
      if (
        root.getState() !== "ready" ||
        this.owned.has(id) ||
        this.owned.size >= MAX_CHANNELS ||
        !message.label ||
        !CHANNEL_LABEL.test(message.label)
      )
        return;
      try {
        const dc = root.createDeviceChannel(message.label);
        this.channelsCreated += 1;
        const entry: OwnedChannel = {
          channel: dc,
          tab: message.from,
          receiveBytes: 0,
          sequence: 0,
          sendSequence: 0,
          receipts: new Map(),
          heard: false,
        };
        this.owned.set(id, entry);
        this.watch?.opened(id, message.label);
        dc.binaryType = "arraybuffer";
        dc.onopen = () => this.reply(entry, id, { type: "channel-opened" });
        dc.onmessage = ({ data }) => {
          if (
            this.owned.get(id) !== entry ||
            (typeof data !== "string" && !(data instanceof ArrayBuffer))
          )
            return;
          this.trafficAt = Date.now();
          if (!entry.heard) {
            entry.heard = true;
            this.watch?.answered(id);
          }
          const size =
            typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength;
          if (
            size > 64 * 1024 ||
            entry.receiveBytes + size > RECEIVE_WINDOW_BYTES ||
            entry.receipts.size >= 1024
          ) {
            this.closeOwned(id);
            return;
          }
          const sequence = ++entry.sequence;
          entry.receiveBytes += size;
          entry.receipts.set(sequence, size);
          this.reply(entry, id, { type: "channel-data", data, sequence });
        };
        // The daemon closed it: answered, whether or not it ever spoke.
        // A daemon refuses a channel by closing it at once.
        const closedByDaemon = () => {
          this.watch?.answered(id);
          this.closeOwned(id);
        };
        dc.onclose = closedByDaemon;
        dc.onerror = closedByDaemon;
      } catch {
        this.post({ type: "channel-closed", channel: id, to: message.from, owner: this.leader });
        // Ready, yet the browser would not create the channel (#184): this
        // peer cannot open what it is asked for, and the daemon never hears
        // of it. The watch replaces the peer, within its limits, once the
        // asking tab has its answer.
        if (root.getState() === "ready") this.watch?.creationFailed();
      }
      return;
    }
    const entry = this.owned.get(id);
    if (!entry || entry.tab !== message.from) return;
    if (message.type === "channel-close") {
      this.closeOwned(id, true);
      return;
    }
    if (message.type === "channel-received" && typeof message.sequence === "number") {
      const size = entry.receipts.get(message.sequence);
      if (size !== undefined) {
        entry.receiveBytes -= size;
        entry.receipts.delete(message.sequence);
      }
      return;
    }
    if (
      message.type === "channel-send" &&
      typeof message.sequence === "number" &&
      (typeof message.data === "string" || message.data instanceof ArrayBuffer)
    ) {
      if (root.getState() !== "ready") {
        this.closeOwned(id);
        return;
      }
      if (message.sequence !== entry.sendSequence + 1) {
        this.closeOwned(id);
        return;
      }
      entry.sendSequence = message.sequence;
      this.trafficAt = Date.now();
      try {
        this.scheduler.enqueue(entry.channel, message.data, () =>
          this.reply(entry, id, { type: "channel-ack", sequence: message.sequence }),
        );
      } catch {
        this.closeOwned(id);
      }
    }
  }

  private reply(entry: OwnedChannel, id: string, message: Omit<Wire, "v" | "from">): void {
    if (this.leader) this.post({ ...message, owner: this.leader, channel: id, to: entry.tab });
  }
  /** `byConsumer`: the tab that asked for the channel closed it, which is the
   *  evidence a consumer that gave up on an unanswered open leaves behind. */
  private closeOwned(id: string, byConsumer = false): void {
    const entry = this.owned.get(id);
    if (!entry) return;
    this.owned.delete(id);
    if (byConsumer) this.watch?.abandoned(id);
    else this.watch?.forget(id);
    this.scheduler.remove(entry.channel);
    entry.channel.onclose = null;
    entry.channel.onerror = null;
    entry.channel.onmessage = null;
    entry.channel.close();
    this.reply(entry, id, { type: "channel-closed" });
  }
}
