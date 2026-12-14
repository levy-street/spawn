import {
  CONVERSATION_INSPECT_OP,
  CONVERSATION_LAUNCH_OP,
  type ConversationInspection,
  canonicalConversationId,
  parseCodexNoDaemon,
  parseConversationInspection,
} from "@/lib/conversation";
import { parseCapabilities } from "@/lib/preview/capabilities";
import { hashStream, Sha256 } from "@/lib/sha256";
import { SignedRtcLiveSession } from "@/lib/signed-rtc-live";
import type {
  SignedRtcRefusalReason,
  SignedRtcTrustCause,
  SignedRtcTrustDecision,
} from "@/lib/signed-rtc-trust";
import {
  backoffDelay,
  buildHostWsUrl,
  iceServersNeedRefresh,
  notifySocketUnauthorized,
  RTC_LATCH_TIMEOUT_MS,
  SIGNAL_SILENCE_SUSPECT_MS,
  sanitizeIceServers,
  socketCloseAction,
  watchSuspendResume,
} from "@/lib/ws";
import type { DaemonChannel } from "./daemon-channel";
import type { DaemonConnection } from "./daemon-connection";
import { holdInFlight } from "./in-flight";

export const HOST_CONTROL_PROTOCOL = "spawn.host.ctl";
export const HOST_CONTROL_VERSION = 1;

/**
 * Why the owner of a device connection gave up a peer before its offer went
 * out (#182). It sends `{"type": "rtc.abandon", "reason": <one of these>,
 * "stage": <one of RTC_ABANDON_STAGES>}` on the signalling socket, once per
 * peer, and nothing else: no host, session, key or message. The server keeps
 * the last reason and stage and names them in its line about a short-lived
 * socket; it reads a reason off this list as "other" and a stage off its list
 * as not given, so the lists must match (`RTC_ABANDON_REASONS` and
 * `RTC_ABANDON_STAGES` in server/spawn_server/ws/host.py).
 */
export const RTC_ABANDON_REASONS = [
  // The trust decision (signed-rtc-trust.ts) said no.
  "pins_unreadable", // this browser's saved host approvals could not be read
  "host_refused", // the host's key is not the one this browser approved
  "identity_unreadable", // this browser's device key could not be read
  "identity_missing", // this browser holds no device key for the account
  "host_key_missing", // the server named no usable key for an unapproved host
  // Making the offer failed.
  "start_failed", // the browser would not create the peer
  "offer_failed", // creating or signing the offer threw
  // The attempt's deadline passed while it was still waiting on one step.
  "timed_out_trust", // the trust decision (local storage)
  "timed_out_offer", // creating or signing the offer
  "timed_out_endorsements", // the account's endorsements (an HTTP request)
  // The signalling socket was replaced while the offer was still being made.
  "replaced",
  "other",
] as const;
export type RtcAbandonReason = (typeof RTC_ABANDON_REASONS)[number];

/**
 * What a peer whose offer has not gone out yet is waiting on: being created,
 * the trust decision, creating and signing the offer, or the account's
 * endorsements. An `rtc.abandon` frame names the one it had reached.
 */
export const RTC_ABANDON_STAGES = ["starting", "trust", "offer", "endorsements"] as const;
type PreparingStage = (typeof RTC_ABANDON_STAGES)[number];
interface PreparingPeer {
  stage: PreparingStage;
}

function abandonReasonForCause(cause: SignedRtcTrustCause | undefined): RtcAbandonReason {
  return cause === "identity_unreadable" ||
    cause === "identity_missing" ||
    cause === "host_key_missing"
    ? cause
    : "other";
}

function abandonReasonForDecision(
  decision: Extract<SignedRtcTrustDecision, { mode: "unpinned" | "refuse" }>,
): RtcAbandonReason {
  if (decision.mode === "unpinned") return abandonReasonForCause(decision.cause);
  switch (decision.reason) {
    case "pin_storage_error":
      return "pins_unreadable";
    case "host_key_substituted":
    case "host_key_revoked":
    case "host_key_withheld":
      return "host_refused";
    case "browser_identity_unavailable":
      return decision.cause === "identity_missing" ? "identity_missing" : "identity_unreadable";
  }
}

const ABANDON_REASON_FOR_TIMEOUT: Record<PreparingStage, RtcAbandonReason> = {
  starting: "other",
  trust: "timed_out_trust",
  offer: "timed_out_offer",
  endorsements: "timed_out_endorsements",
};

const HOST_SIGNAL_SUBPROTOCOL = "spawn.host.v1";
const MAX_CONTROL_FRAME_BYTES = 16 * 1024;
const MAX_PENDING_REQUESTS = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 500;
const SIGNAL_WATCHDOG_MS = 80_000;
const RTC_DISCONNECTED_GRACE_MS = 5_000;
const RTC_CONFIG_REFRESH_TIMEOUT_MS = 2_000;
const RTC_RESUME_TIMEOUT_MS = 3_000;
const RTC_ICE_RESTART_TIMEOUT_MS = 10_000;
const STREAM_CHUNK_BYTES = 8 * 1024;
const STREAM_WINDOW_CHUNKS = 8;
const STREAM_BUFFERED_HIGH_WATER = 128 * 1024;
const STREAM_TIMEOUT_MS = 60_000;
const FALLBACK_DOWNLOAD_MEMORY_LIMIT = 32 * 1024 * 1024;
const MAX_STREAM_TOMBSTONES = 256;
const STREAM_TOMBSTONE_TTL_MS = 120_000;
/**
 * A daemon admits 4,096 request ids on one host-control channel, remembers
 * every one, and closes the channel at the next (daemon/src/host_control.rs,
 * MAX_SEEN_REQUESTS). A consumer that lives for hours — live metrics at one
 * request a second, a file explorer left open — dies there, and daemons
 * already installed will never forget an id. So a consumer swaps its channel
 * for a fresh one once it has sent the first number and nothing is in flight,
 * and never sends more than the second on one channel: past it, requests wait
 * for the swap. Keep this for as long as such daemons can be reached.
 */
export const CHANNEL_ROTATE_AFTER_REQUESTS = 3_500;
export const CHANNEL_REQUEST_BUDGET = 4_000;
/**
 * A daemon accepts 32 consumer channels per device and host, across every tab
 * of this browser (daemon/src/rtc_pair.rs, MAX_PAIR_CONTROLS), and closes any
 * channel past that before its hello. One such close can be a race with a
 * channel that is closing; a second in a row is the limit.
 */
const CONSUMER_REFUSALS_BEFORE_ERROR = 2;
const CONSUMER_REFUSED_RETRY_CAP_MS = 30_000;
export const CONSUMER_REFUSED_MESSAGE =
  "Too many SPAWN D views are open on this host. Close a few windows or tabs and this one reconnects on its own.";
/** What the person sees while this device's saved keys (its device key, its
 *  approved hosts) cannot be read: the attempt is refused and retried. */
export const STORAGE_READ_RETRYING_MESSAGE =
  "SPAWN D could not read this device's saved keys. Retrying…";
/**
 * The `code`s of an `rtc.status` this client acts on. Daemons and servers that
 * know codes send one from a fixed list, whose whole lives in `daemon/src`
 * and is mirrored in `server/spawn_server/ws/`; older ones send none. Any
 * other code (`not_approved` among them), an unknown one and none are handled
 * exactly as a status without a code always was.
 * - `capacity`, with `failed` or `unavailable`: the host has no room for
 *   another connection. Its answer, not a refusal of this device and not a
 *   fault a new connection would fix: say so (`HOST_FULL_MESSAGE`) and keep
 *   trying on the reconnect backoff, starting no take-over and no rebuild.
 * - `host_offline`: the server's own answer when no daemon is connected,
 *   handled as `unavailable`.
 * - `daemon_update_required`: the host's daemon must be updated first.
 */
export const RTC_STATUS_CODES_ACTED_ON = [
  "capacity",
  "host_offline",
  "daemon_update_required",
] as const;
/** What the person sees while a host answers `capacity`. The phone says the
 *  same, word for word. */
export const HOST_FULL_MESSAGE =
  "This host has no room for another connection right now. SPAWN D keeps trying.";
// A request whose acknowledgement is lost may or may not have taken effect, so
// it must never be transparently retried. Launching an application is exactly
// that: a lost ack could still have opened a window on someone's desktop.
const INDETERMINATE_REQUEST_OPERATIONS = new Set([
  "fs.mkdir",
  "fs.rename",
  "fs.remove",
  "desktop.reveal",
  "desktop.open",
]);
/**
 * Rendering a preview waits on a third-party QuickLook generator, and the first
 * one of a session also pays for QuickLook's agents starting up. This must stay
 * comfortably above the daemon's own render timeout so the host always gets to
 * answer with a real reason rather than the client giving up first.
 */
const PREVIEW_REQUEST_TIMEOUT_MS = 35_000;
/** Largest slice `fs.read.range` will return in one request. */
export const MAX_RANGE_BYTES = 16 * 1024 * 1024;
export const HOST_DIRECTORY_PAGE_ENTRIES = 96;

export class HostControlError extends Error {
  constructor(
    public readonly code: string,
    public readonly detail?: string,
  ) {
    super(detail || code);
    this.name = "HostControlError";
  }
}

/** One exact capacity reading, only ever carried by `spawn.host.ctl`. */
export interface HostCapacitySample {
  /** Whole-machine CPU use, 0-100, across every logical core. */
  cpu_percent: number;
  memory_used_bytes: number;
  memory_total_bytes: number;
  /** 1-minute load average where the platform keeps one. */
  load_one?: number | null;
  uptime_seconds: number;
}

/** What the machine is. Repeated on every sample so one request is enough. */
export interface HostCapacitySpec {
  cpu_cores: number;
  cpu_physical_cores?: number | null;
  cpu_model?: string | null;
  memory_bytes: number;
  gpu?: string | null;
}

export interface HostMetrics {
  sample: HostCapacitySample;
  spec?: HostCapacitySpec | null;
}

export interface HostDirEntry {
  name: string;
  path: string;
  kind: "file" | "directory" | "symlink" | "other";
  is_dir: boolean;
  size?: number | null;
  modified_at?: number | null;
}

export interface HostDirList {
  path: string;
  home_dir: string;
  parent?: string | null;
  entries: HostDirEntry[];
  next_cursor?: number | null;
  truncated?: boolean;
}

export interface HostFileOp {
  path?: string | null;
}

export interface HostFileStat {
  path: string;
  name: string;
  kind: "file" | "directory" | "symlink" | "other";
  size?: number | null;
  modified_at?: number | null;
  content_type?: string | null;
  open_allowed?: boolean;
}

/** One file an agent harness wrote for a window's conversation. */
export interface AgentTranscriptFile {
  path: string;
  name: string;
  size: number;
  modified_at?: number | null;
  /** `conversation` is the record itself; `subagent` a helper it ran;
   *  `input` a bare prompt history. */
  role: "conversation" | "subagent" | "input";
  conversation_id?: string | null;
}

/** Where the daemon looked for an agent's transcripts, and what it found. */
export interface AgentTranscriptReport {
  agent_kind: string;
  /** False when the daemon knows nothing about where this harness writes. */
  supported: boolean;
  transcripts: AgentTranscriptFile[];
  /** Display paths the daemon searched, for an empty answer to name. */
  searched: string[];
  truncated: boolean;
}

export interface AgentTranscriptQuery {
  agentKind: string;
  conversationId?: string | null;
  cwd?: string | null;
}

/** The host-control operation that locates transcripts; gate on it. */
export const AGENT_TRANSCRIPTS_OP = "agent.transcripts";

export interface HostReadStream {
  streamId: string;
  path: string;
  name: string;
  length: number;
  sha256: string;
  stream: ReadableStream<Uint8Array>;
}

/** A bounded slice. `sha256` covers the slice, not the whole file. */
export interface HostRangeStream extends HostReadStream {
  offset: number;
  fileSize: number;
  /** Opaque validator; changes whenever the file does. */
  version: string | null;
  contentType: string | null;
  /** The host's own verdict on whether it would launch this file. */
  openAllowed: boolean;
  /** The slice reached the end of the file. */
  eof: boolean;
}

/** A host-rendered preview image for a format the browser cannot draw. */
export interface HostPreviewStream extends HostReadStream {
  mime: string;
  width: number;
  height: number;
  version: string | null;
}

/** Render sizes the host accepts. An allowlist, never a clamped free integer. */
export const PREVIEW_PIXEL_SIZES = [128, 256, 512, 1024];

/** Drain a stream into one buffer. Only for content already known to be small. */
async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export type HostControlState =
  | "idle"
  | "connecting"
  | "open"
  | "ready"
  | "closed"
  | "error"
  | "unauthorized";
export type HostControlTerminalReason = "protocol_required" | "client_bug";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  mutation: boolean;
  dispatched: boolean;
  /** Set when this request opens a stream; see `StreamOpening`. */
  opening?: StreamOpening;
  removeAbort?: () => void;
}

/**
 * A stream-opening request's claim on its channel, counted in
 * `openingStreams` only while the request is actually on a channel: from its
 * dispatch until its stream is registered or it fails. One held for a swap
 * has no channel yet, so it must not keep the spent one from being swapped.
 */
interface StreamOpening {
  onChannel: boolean;
}

interface IncomingStream {
  controller: ReadableStreamDefaultController<Uint8Array>;
  nextSequence: number;
  acknowledged: number;
  received: number;
  expectedLength: number;
  expectedSha256: string;
  hash: Sha256;
  timer?: ReturnType<typeof setTimeout>;
}

interface CancelledIncomingStream {
  nextSequence: number;
  maxSequenceExclusive: number;
  received: number;
  expectedLength: number;
  expectedSha256: string;
  hash: Sha256;
  expiresAt: number;
}

interface OutgoingStream {
  resolve: (path: string) => void;
  reject: (error: Error) => void;
  commitDispatched: boolean;
  cancelSent: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface SignalMetadata {
  scope_type: "host";
  scope_id: string;
  protocol: typeof HOST_CONTROL_PROTOCOL;
  protocol_version: 1 | 2;
}

interface HostBindingMetadata {
  binding_nonce?: string;
  binding_generation?: number;
}

type SignalMessage =
  | ({
      type: "rtc.config";
      enabled: boolean;
      ice_servers?: RTCIceServer[];
      ice_transport_policy?: RTCIceTransportPolicy;
    } & SignalMetadata)
  | ({
      type: "rtc.answer";
      session_id: string;
      signed_envelope?: string;
      sdp?: string;
    } & SignalMetadata &
      HostBindingMetadata)
  | ({
      type: "rtc.candidate";
      session_id: string;
      candidate: RTCIceCandidateInit;
    } & SignalMetadata &
      HostBindingMetadata)
  | ({ type: "rtc.status"; session_id?: string; status: string; code?: string } & SignalMetadata &
      HostBindingMetadata);

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface HostControlRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** One account-scoped endorsement edge carried on an offer (device mesh §3),
 * in the exact wire shape the daemon reconstructs to re-verify. */
export interface CarriedEndorsement {
  account_id: string;
  endorser_public_key: string;
  endorsed_public_key: string;
  endorsed_device_id: string;
  signature: string;
}

export interface HostControlClientOptions {
  /** The sole physical connection owner uses signed host transport version 2. */
  deviceConnection?: boolean;
  /** UI consumers attach a control channel to the app-owned connection. */
  sharedConnection?: DaemonConnection;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxPendingRequests?: number;
  reconnectBaseDelayMs?: number;
  reconnectRandom?: () => number;
  watchdogMs?: number;
  resumeTimeoutMs?: number;
  iceRestartTimeoutMs?: number;
  /** How long a claimed-OPEN socket may be silent before wake() presumes it a
   * corpse and redials. Deterministic tests shorten it. */
  silenceSuspectMs?: number;
  /** Primarily useful for bounded clients and deterministic timeout tests. */
  streamTimeoutMs?: number;
  /** Resolve, per RTC generation, whether this host requires signed signaling,
   * may use raw (unpinned TOFU first-contact), or must be refused. */
  resolveSignedRtcTrust?: () => Promise<SignedRtcTrustDecision>;
  /** Account endorsement edges to carry on the offer so a daemon that does not
   * directly pin this browser can admit it via a chain to an anchor (§3). */
  loadCarriedEndorsements?: () => Promise<CarriedEndorsement[]>;
}

export class HostControlClient {
  private state: HostControlState = "idle";
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private channel: DaemonChannel | null = null;
  private helloReceived = false;
  private connectionError: string | null = null;
  private statsAt = 0;
  private connectionInfo: {
    kind: "direct" | "stun" | "relay" | null;
    rttMs: number | null;
    protocol: string | null;
  } = { kind: null, rttMs: null, protocol: null };
  private unsubscribeShared: (() => void) | null = null;
  private sessionId: string | null = null;
  private bindingNonce: string | null = null;
  private bindingGeneration: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Grows with every failed attempt; only `connectionWorks` sets it back.
  private reconnectAttempt = 0;
  // A 4010 close (the server lost its subscription) earns one reopen at once.
  // A second one with no working connection since waits like any failure.
  private immediateReopenUsed = false;
  private connectionAttempt = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private signalWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private rtcDisconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private rtcResumeTimer: ReturnType<typeof setTimeout> | null = null;
  private rtcIceRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private rtcConfigRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private rtcConfigRefreshResolve: (() => void) | null = null;
  private iceRestartInFlight = false;
  private iceRestartLatchedAt = 0;
  private resumeInFlight = false;
  /** When the server was last heard on the current socket; see wake(). */
  private lastSignalFrameAt = 0;
  private stopSuspendWatch: (() => void) | null = null;
  private latestIceServers: RTCIceServer[] | null = null;
  private latestIceTransportPolicy: RTCIceTransportPolicy = "all";
  private localCandidateGate: { block: () => void; release: () => void } | null = null;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private signedRtcSession: SignedRtcLiveSession | null = null;
  // True once the current generation has decided it will negotiate a signed
  // session, set BEFORE ICE gathering/offer so the legacy raw-answer branch is
  // unreachable during the window before signedRtcSession is armed. Reset on
  // every teardown so a fresh generation starts unpinned until it decides.
  private signedRtcRequired = false;
  private signedRtcDecisionForBinding: SignedRtcTrustDecision | null = null;
  private prefetchedTrustDecision: Promise<SignedRtcTrustDecision> | null = null;
  // What this generation's daemon said it can do, from its `hello`. Reset on
  // teardown so a reconnect onto a downgraded daemon cannot inherit a stale
  // capability set and keep offering actions that daemon no longer supports.
  private capabilities: ReadonlySet<string> = new Set();
  // Non-null when the last attempt was refused because the host identity could
  // not be verified against a local pin. Terminal: blocks auto-reconnect.
  private signedRtcRefusal: SignedRtcRefusalReason | null = null;
  // When the server or daemon last answered an offer of this client's with
  // `failed` or `disabled` (a host that has not approved this device answers
  // so, without a reason): it retries, but it has been told no.
  private offerFailedAt = 0;
  // The host's last answer was that it has no room for another connection
  // (`capacity`): said (`HOST_FULL_MESSAGE`) until it answers otherwise, a
  // peer says hello, or the connection is started again.
  private hostFull = false;
  // The peer `startRtc` is preparing, from its start until its offer is sent
  // or it is given up (#182). Null at every other time.
  private preparing: PreparingPeer | null = null;
  // A wire-version refusal is terminal too, but it is not a trust refusal and
  // must never be surfaced as one. The release watcher owns its recovery UI.
  private terminalReason: HostControlTerminalReason | null = null;
  private stopped = true;
  // Consumer channel accounting against the daemon's per-channel id budget
  // (CHANNEL_REQUEST_BUDGET). `rotating` is a replacement channel opening:
  // requests made meanwhile wait in `held` and go out after its hello, so the
  // swap is invisible to callers and the client never leaves `ready` for it.
  private channelRequests = 0;
  private rotating = false;
  private held: Array<{ requestId: string; frame: string }> = [];
  // Stream-opening requests sent on the channel whose stream is not
  // registered yet: their first frames are already on the way, so the channel
  // is not idle. A held one is not counted (see `StreamOpening`).
  private openingStreams = 0;
  private consumerRefusals = 0;
  private refusalTimer: ReturnType<typeof setTimeout> | null = null;
  // A consumer's failed or lost channels in a row, which its retry wait
  // doubles with, and the shared connection as it was when this
  // consumer last tried to open one: null until it tries on the connection as
  // it now is. Only a connection it has not tried opens one without the wait.
  private consumerFailures = 0;
  private attemptedOn: { generation: string | null } | null = null;
  private pending = new Map<string, PendingRequest>();
  private incomingStreams = new Map<string, IncomingStream>();
  private cancelledIncomingStreams = new Map<string, CancelledIncomingStream>();
  private outgoingStreams = new Map<string, OutgoingStream>();
  // Held while a stream is opening or under way either way: a reload of the
  // page would lose it (`lib/in-flight.ts`, `syncInFlight`).
  private releaseInFlight: (() => void) | null = null;
  private listeners = new Set<(state: HostControlState) => void>();
  private globalListenersInstalled = false;
  private readonly onVisibilityChange = () => {
    if (document.visibilityState === "visible") this.wake();
  };
  private readonly onWake = () => this.wake();

  constructor(
    readonly hostId: string,
    private readonly options: HostControlClientOptions = {},
  ) {}

  getConnectionGeneration(): string | null {
    return this.sessionId;
  }

  getSignalingTrust(): "verified" | "first_contact" | "raw" | null {
    const decision = this.signedRtcDecisionForBinding;
    return decision?.mode === "signed"
      ? decision.hostVerified
        ? "verified"
        : "first_contact"
      : decision?.mode === "unpinned"
        ? "raw"
        : null;
  }

  createDeviceChannel(label: string): RTCDataChannel {
    if (!this.options.deviceConnection || this.state !== "ready" || !this.pc)
      throw new Error("Daemon connection is not ready");
    return this.pc.createDataChannel(label, { ordered: true });
  }

  getConnectionInfo() {
    const pc = this.pc;
    if (pc?.connectionState === "connected" && Date.now() - this.statsAt >= 5_000) {
      this.statsAt = Date.now();
      void pc
        .getStats()
        .then((stats) => {
          if (pc !== this.pc) return;
          let selected: RTCStats | undefined;
          stats.forEach((entry) => {
            if (entry.type === "candidate-pair" && entry.state === "succeeded" && entry.nominated)
              selected = entry;
          });
          const pair = selected as RTCIceCandidatePairStats | undefined;
          const local = pair ? stats.get(pair.localCandidateId) : null;
          const remote = pair ? stats.get(pair.remoteCandidateId) : null;
          const candidates = [local?.candidateType, remote?.candidateType];
          this.connectionInfo = {
            kind: candidates.includes("relay")
              ? "relay"
              : candidates.some((value) => value === "srflx" || value === "prflx")
                ? "stun"
                : candidates.includes("host")
                  ? "direct"
                  : null,
            rttMs:
              typeof pair?.currentRoundTripTime === "number"
                ? Math.round(pair.currentRoundTripTime * 1000)
                : null,
            protocol: typeof local?.protocol === "string" ? local.protocol : null,
          };
        })
        .catch(() => {});
    }
    return this.connectionInfo;
  }

  retryConnection(): void {
    if (this.options.sharedConnection) {
      this.options.sharedConnection.retry();
      return;
    }
    this.close();
    this.connect();
  }

  /**
   * Replace a device connection's ready peer with a fresh one, on the same
   * signalling socket: the owner's answer to a peer that is connected, its
   * root channel answering, on which no new channel opens (`channel-watch.ts`).
   * The server and daemon hear `rtc.close` for the old binding before the new
   * offer. False when there is no ready peer of this client's own to replace.
   */
  rebuildPeer(): boolean {
    const sessionId = this.sessionId;
    if (this.options.sharedConnection || this.stopped || this.state !== "ready" || !sessionId)
      return false;
    this.fallBackToFreshRtc(sessionId);
    return true;
  }

  private connectShared(): void {
    const connection = this.options.sharedConnection;
    if (!connection || this.unsubscribeShared) return;
    this.unsubscribeShared = connection.subscribe(() => this.syncShared());
    this.syncShared();
  }

  private syncShared(): void {
    const connection = this.options.sharedConnection;
    if (!connection || this.stopped) return;
    const snapshot = connection.getSnapshot();
    this.signedRtcRefusal = snapshot.refusal;
    if (snapshot.state !== "ready") {
      // A new peer is a new budget of consumer channels at the daemon.
      this.clearConsumerRefusal();
      // Whatever comes back ready is a connection this consumer has not tried.
      this.attemptedOn = null;
      this.setState(snapshot.state);
      return;
    }
    if (this.channel?.readyState === "open" && this.helloReceived) {
      this.setState("ready");
      return;
    }
    if (this.channel?.readyState === "connecting" || this.channel?.readyState === "open") return;
    if (this.attemptedOn?.generation === snapshot.generation) {
      // After a failed, refused or lost channel on this connection the next
      // waits its turn: the shared connection publishes every few seconds
      // while it is ready (its round trip is in the snapshot), and opening
      // on each one spent the browser's channels as fast as it published.
      if (this.reconnectTimer || this.refusalTimer) return;
    } else if (this.attemptedOn) {
      // A new peer announced while ready: as above, a connection not tried.
      this.clearConsumerRefusal();
      this.clearConsumerWait();
    } else {
      // Not tried yet: open one now, the wait from the beginning.
      this.clearConsumerWait();
    }
    try {
      this.openConsumerChannel(connection);
      // A refused consumer keeps saying why while it tries again.
      if (this.consumerRefusals < CONSUMER_REFUSALS_BEFORE_ERROR) this.setState("connecting");
    } catch {
      // Not a refusal: whatever is wrong, it is no longer the view limit.
      this.clearConsumerRefusal();
      this.setState("error");
      this.scheduleReconnect();
    }
  }

  /** Open this consumer's own channel on the shared connection. Throws when the
   *  connection cannot take another. */
  private openConsumerChannel(connection: DaemonConnection): void {
    const id = crypto.randomUUID();
    this.attemptedOn = { generation: connection.getSnapshot().generation };
    const channel = connection.createChannel(`spawn.host.ctl/${id}`);
    this.sessionId = id;
    this.channel = channel;
    this.helloReceived = false;
    this.channelRequests = 0;
    let opened = false;
    channel.onopen = () => {
      opened = true;
    };
    channel.onmessage = ({ data }) => this.handleControlMessage(data, id);
    channel.onclose = () => this.consumerChannelLost(id, opened);
    channel.onerror = () => this.consumerChannelLost(id, opened);
    // A channel the owner tab never opens, or a daemon that never says hello,
    // must not leave this consumer (or the requests a swap is holding) waiting
    // for ever.
    this.clearConnectDeadline();
    this.connectTimer = setTimeout(
      () => {
        this.connectTimer = null;
        if (this.sessionId === id && !this.helloReceived) this.consumerChannelLost(id, false);
      },
      Math.max(1, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS),
    );
  }

  /**
   * This consumer's channel ended. One the daemon opened and closed before its
   * hello, while the connection itself is fine, was refused; refused twice in
   * a row, the consumer says why and retries on a slow backoff instead of
   * reopening every half second for as long as the view is open. Any other
   * ending breaks the row: the consumer stops blaming the limit and tries
   * again as it would after any lost channel.
   */
  private consumerChannelLost(id: string, opened: boolean): void {
    if (this.sessionId !== id) return;
    this.clearConnectDeadline();
    this.rotating = false;
    const refused =
      opened &&
      !this.helloReceived &&
      this.options.sharedConnection?.getSnapshot().state === "ready";
    if (!refused) {
      if (this.consumerRefusals >= CONSUMER_REFUSALS_BEFORE_ERROR) this.setState("connecting");
      this.clearConsumerRefusal();
      this.failRtc(id);
      return;
    }
    this.consumerRefusals += 1;
    if (this.consumerRefusals < CONSUMER_REFUSALS_BEFORE_ERROR) {
      this.failRtc(id);
      return;
    }
    this.cleanupRtc(true);
    this.connectionError = CONSUMER_REFUSED_MESSAGE;
    this.setState("error");
    if (this.refusalTimer) clearTimeout(this.refusalTimer);
    this.refusalTimer = setTimeout(
      () => {
        this.refusalTimer = null;
        this.syncShared();
      },
      backoffDelay(
        this.consumerRefusals - CONSUMER_REFUSALS_BEFORE_ERROR,
        {
          base: 4 * this.sharedReconnectDelayMs(),
          cap: CONSUMER_REFUSED_RETRY_CAP_MS,
        },
        this.options.reconnectRandom,
      ),
    );
  }

  private clearConsumerRefusal(): void {
    if (this.refusalTimer) clearTimeout(this.refusalTimer);
    this.refusalTimer = null;
    if (this.consumerRefusals >= CONSUMER_REFUSALS_BEFORE_ERROR) this.connectionError = null;
    this.consumerRefusals = 0;
  }

  /** A consumer's retry wait starts again from the beginning. */
  private clearConsumerWait(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.refusalTimer) clearTimeout(this.refusalTimer);
    this.refusalTimer = null;
    this.consumerFailures = 0;
  }

  private sharedReconnectDelayMs(): number {
    return Math.max(1, this.options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS);
  }

  /** Every place work on the channel settles calls this; cheap when not due. */
  private noteSettled(): void {
    this.syncInFlight();
    if (this.rotating || this.channelRequests < CHANNEL_ROTATE_AFTER_REQUESTS) return;
    queueMicrotask(() => this.rotateChannelWhenIdle());
  }

  /** Tell the page's count of work in flight (`lib/in-flight.ts`) whether a
   *  stream is opening or under way on this client: a file read, written or
   *  previewed, which a reload of the page would cut off. */
  private syncInFlight(): void {
    const streaming =
      this.openingStreams > 0 || this.incomingStreams.size > 0 || this.outgoingStreams.size > 0;
    if (streaming && !this.releaseInFlight) this.releaseInFlight = holdInFlight();
    else if (!streaming && this.releaseInFlight) {
      this.releaseInFlight();
      this.releaseInFlight = null;
    }
  }

  private channelIdle(): boolean {
    if (this.openingStreams > 0 || this.incomingStreams.size > 0 || this.outgoingStreams.size > 0)
      return false;
    for (const pending of this.pending.values()) if (pending.dispatched) return false;
    return true;
  }

  /**
   * Close a spent consumer channel and open its replacement, once nothing is
   * in flight on it: a stream or a request in progress belongs to the channel
   * it started on, and closing that channel would end it.
   */
  private rotateChannelWhenIdle(): void {
    const connection = this.options.sharedConnection;
    const previous = this.channel;
    if (
      !connection ||
      !previous ||
      this.stopped ||
      this.rotating ||
      !this.helloReceived ||
      this.state !== "ready" ||
      this.channelRequests < CHANNEL_ROTATE_AFTER_REQUESTS ||
      !this.channelIdle() ||
      connection.getSnapshot().state !== "ready"
    )
      return;
    this.rotating = true;
    previous.onopen = null;
    previous.onmessage = null;
    previous.onclose = null;
    previous.onerror = null;
    previous.close();
    this.cancelledIncomingStreams.clear();
    try {
      this.openConsumerChannel(connection);
    } catch {
      this.rotating = false;
      this.failRtc();
    }
  }

  private mustHoldRequests(): boolean {
    return (
      this.rotating ||
      (this.options.sharedConnection !== undefined &&
        this.channelRequests >= CHANNEL_REQUEST_BUDGET)
    );
  }

  private dispatchRequest(requestId: string, frame: string, pending: PendingRequest): void {
    try {
      const channel = this.channel;
      if (channel?.readyState !== "open") throw new Error("Host control channel is not ready");
      channel.send(frame);
      pending.dispatched = true;
      this.channelRequests += 1;
      if (pending.opening) {
        pending.opening.onChannel = true;
        this.openingStreams += 1;
        this.syncInFlight();
      }
    } catch (error) {
      this.finishPending(requestId);
      pending.reject(error instanceof Error ? error : new Error("Host control send failed"));
    }
  }

  /** A stream-opening request's claim ends: its stream is registered (and
   *  holds the channel itself) or the request failed. */
  private leaveChannel(opening: StreamOpening): void {
    if (!opening.onChannel) return;
    opening.onChannel = false;
    this.openingStreams -= 1;
    this.syncInFlight();
  }

  private flushHeld(): void {
    for (const { requestId, frame } of this.held.splice(0)) {
      const pending = this.pending.get(requestId);
      if (pending && !pending.dispatched) this.dispatchRequest(requestId, frame, pending);
    }
  }

  getState(): HostControlState {
    return this.state;
  }

  subscribe(listener: (state: HostControlState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  connect(): void {
    this.connectionError = null;
    this.hostFull = false;
    if (!this.stopped) return;
    this.stopped = false;
    this.signedRtcRefusal = null;
    this.terminalReason = null;
    if (this.options.sharedConnection) {
      this.connectShared();
      return;
    }
    this.installGlobalListeners();
    this.prefetchTrustDecision();
    this.openWebSocket();
  }

  /** The reason the last attempt was refused (unverifiable host identity), or
   * null. A refusal is terminal until an explicit reconnect. */
  getSignedRtcRefusal(): SignedRtcRefusalReason | null {
    return this.signedRtcRefusal;
  }

  getConnectionError(): string | null {
    return this.connectionError ?? (this.hostFull ? HOST_FULL_MESSAGE : null);
  }

  /** When an offer was last refused (`failed` or `disabled`); 0 if never. */
  getOfferFailedAt(): number {
    return this.offerFailedAt;
  }

  private requireTransportUpdate(message: string): void {
    this.close();
    this.connectionError = message;
    this.setState("error");
  }

  getTerminalReason(): HostControlTerminalReason | null {
    return this.terminalReason;
  }

  waitUntilReady(timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    this.connect();
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      let settled = false;
      const timer = setTimeout(
        () => {
          unsubscribe();
          reject(new HostControlError("connect_timeout", "Host control connection timed out"));
        },
        Math.max(1, timeoutMs),
      );
      unsubscribe = this.subscribe((state) => {
        if (state !== "ready") return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      });
      if (settled) unsubscribe();
    });
  }

  close(): void {
    this.stopped = true;
    this.unsubscribeShared?.();
    this.unsubscribeShared = null;
    this.uninstallGlobalListeners();
    this.connectionAttempt += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearConsumerRefusal();
    this.consumerFailures = 0;
    this.attemptedOn = null;
    this.clearConnectDeadline();
    this.clearSignalWatchdog();
    this.clearRtcRecoveryTimers();
    this.finishRtcConfigRefresh();
    this.cleanupRtc(true);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      this.detachWebSocket(ws);
      ws.close(1000, "host control closed");
    }
    this.rejectPending(new Error("Host control connection closed"));
    this.setState("closed");
  }

  request<T = unknown>(
    operation: string,
    payload?: unknown,
    options: HostControlRequestOptions = {},
  ): Promise<T> {
    return this.issueRequest<T>(operation, payload, options);
  }

  private issueRequest<T>(
    operation: string,
    payload: unknown,
    options: HostControlRequestOptions = {},
    opening?: StreamOpening,
  ): Promise<T> {
    // A swap in progress is still ready: the request waits for the new channel.
    if (this.state !== "ready" || (!this.rotating && this.channel?.readyState !== "open")) {
      return Promise.reject(new Error("Host control channel is not ready"));
    }
    if (this.pending.size >= this.maxPendingRequests()) {
      return Promise.reject(new Error("Too many pending host control requests"));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new DOMException("Host control request aborted", "AbortError"));
    }
    const requestId = crypto.randomUUID();
    const frame = JSON.stringify({
      version: HOST_CONTROL_VERSION,
      type: "request",
      request_id: requestId,
      operation,
      ...(payload === undefined ? {} : { payload }),
    });
    if (new TextEncoder().encode(frame).byteLength > MAX_CONTROL_FRAME_BYTES) {
      return Promise.reject(new Error("Host control request is too large"));
    }

    return new Promise<T>((resolve, reject) => {
      const timeoutMs = Math.max(
        1,
        options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      const timer = setTimeout(() => {
        const current = this.finishPending(requestId);
        if (!current) return;
        // A held request never reached the daemon: there is nothing to cancel.
        if (current.dispatched) this.sendCancel(requestId);
        current.reject(
          this.requestAcknowledgementLost(current, new Error("Host control request timed out")),
        );
      }, timeoutMs);
      const pending: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        mutation: INDETERMINATE_REQUEST_OPERATIONS.has(operation),
        dispatched: false,
        ...(opening ? { opening } : {}),
      };
      if (options.signal) {
        const onAbort = () => {
          const current = this.finishPending(requestId);
          if (!current) return;
          if (current.dispatched) this.sendCancel(requestId);
          current.reject(
            this.requestAcknowledgementLost(
              current,
              new DOMException("Host control request aborted", "AbortError"),
            ),
          );
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.removeAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }
      this.pending.set(requestId, pending);
      if (this.mustHoldRequests()) {
        this.held.push({ requestId, frame });
        this.rotateChannelWhenIdle();
        return;
      }
      this.dispatchRequest(requestId, frame, pending);
    });
  }

  ping(options?: HostControlRequestOptions): Promise<{ pong: true }> {
    return this.request<{ pong: true }>("ping", undefined, options);
  }

  home(options?: HostControlRequestOptions): Promise<{ home_dir: string }> {
    return this.request<{ home_dir: string }>("fs.home", undefined, options);
  }

  async listPage(
    path?: string,
    cursor = 0,
    options?: HostControlRequestOptions,
  ): Promise<HostDirList> {
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new HostControlError(
        "invalid_request",
        "Directory cursor must be a non-negative integer",
      );
    }
    const page = await this.request<HostDirList>(
      "fs.list",
      { ...(path ? { path } : {}), cursor },
      options,
    );
    const nextCursor = page?.next_cursor;
    if (
      !page ||
      typeof page.path !== "string" ||
      typeof page.home_dir !== "string" ||
      !Array.isArray(page.entries) ||
      page.entries.length > HOST_DIRECTORY_PAGE_ENTRIES ||
      (page.truncated !== undefined && typeof page.truncated !== "boolean") ||
      (nextCursor !== undefined &&
        nextCursor !== null &&
        (!Number.isSafeInteger(nextCursor) || nextCursor <= cursor))
    ) {
      this.failRtc();
      throw new HostControlError("invalid_response", "Host returned an invalid directory page");
    }
    return { ...page, next_cursor: typeof nextCursor === "number" ? nextCursor : null };
  }

  /** Return only the first page. Call listPage with next_cursor to continue. */
  list(path?: string, options?: HostControlRequestOptions): Promise<HostDirList> {
    return this.listPage(path, 0, options);
  }

  mkdir(path: string, options?: HostControlRequestOptions): Promise<HostFileOp> {
    return this.request<HostFileOp>("fs.mkdir", { path }, options);
  }

  rename(
    path: string,
    name: string,
    overwrite = false,
    options?: HostControlRequestOptions,
  ): Promise<HostFileOp> {
    return this.request<HostFileOp>("fs.rename", { path, name, overwrite }, options);
  }

  remove(
    path: string,
    recursive = false,
    options?: HostControlRequestOptions,
  ): Promise<HostFileOp> {
    return this.request<HostFileOp>("fs.remove", { path, recursive }, options);
  }

  /**
   * Issue a stream-producing request and wire up its incoming half.
   *
   * `fs.read`, `fs.read.range` and `fs.preview` all follow the same shape — a
   * declaration carrying `stream_id`/`length`/`sha256`, then chunk frames under
   * an ack window. The window, the running digest, the timeout, the cancel
   * tombstone: all of it is integrity-critical and exists exactly once, here.
   */
  private async beginStream<T extends { stream_id: string; length: number; sha256: string }>(
    operation: string,
    payload: Record<string, unknown>,
    options?: HostControlRequestOptions,
  ): Promise<{ declaration: T; stream: ReadableStream<Uint8Array> }> {
    const opening: StreamOpening = { onChannel: false };
    try {
      return await this.openIncomingStream<T>(operation, payload, opening, options);
    } finally {
      this.leaveChannel(opening);
      this.noteSettled();
    }
  }

  private async openIncomingStream<T extends { stream_id: string; length: number; sha256: string }>(
    operation: string,
    payload: Record<string, unknown>,
    opening: StreamOpening,
    options?: HostControlRequestOptions,
  ): Promise<{ declaration: T; stream: ReadableStream<Uint8Array> }> {
    const declaration = await this.issueRequest<T>(operation, payload, options, opening);
    const { stream_id: streamId, length, sha256 } = declaration ?? ({} as T);
    this.pruneIncomingTombstones();
    if (
      typeof streamId !== "string" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      typeof sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(sha256) ||
      this.incomingStreams.has(streamId) ||
      this.cancelledIncomingStreams.has(streamId)
    ) {
      this.failRtc();
      throw new HostControlError("invalid_response", "Host returned an invalid read stream");
    }
    let state: IncomingStream | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          state = {
            controller,
            nextSequence: 0,
            acknowledged: 0,
            received: 0,
            expectedLength: length,
            expectedSha256: sha256,
            hash: new Sha256(),
          };
          this.incomingStreams.set(streamId, state);
          this.syncInFlight();
          this.resetIncomingTimeout(streamId, state);
        },
        pull: () => {
          const current = this.incomingStreams.get(streamId);
          if (!current || current.acknowledged >= current.nextSequence) return;
          current.acknowledged += 1;
          this.sendStreamFrame("stream.ack", streamId, { sequence: current.acknowledged });
        },
        cancel: () => {
          const current = this.incomingStreams.get(streamId);
          if (current) clearTimeout(current.timer);
          if (current && !this.rememberIncomingCancellation(streamId, current)) {
            this.failRtc();
            return;
          }
          this.incomingStreams.delete(streamId);
          this.cancelStream(streamId);
          this.noteSettled();
        },
      },
      { highWaterMark: 4 },
    );
    if (!state) throw new HostControlError("stream_failed", "Could not initialize file stream");
    return { declaration, stream };
  }

  async readFile(path: string, options?: HostControlRequestOptions): Promise<HostReadStream> {
    const { declaration, stream } = await this.beginStream<{
      stream_id: string;
      path: string;
      name: string;
      length: number;
      sha256: string;
    }>("fs.read", { path }, options);
    return {
      streamId: declaration.stream_id,
      path: declaration.path,
      name: declaration.name,
      length: declaration.length,
      sha256: declaration.sha256,
      stream,
    };
  }

  /**
   * Read a bounded slice.
   *
   * Distinct from `fs.read` rather than an option on it, deliberately: an older
   * daemon ignores unknown payload keys, so a ranged `fs.read` would silently
   * stream — and whole-file hash — a 512 MiB video when 4 KiB was wanted. A
   * separate operation earns a clean `unsupported_operation` instead.
   *
   * `sha256` here covers the returned slice, not the file, so the digest check
   * that guards `fs.read` guards this identically.
   */
  async readRange(
    path: string,
    offset: number,
    length: number,
    options?: HostControlRequestOptions,
  ): Promise<HostRangeStream> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new HostControlError("invalid_request", "Range offset must be a non-negative integer");
    }
    if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_RANGE_BYTES) {
      throw new HostControlError("invalid_request", "Range length must be between 1 and 16 MiB");
    }
    const { declaration, stream } = await this.beginStream<{
      stream_id: string;
      path: string;
      name: string;
      offset: number;
      length: number;
      file_size: number;
      sha256: string;
      version?: string;
      content_type?: string;
      preview_kind?: string;
      open_allowed?: boolean;
      eof?: boolean;
    }>("fs.read.range", { path, offset, length }, options);
    // The host may return less than asked for (a short tail) but never more:
    // more would mean the digest covers bytes we did not budget for.
    if (declaration.length > length) {
      await stream.cancel("oversized range");
      this.failRtc();
      throw new HostControlError("invalid_response", "Host returned more bytes than requested");
    }
    return {
      streamId: declaration.stream_id,
      path: declaration.path,
      name: declaration.name,
      length: declaration.length,
      sha256: declaration.sha256,
      offset: declaration.offset,
      fileSize: declaration.file_size,
      version: declaration.version ?? null,
      contentType: declaration.content_type ?? null,
      openAllowed: declaration.open_allowed === true,
      eof: declaration.eof === true,
      stream,
    };
  }

  /**
   * Ask the host to render a preview image for a file the browser cannot draw.
   *
   * `maxPixels` is an allowlist rather than a clamp: a free integer lets a
   * caller ask a third-party QuickLook generator for a 16384px render and
   * allocate a gigabyte on someone's laptop.
   */
  async previewImage(
    path: string,
    maxPixels: number,
    options?: HostControlRequestOptions,
  ): Promise<HostPreviewStream> {
    if (!PREVIEW_PIXEL_SIZES.includes(maxPixels)) {
      throw new HostControlError("invalid_request", "Unsupported preview size");
    }
    const { declaration, stream } = await this.beginStream<{
      stream_id: string;
      path: string;
      name: string;
      length: number;
      sha256: string;
      content_type?: string;
      width?: number;
      height?: number;
      version?: string;
    }>(
      "fs.preview",
      { path, max_pixels: maxPixels },
      { timeoutMs: PREVIEW_REQUEST_TIMEOUT_MS, ...options },
    );
    return {
      streamId: declaration.stream_id,
      path: declaration.path,
      name: declaration.name,
      length: declaration.length,
      sha256: declaration.sha256,
      mime: declaration.content_type ?? "image/png",
      width: declaration.width ?? 0,
      height: declaration.height ?? 0,
      version: declaration.version ?? null,
      stream,
    };
  }

  /**
   * The first `limit` bytes of a file.
   *
   * Never cancels a whole-file read to get them. Cancelling leaves a tombstone,
   * and enough live tombstones tear the control channel down — a disconnect is
   * a far worse outcome than a missing preview. So: read it whole when it is
   * already small enough, use a real ranged read when the host offers one, and
   * otherwise decline.
   */
  async readHead(
    path: string,
    limit: number,
    options: HostControlRequestOptions & { size?: number | null } = {},
  ): Promise<{ bytes: Uint8Array; total: number; truncated: boolean }> {
    const { size, ...request } = options;
    if (typeof size === "number" && size <= limit) {
      const read = await this.readFile(path, request);
      const bytes = await collectStream(read.stream);
      return { bytes, total: read.length, truncated: false };
    }
    if (!this.hasCapability("fs.read.range")) {
      throw new HostControlError(
        "range_unsupported",
        "This host cannot read part of a file, and the file is too large to read whole",
      );
    }
    const read = await this.readRange(path, 0, limit, request);
    const bytes = await collectStream(read.stream);
    return { bytes, total: read.fileSize, truncated: !read.eof };
  }

  /** Metadata for one entry, without listing its parent. */
  async stat(path: string, options?: HostControlRequestOptions): Promise<HostFileStat> {
    const result = await this.request<HostFileStat>("fs.stat", { path }, options);
    if (
      !result ||
      typeof result.path !== "string" ||
      typeof result.name !== "string" ||
      typeof result.kind !== "string" ||
      (result.size !== null && result.size !== undefined && !Number.isSafeInteger(result.size))
    ) {
      this.failRtc();
      throw new HostControlError("invalid_response", "Host returned an invalid file stat");
    }
    return result;
  }

  /**
   * Where the agent running in a window left its own record of the
   * conversation — Claude Code's `.jsonl` under `~/.claude/projects`, a
   * Codex rollout, aider's chat history. Locate only: each file named is
   * then read with `readFile`, so a transcript is a host file like any
   * other and never crosses the server. Gated on `agent.transcripts`; an
   * older daemon answers `unsupported_operation` as an ordinary error.
   * Conversation ids travel only as UUIDs (`canonicalConversationId`), both
   * ways: one that is anything else is not asked about, and a file named
   * with one is named with none.
   */
  async agentTranscripts(
    query: AgentTranscriptQuery,
    options?: HostControlRequestOptions,
  ): Promise<AgentTranscriptReport> {
    const conversationId = canonicalConversationId(query.conversationId);
    const result = await this.request<AgentTranscriptReport>(
      AGENT_TRANSCRIPTS_OP,
      {
        agent_kind: query.agentKind,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(query.cwd ? { cwd: query.cwd } : {}),
      },
      options,
    );
    if (
      !result ||
      typeof result.agent_kind !== "string" ||
      typeof result.supported !== "boolean" ||
      !Array.isArray(result.transcripts) ||
      !Array.isArray(result.searched) ||
      result.transcripts.some(
        (file) =>
          !file ||
          typeof file.path !== "string" ||
          typeof file.name !== "string" ||
          !Number.isSafeInteger(file.size) ||
          (file.role !== "conversation" && file.role !== "subagent" && file.role !== "input"),
      )
    ) {
      this.failRtc();
      throw new HostControlError("invalid_response", "Host returned an invalid transcript report");
    }
    return {
      ...result,
      transcripts: result.transcripts.map((file) => ({
        ...file,
        conversation_id: canonicalConversationId(file.conversation_id),
      })),
    };
  }

  /**
   * Which conversation a window is actually in, read by its daemon from the
   * window's own processes and the agent's live-session registry — the id
   * `/clear`, `/branch`, `/resume` or agent view moved it to, and whether a
   * process outside the window holds it. Gated on `conv.v1`; a daemon without
   * it answers `unsupported_operation`, and a legacy host channel
   * `pair_required`.
   */
  async inspectConversation(
    sessionId: string,
    options?: HostControlRequestOptions,
  ): Promise<ConversationInspection> {
    const result = await this.request<unknown>(
      CONVERSATION_INSPECT_OP,
      { session_id: sessionId },
      options,
    );
    const inspection = parseConversationInspection(result);
    if (!inspection) {
      this.failRtc();
      throw new HostControlError(
        "invalid_response",
        "Host returned an invalid conversation report",
      );
    }
    return inspection;
  }

  /**
   * Whether the Codex this window is about to run accepts `--no-daemon`: the
   * daemon runs `codex --no-daemon --version` with the environment and in the
   * folder the window's shell was started with. Null when it cannot tell.
   * Gated on `conv.v1`; an older daemon answers `unsupported_operation`.
   */
  async codexNoDaemon(
    sessionId: string,
    options?: HostControlRequestOptions,
  ): Promise<boolean | null> {
    const result = await this.request<unknown>(
      CONVERSATION_LAUNCH_OP,
      { session_id: sessionId },
      options,
    );
    const answer = parseCodexNoDaemon(result);
    if (answer === undefined) {
      throw new HostControlError("invalid_response", "Host returned an invalid launch report");
    }
    return answer;
  }

  /**
   * Select the file in the host's file manager.
   *
   * Reveal never executes the target, so unlike `openDefault` it is offered for
   * any path the daemon will resolve, directories included.
   */
  reveal(path: string, options?: HostControlRequestOptions): Promise<HostFileOp> {
    return this.request<HostFileOp>("desktop.reveal", { path }, options);
  }

  /**
   * Hand the file to the host's default application for its type.
   *
   * The payload is a path and nothing else — there is no field for an
   * application, arguments or flags, so no caller can steer what gets launched.
   * The daemon still re-checks the file itself on every call; anything this
   * client believes about openability is a hint for the menu, never a grant.
   */
  openDefault(path: string, options?: HostControlRequestOptions): Promise<HostFileOp> {
    return this.request<HostFileOp>("desktop.open", { path }, options);
  }

  /**
   * Exact capacity for this host, straight from its daemon.
   *
   * The whole point of asking here rather than reading the host list: the
   * server is given a five-level bucket every thirty seconds, and these
   * numbers have no server code path at all (see `daemon/src/host_metrics.rs`
   * and docs/TRUST.md). A host with telemetry switched off never advertises
   * `host.metrics`, so callers must gate on `hasCapability` and draw nothing
   * rather than showing an empty gauge.
   */
  async metrics(options?: HostControlRequestOptions): Promise<HostMetrics> {
    const result = await this.request<HostMetrics>("host.metrics", {}, options);
    const sample = result?.sample;
    if (
      !sample ||
      typeof sample.cpu_percent !== "number" ||
      !Number.isFinite(sample.cpu_percent) ||
      !Number.isSafeInteger(sample.memory_total_bytes) ||
      !Number.isSafeInteger(sample.memory_used_bytes)
    ) {
      // Same posture as `stat`: a malformed answer on this channel means the
      // peer is not the daemon this client thinks it is talking to.
      this.failRtc();
      throw new HostControlError("invalid_response", "Host returned an invalid capacity sample");
    }
    return result;
  }

  /** Operations this generation's daemon advertised in its `hello`. */
  getCapabilities(): ReadonlySet<string> {
    return this.capabilities;
  }

  hasCapability(operation: string): boolean {
    return this.capabilities.has(operation);
  }

  async downloadFile(path: string, options?: HostControlRequestOptions): Promise<Blob> {
    const read = await this.readFile(path, options);
    if (read.length > FALLBACK_DOWNLOAD_MEMORY_LIMIT) {
      await read.stream.cancel("native streaming download unavailable");
      throw new HostControlError(
        "streaming_download_required",
        "This browser must provide a streaming file destination for downloads over 32 MiB",
      );
    }
    return new Response(read.stream, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(read.length),
      },
    }).blob();
  }

  async saveFileToBrowser(path: string, suggestedName: string): Promise<void> {
    const picker = (
      window as unknown as {
        showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{
          createWritable: () => Promise<WritableStream<Uint8Array>>;
        }>;
      }
    ).showSaveFilePicker;
    if (picker) {
      // Invoke the picker before any network await so the browser still sees
      // this as part of the user's click gesture.
      const handle = await picker({ suggestedName });
      const read = await this.readFile(path);
      const writable = await handle.createWritable();
      await read.stream.pipeTo(writable);
      return;
    }
    const blob = await this.downloadFile(path);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = suggestedName;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async uploadFile(
    file: File,
    options: { dir: string; overwrite?: boolean; signal?: AbortSignal },
  ): Promise<HostFileOp> {
    // The file is hashed before its stream exists; a reload would lose that
    // too (`lib/in-flight.ts`).
    const release = holdInFlight();
    try {
      const sha256 = await hashStream(file.stream());
      const path = await this.writeStream(
        file.stream(),
        {
          dir: options.dir,
          name: file.name || "file",
          length: file.size,
          sha256,
          overwrite: options.overwrite,
        },
        options.signal,
      );
      return { path };
    } finally {
      release();
    }
  }

  async writeStream(
    stream: ReadableStream<Uint8Array>,
    declaration: {
      dir: string;
      name: string;
      length: number;
      sha256: string;
      overwrite?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<string> {
    // Holds its channel until the stream is registered below; see `StreamOpening`.
    const opening: StreamOpening = { onChannel: false };
    let streamId: string;
    try {
      const begin = await this.issueRequest<{ stream_id: string }>(
        "fs.write.begin",
        declaration,
        { signal, timeoutMs: this.streamTimeoutMs() },
        opening,
      );
      streamId = begin.stream_id;
      if (typeof streamId !== "string" || this.outgoingStreams.has(streamId)) {
        throw new HostControlError("invalid_response", "Host returned an invalid write stream");
      }
    } catch (error) {
      this.leaveChannel(opening);
      this.noteSettled();
      throw error;
    }
    let terminalError: Error | null = null;
    let rejectTerminal!: (error: Error) => void;
    const terminal = new Promise<never>((_, reject) => {
      rejectTerminal = reject;
    });
    // The failure promise is deliberately raced with every blocking pump step.
    // Attach a handler immediately in case the peer fails before the first read.
    void terminal.catch(() => {});
    let outgoing!: OutgoingStream;
    const committed = new Promise<string>((resolve, reject) => {
      outgoing = {
        resolve,
        reject: (error: Error) => {
          terminalError ??= error;
          rejectTerminal(error);
          reject(error);
        },
        commitDispatched: false,
        cancelSent: false,
      };
      this.outgoingStreams.set(streamId, outgoing);
      this.syncInFlight();
      this.resetOutgoingTimeout(streamId, outgoing);
    });
    // Registered: the stream itself now keeps the channel from being swapped.
    this.leaveChannel(opening);
    void committed.catch(() => {});
    const reader = stream.getReader();
    let cleanup: Promise<void> | null = null;
    const stop = (reason: Error): Promise<void> => {
      if (cleanup) return cleanup;
      cleanup = (async () => {
        this.cancelOutgoing(streamId, outgoing);
        const pending = this.outgoingStreams.get(streamId);
        if (pending) {
          clearTimeout(pending.timer);
          this.outgoingStreams.delete(streamId);
          pending.reject(this.writeAcknowledgementLost(pending, reason));
          this.noteSettled();
        }
        await reader.cancel(reason).catch(() => {});
      })();
      return cleanup;
    };
    const abort = () => {
      void stop(new DOMException("Host file write aborted", "AbortError"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    const raceTerminal = async <T>(operation: Promise<T>): Promise<T> => {
      if (terminalError) throw terminalError;
      return await Promise.race([operation, terminal]);
    };
    let sequence = 0;
    let sent = 0;
    try {
      for (;;) {
        if (signal?.aborted) throw new DOMException("Host file write aborted", "AbortError");
        const { done, value } = await raceTerminal(reader.read());
        if (done) break;
        for (let offset = 0; offset < value.byteLength; offset += STREAM_CHUNK_BYTES) {
          const chunk = value.subarray(offset, offset + STREAM_CHUNK_BYTES);
          sent += chunk.byteLength;
          if (sent > declaration.length) {
            throw new HostControlError("length_mismatch", "Input exceeds declared length");
          }
          await raceTerminal(this.waitForWritable(signal));
          if (terminalError) throw terminalError;
          this.sendStreamFrame("stream.chunk", streamId, {
            sequence,
            bytes_b64: bytesToBase64(chunk),
          });
          const pending = this.outgoingStreams.get(streamId);
          if (pending) this.resetOutgoingTimeout(streamId, pending);
          sequence += 1;
        }
      }
      if (sent !== declaration.length) {
        throw new HostControlError("length_mismatch", "Input does not match declared length");
      }
      if (terminalError) throw terminalError;
      this.sendStreamFrame("stream.end", streamId, {
        length: declaration.length,
        sha256: declaration.sha256,
      });
      const pending = this.outgoingStreams.get(streamId);
      if (pending) pending.commitDispatched = true;
      return await committed;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Host file write failed");
      await stop(failure);
      throw failure;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (cleanup) await cleanup;
      reader.releaseLock();
    }
  }

  async transferFileTo(
    destination: HostControlClient,
    path: string,
    destDir: string,
    overwrite = false,
    signal?: AbortSignal,
  ): Promise<HostFileOp> {
    const source = await this.readFile(path, { signal, timeoutMs: this.streamTimeoutMs() });
    try {
      const destinationPath = await destination.writeStream(
        source.stream,
        {
          dir: destDir,
          name: source.name,
          length: source.length,
          sha256: source.sha256,
          overwrite,
        },
        signal,
      );
      return { path: destinationPath };
    } catch (error) {
      await source.stream.cancel(error).catch(() => {});
      throw error;
    }
  }

  private openWebSocket(): void {
    if (this.stopped) return;
    this.prefetchTrustDecision();
    const attempt = ++this.connectionAttempt;
    const preserveHealthyRtc = this.hasHealthyRtc();
    let resumeNeeded = preserveHealthyRtc;
    const previous = this.ws;
    this.ws = null;
    if (previous) {
      this.abandonPreparing("replaced", undefined, previous);
      this.detachWebSocket(previous);
      previous.close();
    }
    if (!preserveHealthyRtc) this.setState("connecting");
    this.clearConnectDeadline();
    if (!preserveHealthyRtc) this.armConnectDeadline(attempt);
    let ws: WebSocket;
    try {
      ws = new WebSocket(
        `${buildHostWsUrl(this.hostId)}${this.options.deviceConnection ? "&rtc_version=2" : ""}`,
        HOST_SIGNAL_SUBPROTOCOL,
      );
    } catch {
      // No socket, so no word from the host: what it said before is stale.
      this.hostFull = false;
      this.setState("error");
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    let pingSeen = false;
    const armWatchdog = () => {
      if (!pingSeen || !this.isCurrentWebSocket(ws, attempt)) return;
      this.clearSignalWatchdog();
      this.signalWatchdogTimer = setTimeout(
        () => {
          if (this.isCurrentWebSocket(ws, attempt)) ws.close(4008, "keepalive timeout");
        },
        Math.max(1, this.options.watchdogMs ?? SIGNAL_WATCHDOG_MS),
      );
    };
    ws.onopen = () => {
      if (!this.isCurrentWebSocket(ws, attempt)) return;
      this.lastSignalFrameAt = Date.now();
      if (!this.hasHealthyRtc()) this.setState("open");
    };
    ws.onmessage = (event) => {
      if (!this.isCurrentWebSocket(ws, attempt)) return;
      this.lastSignalFrameAt = Date.now();
      if (typeof event.data !== "string") {
        if (this.signedRtcSession !== null) this.failRtc();
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        this.failRtc();
        return;
      }
      if (!isJsonObject(parsed)) {
        this.failRtc();
        return;
      }
      if (pingSeen) armWatchdog();
      if (parsed.type === "ping") {
        pingSeen = true;
        armWatchdog();
        if (typeof parsed.ts === "number" && Number.isFinite(parsed.ts)) {
          ws.send(JSON.stringify({ type: "pong", ts: parsed.ts }));
        }
        return;
      }
      if (parsed.type === "error") {
        if (this.resumeInFlight) this.fallBackFromResume();
        return;
      }
      const message = parsed as unknown as SignalMessage;
      if (
        this.options.deviceConnection &&
        message.type === "rtc.config" &&
        message.protocol_version !== 2
      ) {
        this.requireTransportUpdate("Update the SPAWN D server to share daemon connections.");
        return;
      }
      if (!this.matchesMetadata(message)) {
        if (message.type === "rtc.answer" && this.signedRtcSession !== null) this.failRtc();
        return;
      }
      // An accepted socket, its `rtc.config`, a ping or an error frame says
      // nothing about whether the host can be reached: the server sends the
      // config the moment it accepts, daemon or no daemon. None of them
      // restarts the reconnect backoff (#176).
      if (message.type === "rtc.config" && message.enabled) {
        if (!this.hasHealthyRtc()) this.setState("open");
        this.latestIceServers = sanitizeIceServers(message.ice_servers ?? []);
        this.latestIceTransportPolicy = message.ice_transport_policy === "relay" ? "relay" : "all";
        this.finishRtcConfigRefresh();
        if (resumeNeeded && this.hasHealthyRtc()) {
          resumeNeeded = false;
          this.resumeHealthyRtc(ws, attempt);
        } else if (!this.pc) {
          void this.startRtc(this.latestIceServers, this.latestIceTransportPolicy, ws, attempt);
        } else if (this.pc.connectionState !== "connected") {
          void this.restartIce("wake");
        }
      } else if (message.type === "rtc.config") {
        this.latestIceServers = null;
        this.finishRtcConfigRefresh();
        this.cleanupRtc(true);
        this.setState("error");
      } else if (message.type === "rtc.answer" && this.signedRtcSession !== null) {
        this.captureBindingMetadata(message);
        const pc = this.pc;
        const session = this.signedRtcSession;
        const expectedSessionId = this.sessionId ?? undefined;
        if (!pc || expectedSessionId === undefined) {
          this.failRtc(expectedSessionId);
          return;
        }
        void session
          .verifyAndApplyAnswer(pc, message)
          .then(() => {
            if (!this.isCurrentWebSocket(ws, attempt) || this.pc !== pc) return;
            if (pc.connectionState === "connected") this.clearRtcIceRestartTimer();
            for (const candidate of this.pendingRemoteCandidates.splice(0)) {
              void pc.addIceCandidate(candidate).catch(() => {});
            }
          })
          .catch(() => {
            if (this.isCurrentWebSocket(ws, attempt)) this.failRtc(expectedSessionId);
          });
      } else if (
        message.type === "rtc.answer" &&
        !this.signedRtcRequired &&
        message.session_id === this.sessionId
      ) {
        this.captureBindingMetadata(message);
        // Legacy unpinned (TOFU) path only. Once this generation has selected
        // signed mode, signedRtcRequired stays true for its whole lifetime, so
        // a raw answer can never reach the peer's remote-description setter here
        // — even in the window before signedRtcSession is armed; it is dropped.
        const pc = this.pc;
        if (!pc) return;
        if (typeof message.sdp !== "string") {
          this.failRtc(message.session_id);
          return;
        }
        void pc
          .setRemoteDescription({ type: "answer", sdp: message.sdp })
          .then(() => {
            if (!this.isCurrentWebSocket(ws, attempt) || this.pc !== pc) return;
            if (pc.connectionState === "connected") this.clearRtcIceRestartTimer();
            for (const candidate of this.pendingRemoteCandidates.splice(0)) {
              void pc.addIceCandidate(candidate).catch(() => {});
            }
          })
          .catch(() => {
            if (this.isCurrentWebSocket(ws, attempt)) this.failRtc(message.session_id);
          });
      } else if (message.type === "rtc.candidate" && message.session_id === this.sessionId) {
        this.captureBindingMetadata(message);
        if (this.pc?.remoteDescription) {
          void this.pc.addIceCandidate(message.candidate).catch(() => {});
        } else {
          this.pendingRemoteCandidates.push(message.candidate);
        }
      } else if (message.type === "rtc.status" && message.session_id === this.sessionId) {
        const code = RTC_STATUS_CODES_ACTED_ON.find((acted) => acted === message.code);
        if (code === "daemon_update_required") {
          this.requireTransportUpdate("Update SPAWN D on this host to share its connection.");
          return;
        }
        this.captureBindingMetadata(message);
        if (["resumed", "rebound", "signalling_lost", "connected"].includes(message.status)) {
          if (message.status === "resumed") {
            this.clearRtcResumeTimer();
            this.hostFull = false;
            this.connectionWorks();
          }
          return;
        }
        const failure = ["failed", "disabled", "unavailable"].includes(message.status);
        if (
          code === "capacity" &&
          (message.status === "failed" || message.status === "unavailable")
        ) {
          // No room at the host: neither a refusal of this device nor a
          // reason to give up on a peer sooner. Say so, and retry on the
          // reconnect backoff like any failed attempt.
          this.hostFull = true;
          this.failRtc(message.session_id);
          return;
        }
        if (failure) this.hostFull = false;
        // The server's own answer when no daemon is connected.
        const status = code === "host_offline" && failure ? "unavailable" : message.status;
        if (this.resumeInFlight && status === "unavailable") {
          this.fallBackFromResume();
          return;
        }
        if (status === "failed" || status === "disabled") this.offerFailedAt = Date.now();
        if (failure) {
          if (this.iceRestartInFlight && status === "unavailable") {
            this.fallBackToFreshRtc(this.sessionId);
          } else {
            this.failRtc(message.session_id);
          }
        }
      }
    };
    ws.onerror = () => {
      if (!this.isCurrentWebSocket(ws, attempt)) return;
      // The signalling socket failed: "no room" was the host's word on it,
      // and says nothing about this outage. It returns if the host says so again.
      this.hostFull = false;
      this.setState("error");
    };
    ws.onclose = (event) => {
      if (!this.isCurrentWebSocket(ws, attempt)) return;
      this.hostFull = false;
      this.detachWebSocket(ws);
      this.ws = null;
      this.clearSignalWatchdog();
      this.clearConnectDeadline();
      this.finishRtcConfigRefresh();
      this.clearRtcResumeTimer();
      const action = socketCloseAction(event?.code ?? 1006);
      if (
        !this.hasHealthyRtc() ||
        action === "unauthorized" ||
        action === "client_bug" ||
        action === "client_stale"
      ) {
        this.cleanupRtc(false);
      }
      if (action === "client_stale") {
        this.terminalReason = "protocol_required";
        this.setState("error");
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("spawn:client-stale", { detail: { hard: true } }));
        }
        return;
      }
      if (action === "unauthorized") {
        this.stopped = true;
        this.setState("unauthorized");
        notifySocketUnauthorized();
        return;
      }
      if (action === "client_bug") {
        this.terminalReason = "client_bug";
        this.setState("error");
        console.error("SPAWN D host signalling stopped after a client protocol error.");
        return;
      }
      if (action === "reconnect_immediately") {
        // The first reopens at once, as a 4010 always has. A second with no
        // working connection since reopens the same way, on the schedule.
        if (this.immediateReopenUsed && this.reconnectTimer) return;
        const delay = this.immediateReopenUsed ? this.nextReconnectDelay() : 0;
        this.immediateReopenUsed = true;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.openWebSocket();
        }, delay);
        return;
      }
      if (!this.stopped) this.scheduleReconnect();
    };
  }

  private async startRtc(
    iceServers: RTCIceServer[],
    iceTransportPolicy: RTCIceTransportPolicy,
    ws: WebSocket,
    attempt: number,
  ): Promise<void> {
    if (!this.isCurrentWebSocket(ws, attempt)) return;
    this.cleanupRtc(true);
    if (!this.isCurrentWebSocket(ws, attempt) || ws.readyState !== WebSocket.OPEN) return;
    // A peer started on a socket that is already open (a rebuild, an ICE
    // restart or a resume that gave up) gets the deadline a socket's first
    // peer has; one that starts while that deadline runs keeps what is left.
    // Without it an offer never answered waited for ever.
    if (!this.connectTimer) this.armConnectDeadline(attempt);
    const sessionId = crypto.randomUUID();
    const preparing: PreparingPeer = { stage: "starting" };
    this.preparing = preparing;
    let pc: RTCPeerConnection;
    let channel: RTCDataChannel;
    try {
      pc = new RTCPeerConnection({
        iceServers: sanitizeIceServers(iceServers),
        iceTransportPolicy,
        iceCandidatePoolSize: 1,
      });
      channel = pc.createDataChannel(HOST_CONTROL_PROTOCOL, { ordered: true });
    } catch {
      this.abandonPreparing("start_failed", preparing);
      this.failRtc();
      return;
    }
    this.pc = pc;
    this.channel = channel;
    this.sessionId = sessionId;
    this.bindingNonce = null;
    this.bindingGeneration = null;
    this.pendingRemoteCandidates = [];
    // Locally-gathered ICE candidates carry the session_id. Emitting them
    // before the (possibly signed) offer is armed and sent would disclose the
    // session to the server ahead of the signed envelope, reopening the raw
    // remote-answer race. Buffer them until the offer is on the wire.
    let offerSent = false;
    const pendingLocalCandidates: RTCIceCandidateInit[] = [];
    pc.onicecandidate = (event) => {
      if (!event.candidate || this.sessionId !== sessionId || !this.isCurrentWebSocket(ws, attempt))
        return;
      const candidate = event.candidate.toJSON();
      if (!offerSent) {
        pendingLocalCandidates.push(candidate);
        return;
      }
      this.sendSignal(
        {
          type: "rtc.candidate",
          session_id: sessionId,
          candidate,
          ...(this.bindingNonce ? { binding_nonce: this.bindingNonce } : {}),
          ...(this.bindingGeneration !== null
            ? { binding_generation: this.bindingGeneration }
            : {}),
        },
        ws,
        attempt,
      );
    };
    this.localCandidateGate = {
      block: () => {
        offerSent = false;
      },
      release: () => {
        offerSent = true;
        for (const candidate of pendingLocalCandidates.splice(0)) {
          this.sendSignal(
            {
              type: "rtc.candidate",
              session_id: sessionId,
              candidate,
              ...(this.bindingNonce ? { binding_nonce: this.bindingNonce } : {}),
              ...(this.bindingGeneration !== null
                ? { binding_generation: this.bindingGeneration }
                : {}),
            },
            ws,
            attempt,
          );
        }
      },
    };
    pc.onconnectionstatechange = () => {
      if (this.sessionId !== sessionId || this.pc !== pc) return;
      if (pc.connectionState === "connected") {
        // Connected alone shows nothing works: a peer can connect while its
        // daemon never says hello, and its deadline then redialled about
        // every fifteen seconds for ever. A peer whose daemon has already
        // said hello and that connects again (an ICE restart, which brings
        // no new hello) has shown it.
        if (this.helloReceived) this.connectionWorks();
        if (
          this.options.deviceConnection &&
          this.capabilities.size &&
          this.channel?.readyState === "open"
        )
          this.setState("ready");
        this.clearRtcDisconnectedTimer();
        this.clearRtcIceRestartTimer();
      } else if (pc.connectionState === "disconnected") {
        if (this.options.deviceConnection) this.setState("connecting");
        if (!this.rtcDisconnectedTimer) {
          this.rtcDisconnectedTimer = setTimeout(() => {
            this.rtcDisconnectedTimer = null;
            if (this.sessionId === sessionId && pc.connectionState === "disconnected") {
              void this.restartIce("disconnected");
            }
          }, RTC_DISCONNECTED_GRACE_MS);
        }
      } else if (pc.connectionState === "failed") {
        if (this.options.deviceConnection) this.setState("connecting");
        void this.restartIce("failed");
      } else if (pc.connectionState === "closed") {
        this.failRtc(sessionId);
      }
    };
    channel.onmessage = (event) => {
      if (this.sessionId !== sessionId || this.channel !== channel) return;
      this.handleControlMessage(event.data, sessionId);
    };
    channel.onclose = () => {
      if (this.sessionId === sessionId && this.channel === channel) this.failRtc(sessionId);
    };
    channel.onerror = () => {
      if (this.sessionId !== sessionId || this.channel !== channel) return;
      this.setState("error");
      this.failRtc(sessionId);
    };

    try {
      // Resolve trust BEFORE creating the offer: the decision reads IndexedDB,
      // and deciding afterwards delays the offer past ICE gathering, which both
      // emits candidates ahead of the offer and biases ICE toward a relay pair.
      let decision: SignedRtcTrustDecision = { mode: "unpinned" };
      if (this.options.resolveSignedRtcTrust) {
        const decisionPromise = this.prefetchedTrustDecision ?? this.resolveTrustDecision();
        this.prefetchedTrustDecision = null;
        preparing.stage = "trust";
        decision = await decisionPromise;
        if (this.sessionId !== sessionId || !this.isCurrentWebSocket(ws, attempt)) return;
      }
      if (
        (this.options.deviceConnection && decision.mode === "unpinned") ||
        (decision.mode === "refuse" && decision.storageReadFailed === true)
      ) {
        // The provider only connects a registered device, so an unpinned
        // decision is a failed read of its identity (IndexedDB) or of the
        // host's key, not a verdict; so is a refusal because the saved keys
        // could not be read (WebKit loses IndexedDB after a sleep, and reads
        // fine on the next try). Stopping here for good left a tab silently
        // dead behind a "keeps retrying" overlay for hours (2026-09-28), and
        // the desktop app refused an approved host until restarted: say so
        // and retry on the ordinary backoff instead. This attempt still opens
        // nothing: no offer, signed or raw, goes out on it.
        this.connectionError = STORAGE_READ_RETRYING_MESSAGE;
        this.setState("error");
        this.abandonPreparing(abandonReasonForDecision(decision), preparing);
        this.failRtc(sessionId);
        return;
      }
      if (decision.mode === "refuse") {
        // Host identity could not be verified against a local pin. Refuse the
        // control channel outright — no raw fallback, no auto-reconnect.
        this.signedRtcRefusal = decision.reason;
        this.setState("error");
        this.abandonPreparing(abandonReasonForDecision(decision), preparing);
        this.failRtc(sessionId);
        return;
      }
      preparing.stage = "offer";
      this.signedRtcRefusal = null;
      this.connectionError = null;
      // Commit to signed mode for this generation BEFORE gathering starts, so
      // the legacy raw-answer branch is gated off for the entire lifetime of a
      // signed generation, not only once signedRtcSession is assigned below.
      this.signedRtcRequired = decision.mode === "signed";
      this.signedRtcDecisionForBinding = decision;

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.sessionId !== sessionId || !this.isCurrentWebSocket(ws, attempt)) return;
      const nextSignedRtcSession =
        decision.mode === "signed"
          ? new SignedRtcLiveSession(
              {
                scopeType: "host",
                scopeId: this.hostId,
                protocol: HOST_CONTROL_PROTOCOL,
                protocolVersion: this.options.deviceConnection ? 2 : 1,
              },
              sessionId,
              decision.capability,
            )
          : null;
      const carrier = nextSignedRtcSession
        ? await nextSignedRtcSession.createOffer(offer.sdp ?? "")
        : { sdp: offer.sdp ?? "" };
      // A device the host does not directly pin carries its account endorsement
      // edges so the daemon can admit it via a chain to an anchor (device mesh
      // §3). Best-effort: on failure the offer still goes, and a directly-pinned
      // device is admitted exactly as before.
      let carried: CarriedEndorsement[] = [];
      if (nextSignedRtcSession && this.options.loadCarriedEndorsements) {
        preparing.stage = "endorsements";
        try {
          carried = await this.options.loadCarriedEndorsements();
        } catch {
          carried = [];
        }
      }
      if (this.sessionId !== sessionId || !this.isCurrentWebSocket(ws, attempt)) return;
      this.signedRtcSession = nextSignedRtcSession;
      const offerFrame: Record<string, unknown> = {
        type: "rtc.offer",
        session_id: sessionId,
        ...carrier,
      };
      if (carried.length > 0) offerFrame.carried_endorsements = carried;
      if (this.preparing === preparing) this.preparing = null;
      this.sendSignal(offerFrame, ws, attempt);
      // The offer (signed envelope when signed) is now the first frame that can
      // disclose this session to the server. Only now release the buffered
      // local candidates, and let later ones flow directly.
      this.localCandidateGate?.release();
    } catch {
      if (!this.isCurrentWebSocket(ws, attempt)) return;
      this.abandonPreparing("offer_failed", preparing);
      this.failRtc(sessionId);
    }
  }

  /**
   * The peer being prepared will not make its offer: tell the server why, and
   * the stage it had reached, in one `rtc.abandon` frame on `ws` (#182). Only
   * a device connection says so, only once per peer, only for `expected` (when
   * given) and only while the socket is open; a deliberate close says nothing.
   */
  private abandonPreparing(
    reason: RtcAbandonReason,
    expected?: PreparingPeer,
    ws: WebSocket | null = this.ws,
  ): void {
    const preparing = this.preparing;
    if (!preparing || (expected !== undefined && preparing !== expected)) return;
    this.preparing = null;
    if (!this.options.deviceConnection || this.stopped) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: "rtc.abandon", reason, stage: preparing.stage }));
    } catch {
      // A socket that cannot take it is being replaced; the attempt is over either way.
    }
  }

  private async resolveTrustDecision(): Promise<SignedRtcTrustDecision> {
    if (!this.options.resolveSignedRtcTrust) return { mode: "unpinned" };
    return this.options
      .resolveSignedRtcTrust()
      .catch(() => ({ mode: "refuse", reason: "pin_storage_error" }) as const);
  }

  private prefetchTrustDecision(): void {
    if (this.options.resolveSignedRtcTrust) {
      this.prefetchedTrustDecision ??= this.resolveTrustDecision();
    }
  }

  private captureBindingMetadata(message: HostBindingMetadata): void {
    if (typeof message.binding_nonce === "string" && /^[0-9a-f]{32}$/.test(message.binding_nonce)) {
      this.bindingNonce = message.binding_nonce;
    }
    if (
      typeof message.binding_generation === "number" &&
      Number.isSafeInteger(message.binding_generation) &&
      message.binding_generation > 0
    ) {
      this.bindingGeneration = message.binding_generation;
    }
  }

  private async refreshRtcConfigIfStale(): Promise<void> {
    if (!this.latestIceServers || !iceServersNeedRefresh(this.latestIceServers)) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (this.rtcConfigRefreshResolve) {
      await new Promise<void>((resolve) => {
        const previous = this.rtcConfigRefreshResolve;
        this.rtcConfigRefreshResolve = () => {
          previous?.();
          resolve();
        };
      });
      return;
    }
    ws.send(JSON.stringify({ type: "rtc.config.request" }));
    await new Promise<void>((resolve) => {
      this.rtcConfigRefreshResolve = resolve;
      this.rtcConfigRefreshTimer = setTimeout(
        () => this.finishRtcConfigRefresh(),
        RTC_CONFIG_REFRESH_TIMEOUT_MS,
      );
    });
  }

  private async startRtcWithLatest(): Promise<void> {
    await this.refreshRtcConfigIfStale();
    const ws = this.ws;
    if (
      this.stopped ||
      this.pc ||
      !this.latestIceServers ||
      !ws ||
      ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    await this.startRtc(
      this.latestIceServers,
      this.latestIceTransportPolicy,
      ws,
      this.connectionAttempt,
    );
  }

  private async restartIce(_reason: "disconnected" | "failed" | "wake"): Promise<void> {
    const pc = this.pc;
    const sessionId = this.sessionId;
    // A restart still "in flight" past its deadline is frozen mid-await, not
    // slow — honouring the latch would make every later retry a no-op.
    if (this.iceRestartInFlight && Date.now() - this.iceRestartLatchedAt < RTC_LATCH_TIMEOUT_MS) {
      return;
    }
    if (!pc || !sessionId) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    if (!this.bindingNonce || this.bindingGeneration === null) {
      this.fallBackToFreshRtc(sessionId);
      return;
    }
    this.iceRestartInFlight = true;
    this.iceRestartLatchedAt = Date.now();
    await this.refreshRtcConfigIfStale();
    if (this.pc !== pc || this.sessionId !== sessionId || !this.latestIceServers) {
      this.clearRtcIceRestartTimer();
      return;
    }
    try {
      pc.setConfiguration({
        iceServers: this.latestIceServers,
        iceTransportPolicy: this.latestIceTransportPolicy,
      });
      this.pendingRemoteCandidates = [];
      this.localCandidateGate?.block();
      pc.restartIce();
      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);
      if (this.pc !== pc || this.sessionId !== sessionId) {
        this.clearRtcIceRestartTimer();
        return;
      }
      let carrier: { signed_envelope: string } | { sdp: string };
      if (this.signedRtcDecisionForBinding?.mode === "signed") {
        const nextSignedSession = new SignedRtcLiveSession(
          {
            scopeType: "host",
            scopeId: this.hostId,
            protocol: HOST_CONTROL_PROTOCOL,
            protocolVersion: this.options.deviceConnection ? 2 : 1,
          },
          sessionId,
          this.signedRtcDecisionForBinding.capability,
        );
        carrier = await nextSignedSession.createOffer(offer.sdp ?? "");
        this.signedRtcSession?.abort();
        this.signedRtcSession = nextSignedSession;
      } else {
        carrier = { sdp: offer.sdp ?? "" };
      }
      this.sendSignal({
        type: "rtc.offer",
        session_id: sessionId,
        binding_nonce: this.bindingNonce,
        binding_generation: this.bindingGeneration,
        ice_restart: true,
        ...carrier,
      });
      this.localCandidateGate?.release();
      this.rtcIceRestartTimer = setTimeout(
        () => this.fallBackToFreshRtc(sessionId),
        Math.max(1, this.options.iceRestartTimeoutMs ?? RTC_ICE_RESTART_TIMEOUT_MS),
      );
    } catch {
      this.clearRtcIceRestartTimer();
      this.fallBackToFreshRtc(sessionId);
    }
  }

  private fallBackToFreshRtc(expectedSessionId: string | null): void {
    if (!expectedSessionId || this.sessionId !== expectedSessionId) return;
    this.clearRtcIceRestartTimer();
    this.cleanupRtc(true);
    this.prefetchTrustDecision();
    if (this.ws?.readyState === WebSocket.OPEN && this.latestIceServers) {
      void this.startRtcWithLatest();
    } else {
      this.scheduleReconnect();
    }
  }

  private hasHealthyRtc(): boolean {
    return this.pc?.connectionState === "connected" && this.channel?.readyState === "open";
  }

  private resumeHealthyRtc(ws: WebSocket, attempt: number): boolean {
    if (!this.hasHealthyRtc()) return false;
    if (!this.sessionId || !this.bindingNonce || this.bindingGeneration === null) {
      this.fallBackFromResume();
      return false;
    }
    if (this.resumeInFlight) return true;
    this.resumeInFlight = true;
    this.sendSignal(
      {
        type: "rtc.resume",
        session_id: this.sessionId,
        binding_nonce: this.bindingNonce,
        binding_generation: this.bindingGeneration,
      },
      ws,
      attempt,
    );
    this.rtcResumeTimer = setTimeout(
      () => this.fallBackFromResume(),
      Math.max(1, this.options.resumeTimeoutMs ?? RTC_RESUME_TIMEOUT_MS),
    );
    return true;
  }

  private fallBackFromResume(): void {
    this.clearRtcResumeTimer();
    this.cleanupRtc(false);
    this.prefetchTrustDecision();
    if (this.ws?.readyState === WebSocket.OPEN && this.latestIceServers) {
      void this.startRtcWithLatest();
    } else {
      this.scheduleReconnect();
    }
  }

  private handleControlMessage(raw: unknown, sessionId: string): void {
    if (this.sessionId !== sessionId) return;
    if (typeof raw !== "string") {
      this.failRtc(sessionId);
      return;
    }
    if (new TextEncoder().encode(raw).byteLength > MAX_CONTROL_FRAME_BYTES) {
      this.failRtc(sessionId);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.failRtc(sessionId);
      return;
    }
    if (!isJsonObject(parsed)) {
      this.failRtc(sessionId);
      return;
    }
    const message = parsed as {
      version?: number;
      type?: string;
      protocol?: string;
      request_id?: string;
      ok?: boolean;
      result?: unknown;
      error?: { code?: string; detail?: string };
      stream_id?: string;
      sequence?: number;
      bytes_b64?: string;
      length?: number;
      sha256?: string;
      path?: string;
      capabilities?: unknown;
    };
    if (message.version !== HOST_CONTROL_VERSION) {
      this.failRtc(sessionId);
      return;
    }
    if (message.type === "hello" && message.protocol === HOST_CONTROL_PROTOCOL) {
      this.helloReceived = true;
      this.hostFull = false;
      this.clearConnectDeadline();
      this.connectionWorks();
      // Parsed before `ready` so no subscriber can observe a ready client with
      // an empty capability set and decide the host supports nothing. A
      // malformed list degrades to "offers nothing extra" rather than failing
      // the channel: the connection is fine, we just cannot read its menu.
      this.capabilities = parseCapabilities(message.capabilities);
      if (this.options.deviceConnection && !this.capabilities.has("session.transport.v1")) {
        this.requireTransportUpdate("Update SPAWN D on this host to share its connection.");
        return;
      }
      if (this.options.sharedConnection) {
        this.clearConsumerRefusal();
        this.consumerFailures = 0;
        this.connectionError = null;
        this.rotating = false;
        this.flushHeld();
      }
      this.setState("ready");
      return;
    }
    if (message.type?.startsWith("stream.")) {
      if (typeof message.stream_id !== "string") {
        this.failRtc(sessionId);
        return;
      }
      if (message.type === "stream.chunk") {
        const incoming = this.incomingStreams.get(message.stream_id);
        if (!incoming) {
          const accepted = this.acceptCancelledIncomingChunk(
            message.stream_id,
            message.sequence,
            message.bytes_b64,
          );
          if (accepted === true) return;
          this.failRtc(sessionId);
          return;
        }
        if (message.sequence !== incoming.nextSequence || typeof message.bytes_b64 !== "string") {
          this.failRtc(sessionId);
          return;
        }
        let bytes: Uint8Array;
        try {
          bytes = base64ToBytes(message.bytes_b64);
        } catch {
          this.failRtc(sessionId);
          return;
        }
        if (
          bytes.byteLength === 0 ||
          bytes.byteLength > STREAM_CHUNK_BYTES ||
          incoming.received + bytes.byteLength > incoming.expectedLength
        ) {
          this.failRtc(sessionId);
          return;
        }
        incoming.nextSequence += 1;
        incoming.received += bytes.byteLength;
        incoming.hash.update(bytes);
        incoming.controller.enqueue(bytes);
        this.resetIncomingTimeout(message.stream_id, incoming);
        return;
      }
      if (message.type === "stream.end") {
        const incoming = this.incomingStreams.get(message.stream_id);
        if (!incoming) {
          const accepted = this.acceptCancelledIncomingEnd(
            message.stream_id,
            message.length,
            message.sha256,
          );
          if (accepted === true) return;
          this.failRtc(sessionId);
          return;
        }
        this.incomingStreams.delete(message.stream_id);
        clearTimeout(incoming.timer);
        this.noteSettled();
        const digest = incoming.hash.digestHex();
        if (
          message.length !== incoming.expectedLength ||
          incoming.received !== incoming.expectedLength ||
          message.sha256 !== incoming.expectedSha256 ||
          digest !== incoming.expectedSha256
        ) {
          incoming.controller.error(
            new HostControlError("integrity_mismatch", "Host file stream failed integrity checks"),
          );
        } else {
          incoming.controller.close();
        }
        return;
      }
      if (message.type === "stream.committed") {
        const outgoing = this.outgoingStreams.get(message.stream_id);
        if (!outgoing || typeof message.path !== "string") {
          this.failRtc(sessionId);
          return;
        }
        this.outgoingStreams.delete(message.stream_id);
        clearTimeout(outgoing.timer);
        outgoing.resolve(message.path);
        this.noteSettled();
        return;
      }
      if (message.type === "stream.error") {
        const error = new HostControlError(
          message.error?.code ?? "stream_failed",
          message.error?.detail,
        );
        const incoming = this.incomingStreams.get(message.stream_id);
        if (incoming) {
          this.incomingStreams.delete(message.stream_id);
          clearTimeout(incoming.timer);
          incoming.controller.error(error);
          this.noteSettled();
          return;
        }
        this.pruneIncomingTombstones();
        if (this.cancelledIncomingStreams.delete(message.stream_id)) return;
        const outgoing = this.outgoingStreams.get(message.stream_id);
        if (outgoing) {
          this.outgoingStreams.delete(message.stream_id);
          clearTimeout(outgoing.timer);
          outgoing.reject(error);
          this.noteSettled();
          return;
        }
        this.failRtc(sessionId);
        return;
      }
      this.failRtc(sessionId);
      return;
    }
    if (message.type !== "response" || typeof message.request_id !== "string") return;
    const pending = this.finishPending(message.request_id);
    if (!pending) return;
    if (message.ok) pending.resolve(message.result);
    else
      pending.reject(
        new HostControlError(
          message.error?.code ?? "request_failed",
          message.error?.detail ?? "Host control request failed",
        ),
      );
  }

  private sendSignal(
    values: Record<string, unknown>,
    expectedWs?: WebSocket,
    expectedAttempt?: number,
  ): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (expectedWs !== undefined && ws !== expectedWs) return;
    if (expectedAttempt !== undefined && this.connectionAttempt !== expectedAttempt) return;
    ws.send(
      JSON.stringify({
        ...values,
        scope_type: "host",
        scope_id: this.hostId,
        protocol: HOST_CONTROL_PROTOCOL,
        protocol_version: this.options.deviceConnection ? 2 : 1,
      }),
    );
  }

  private matchesMetadata(message: SignalMessage): boolean {
    return (
      message.scope_type === "host" &&
      message.scope_id === this.hostId &&
      message.protocol === HOST_CONTROL_PROTOCOL &&
      message.protocol_version === (this.options.deviceConnection ? 2 : 1)
    );
  }

  private sendCancel(requestId: string): void {
    if (this.channel?.readyState !== "open") return;
    try {
      this.channel.send(
        JSON.stringify({ version: HOST_CONTROL_VERSION, type: "cancel", request_id: requestId }),
      );
    } catch {
      // Cancellation is best-effort. Timeout/abort must still settle the
      // original request even if the channel failed between those steps.
    }
  }

  private sendStreamFrame(
    type: "stream.chunk" | "stream.end" | "stream.cancel" | "stream.ack",
    streamId: string,
    values: Record<string, unknown> = {},
  ): void {
    const channel = this.channel;
    if (channel?.readyState !== "open") {
      throw new HostControlError("connection_closed", "Host control channel is not open");
    }
    const frame = JSON.stringify({
      version: HOST_CONTROL_VERSION,
      type,
      stream_id: streamId,
      ...values,
    });
    if (new TextEncoder().encode(frame).byteLength > MAX_CONTROL_FRAME_BYTES) {
      throw new HostControlError("frame_too_large", "Host stream frame exceeds the limit");
    }
    channel.send(frame);
  }

  private cancelStream(streamId: string): void {
    try {
      this.sendStreamFrame("stream.cancel", streamId);
    } catch {
      // Best effort: local cancellation and cleanup must still settle even if
      // the DataChannel was lost at the same moment.
    }
  }

  private pruneIncomingTombstones(): void {
    const now = Date.now();
    for (const [streamId, tombstone] of this.cancelledIncomingStreams) {
      if (tombstone.expiresAt <= now) this.cancelledIncomingStreams.delete(streamId);
    }
  }

  private rememberIncomingCancellation(streamId: string, incoming: IncomingStream): boolean {
    this.pruneIncomingTombstones();
    if (
      !this.cancelledIncomingStreams.has(streamId) &&
      this.cancelledIncomingStreams.size >= MAX_STREAM_TOMBSTONES
    ) {
      return false;
    }
    this.cancelledIncomingStreams.set(streamId, {
      nextSequence: incoming.nextSequence,
      maxSequenceExclusive: incoming.acknowledged + STREAM_WINDOW_CHUNKS,
      received: incoming.received,
      expectedLength: incoming.expectedLength,
      expectedSha256: incoming.expectedSha256,
      hash: incoming.hash,
      expiresAt: Date.now() + STREAM_TOMBSTONE_TTL_MS,
    });
    return true;
  }

  private acceptCancelledIncomingChunk(
    streamId: string,
    sequence: unknown,
    encoded: unknown,
  ): boolean | null {
    this.pruneIncomingTombstones();
    const tombstone = this.cancelledIncomingStreams.get(streamId);
    if (!tombstone) return null;
    if (
      sequence !== tombstone.nextSequence ||
      tombstone.nextSequence >= tombstone.maxSequenceExclusive ||
      typeof encoded !== "string"
    ) {
      return false;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(encoded);
    } catch {
      return false;
    }
    if (
      bytes.byteLength === 0 ||
      bytes.byteLength > STREAM_CHUNK_BYTES ||
      tombstone.received + bytes.byteLength > tombstone.expectedLength
    ) {
      return false;
    }
    tombstone.nextSequence += 1;
    tombstone.received += bytes.byteLength;
    tombstone.hash.update(bytes);
    return true;
  }

  private acceptCancelledIncomingEnd(
    streamId: string,
    length: unknown,
    sha256: unknown,
  ): boolean | null {
    this.pruneIncomingTombstones();
    const tombstone = this.cancelledIncomingStreams.get(streamId);
    if (!tombstone) return null;
    this.cancelledIncomingStreams.delete(streamId);
    return (
      length === tombstone.expectedLength &&
      tombstone.received === tombstone.expectedLength &&
      sha256 === tombstone.expectedSha256 &&
      tombstone.hash.digestHex() === tombstone.expectedSha256
    );
  }

  private resetIncomingTimeout(streamId: string, incoming: IncomingStream): void {
    clearTimeout(incoming.timer);
    incoming.timer = setTimeout(() => {
      if (this.incomingStreams.get(streamId) !== incoming) return;
      if (!this.rememberIncomingCancellation(streamId, incoming)) {
        this.failRtc();
        return;
      }
      this.incomingStreams.delete(streamId);
      this.cancelStream(streamId);
      incoming.controller.error(new HostControlError("stream_timeout", "File read timed out"));
      this.noteSettled();
    }, this.streamTimeoutMs());
  }

  private resetOutgoingTimeout(streamId: string, outgoing: OutgoingStream): void {
    clearTimeout(outgoing.timer);
    outgoing.timer = setTimeout(() => {
      if (this.outgoingStreams.get(streamId) !== outgoing) return;
      this.outgoingStreams.delete(streamId);
      this.cancelOutgoing(streamId, outgoing);
      outgoing.reject(
        this.writeAcknowledgementLost(
          outgoing,
          new HostControlError("stream_timeout", "File write timed out"),
        ),
      );
      this.noteSettled();
    }, this.streamTimeoutMs());
  }

  private async waitForWritable(signal?: AbortSignal): Promise<void> {
    for (;;) {
      const channel = this.channel;
      if (channel?.readyState !== "open") {
        throw new HostControlError("connection_closed", "Host control channel is not open");
      }
      if (channel.bufferedAmount <= STREAM_BUFFERED_HIGH_WATER) return;
      if (signal?.aborted) throw new DOMException("Host file write aborted", "AbortError");
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, 10);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException("Host file write aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  private finishPending(requestId: string): PendingRequest | undefined {
    const pending = this.pending.get(requestId);
    if (!pending) return undefined;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.removeAbort?.();
    if (pending.dispatched) this.noteSettled();
    return pending;
  }

  private requestAcknowledgementLost(pending: PendingRequest, fallback: Error): Error {
    if (!pending.mutation || !pending.dispatched) return fallback;
    return new HostControlError(
      "outcome_unknown",
      "The host mutation may have completed; reconcile host state before retrying",
    );
  }

  private writeAcknowledgementLost(outgoing: OutgoingStream, fallback: Error): Error {
    if (!outgoing.commitDispatched) return fallback;
    return new HostControlError(
      "outcome_unknown",
      "The host write may have committed; reconcile host state before retrying",
    );
  }

  private cancelOutgoing(streamId: string, outgoing: OutgoingStream): void {
    if (outgoing.cancelSent) return;
    outgoing.cancelSent = true;
    this.cancelStream(streamId);
  }

  private rejectPending(error: Error): void {
    for (const requestId of [...this.pending.keys()]) {
      const pending = this.finishPending(requestId);
      if (pending) pending.reject(this.requestAcknowledgementLost(pending, error));
    }
  }

  private cleanupRtc(notifyServer: boolean): void {
    // A peer still being prepared is given up with the rest; where no caller
    // named a reason first, it is "other". Without a socket to say it on, it
    // simply ends.
    if (notifyServer) this.abandonPreparing("other");
    this.preparing = null;
    const sessionId = this.sessionId;
    const bindingNonce = this.bindingNonce;
    const bindingGeneration = this.bindingGeneration;
    this.sessionId = null;
    this.bindingNonce = null;
    this.bindingGeneration = null;
    this.clearRtcRecoveryTimers();
    this.signedRtcSession?.abort();
    this.signedRtcSession = null;
    this.signedRtcRequired = false;
    this.signedRtcDecisionForBinding = null;
    this.capabilities = new Set();
    this.helloReceived = false;
    this.channelRequests = 0;
    this.rotating = false;
    // Held requests are still pending, so rejectPending below settles them.
    this.held = [];
    this.connectionInfo = { kind: null, rttMs: null, protocol: null };
    if (notifyServer && sessionId && !this.options.sharedConnection) {
      this.sendSignal({
        type: "rtc.close",
        session_id: sessionId,
        ...(bindingNonce ? { binding_nonce: bindingNonce } : {}),
        ...(bindingGeneration !== null ? { binding_generation: bindingGeneration } : {}),
      });
    }
    const channel = this.channel;
    const pc = this.pc;
    this.channel = null;
    this.pc = null;
    this.pendingRemoteCandidates = [];
    this.localCandidateGate = null;
    if (channel) {
      channel.onopen = null;
      channel.onmessage = null;
      channel.onclose = null;
      channel.onerror = null;
      channel.close();
    }
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.close();
    }
    this.rejectPending(new Error("Host control session ended"));
    const streamError = new HostControlError("connection_closed", "Host control session ended");
    for (const [streamId, incoming] of this.incomingStreams) {
      this.incomingStreams.delete(streamId);
      clearTimeout(incoming.timer);
      incoming.controller.error(streamError);
    }
    this.cancelledIncomingStreams.clear();
    for (const [streamId, outgoing] of this.outgoingStreams) {
      this.outgoingStreams.delete(streamId);
      clearTimeout(outgoing.timer);
      outgoing.reject(this.writeAcknowledgementLost(outgoing, streamError));
    }
    this.syncInFlight();
    if (!this.stopped && this.state === "ready") this.setState("open");
  }

  private scheduleReconnect(): void {
    if (this.options.sharedConnection) {
      // A consumer's next channel after a failed or lost one, or one refused
      // once: from half a second, doubling with each in a row to 30 s, and
      // starting again after a hello (a channel refused twice waits on its own
      // timer, from 2 s). Only this wait, or a connection not tried yet,
      // opens it (`syncShared`).
      if (this.stopped || this.reconnectTimer) return;
      const delay = backoffDelay(
        this.consumerFailures,
        { base: this.sharedReconnectDelayMs(), cap: CONSUMER_REFUSED_RETRY_CAP_MS },
        this.options.reconnectRandom,
      );
      this.consumerFailures = Math.min(this.consumerFailures + 1, 30);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.syncShared();
      }, delay);
      return;
    }
    if (
      this.stopped ||
      this.signedRtcRefusal !== null ||
      this.terminalReason !== null ||
      this.reconnectTimer
    )
      return;
    this.clearConnectDeadline();
    const attempt = this.connectionAttempt;
    const delay = this.nextReconnectDelay();
    const timer = setTimeout(() => {
      if (this.reconnectTimer !== timer) return;
      this.reconnectTimer = null;
      if (this.stopped || this.connectionAttempt !== attempt) return;
      const ws = this.ws;
      this.ws = null;
      if (ws) {
        this.abandonPreparing("replaced", undefined, ws);
        this.detachWebSocket(ws);
        ws.close();
      }
      if (!this.hasHealthyRtc()) this.cleanupRtc(false);
      this.openWebSocket();
    }, delay);
    this.reconnectTimer = timer;
  }

  /** The wait before the next attempt; each call counts one more failure. */
  private nextReconnectDelay(): number {
    const delay = backoffDelay(
      this.reconnectAttempt,
      {
        base: Math.max(1, this.options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS),
        cap: 30_000,
      },
      this.options.reconnectRandom,
    );
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 30);
    return delay;
  }

  private failRtc(expectedSessionId?: string): void {
    if (expectedSessionId !== undefined && this.sessionId !== expectedSessionId) return;
    if (this.sessionId === null && this.reconnectTimer) return;
    this.cleanupRtc(true);
    this.scheduleReconnect();
  }

  /**
   * Give up the attempt on socket `attempt` if nothing has said hello within
   * the connect timeout: a peer whose offer never went out says why, and the
   * attempt fails onto the reconnect backoff.
   */
  private armConnectDeadline(attempt: number): void {
    this.clearConnectDeadline();
    this.connectTimer = setTimeout(
      () => {
        if (attempt !== this.connectionAttempt || this.stopped) return;
        this.connectTimer = null;
        if (this.preparing) this.abandonPreparing(ABANDON_REASON_FOR_TIMEOUT[this.preparing.stage]);
        this.failRtc();
      },
      Math.max(1, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS),
    );
  }

  private clearConnectDeadline(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private clearSignalWatchdog(): void {
    if (this.signalWatchdogTimer) clearTimeout(this.signalWatchdogTimer);
    this.signalWatchdogTimer = null;
  }

  private clearRtcDisconnectedTimer(): void {
    if (this.rtcDisconnectedTimer) clearTimeout(this.rtcDisconnectedTimer);
    this.rtcDisconnectedTimer = null;
  }

  private clearRtcResumeTimer(): void {
    if (this.rtcResumeTimer) clearTimeout(this.rtcResumeTimer);
    this.rtcResumeTimer = null;
    this.resumeInFlight = false;
  }

  private clearRtcIceRestartTimer(): void {
    if (this.rtcIceRestartTimer) clearTimeout(this.rtcIceRestartTimer);
    this.rtcIceRestartTimer = null;
    this.iceRestartInFlight = false;
  }

  private clearRtcRecoveryTimers(): void {
    this.clearRtcDisconnectedTimer();
    this.clearRtcResumeTimer();
    this.clearRtcIceRestartTimer();
  }

  private finishRtcConfigRefresh(): void {
    if (this.rtcConfigRefreshTimer) clearTimeout(this.rtcConfigRefreshTimer);
    this.rtcConfigRefreshTimer = null;
    const resolve = this.rtcConfigRefreshResolve;
    this.rtcConfigRefreshResolve = null;
    resolve?.();
  }

  /**
   * Evidence that the connection works: the daemon's hello, a resume the
   * server confirmed, or a peer that has said hello connecting again. A peer
   * merely reaching connected is not. Only this restarts the reconnect
   * backoff. A deliberate restart (Retry, a pin change, a wake) may still try
   * at once, but leaves the schedule where it was.
   */
  private connectionWorks(): void {
    this.reconnectAttempt = 0;
    this.immediateReopenUsed = false;
  }

  private redialNow(): void {
    const ws = this.ws;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (ws) {
      this.ws = null;
      this.abandonPreparing("replaced", undefined, ws);
      this.detachWebSocket(ws);
      try {
        ws.close();
      } catch {
        // A replacement socket is opened below either way.
      }
    }
    this.openWebSocket();
  }

  private wake(): void {
    if (this.stopped || this.terminalReason !== null || this.signedRtcRefusal !== null) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.redialNow();
      return;
    }
    if (this.pc?.connectionState === "connected") return;
    const silenceSuspectMs = this.options.silenceSuspectMs ?? SIGNAL_SILENCE_SUSPECT_MS;
    if (Date.now() - this.lastSignalFrameAt > silenceSuspectMs) {
      // OPEN is the socket's claim, not the network's: a sleep leaves
      // half-open sockets that never fire onclose, and the server pings
      // every 25 s, so a live one is never this quiet. Redial — the fresh
      // socket also carries fresh TURN credentials in on its rtc.config.
      this.redialNow();
      return;
    }
    if (this.pc) {
      void this.restartIce("wake");
    } else if (this.latestIceServers) {
      void this.startRtcWithLatest();
    }
  }

  private installGlobalListeners(): void {
    if (this.globalListenersInstalled || typeof window === "undefined") return;
    this.globalListenersInstalled = true;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("online", this.onWake);
    window.addEventListener("pageshow", this.onWake);
    // The desktop shell's webview sleeps and wakes with the machine without
    // firing any of the three events above; the clock jump always arrives.
    this.stopSuspendWatch = watchSuspendResume(this.onWake);
  }

  private uninstallGlobalListeners(): void {
    if (!this.globalListenersInstalled || typeof window === "undefined") return;
    this.globalListenersInstalled = false;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("online", this.onWake);
    window.removeEventListener("pageshow", this.onWake);
    this.stopSuspendWatch?.();
    this.stopSuspendWatch = null;
  }

  private isCurrentWebSocket(ws: WebSocket, attempt: number): boolean {
    return !this.stopped && this.ws === ws && this.connectionAttempt === attempt;
  }

  private detachWebSocket(ws: WebSocket): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
  }

  private maxPendingRequests(): number {
    const configured = this.options.maxPendingRequests;
    if (configured === undefined || !Number.isFinite(configured)) return MAX_PENDING_REQUESTS;
    return Math.max(0, Math.min(MAX_PENDING_REQUESTS, Math.floor(configured)));
  }

  private streamTimeoutMs(): number {
    const configured = this.options.streamTimeoutMs;
    if (configured === undefined || !Number.isFinite(configured)) return STREAM_TIMEOUT_MS;
    return Math.max(1, Math.min(STREAM_TIMEOUT_MS, Math.floor(configured)));
  }

  private setState(state: HostControlState): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 1) {
    binary += String.fromCharCode(bytes[offset]);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let offset = 0; offset < binary.length; offset += 1) {
    bytes[offset] = binary.charCodeAt(offset);
  }
  return bytes;
}
