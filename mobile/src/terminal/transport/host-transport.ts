import { AppState } from "react-native";
import { openHostSignal } from "@/data/realtime/host-signal";
import { loadMemoizedCarriedEndorsements } from "@/data/trust/carried-endorsements";
import {
  DEVICE_NOT_TRUSTED_CODE,
  DEVICE_NOT_TRUSTED_MESSAGE,
  type DeviceHostTrustResult,
  invalidateDeviceHostTrust,
  probeDeviceHostTrustResult,
} from "@/data/trust/device-trust";
import { subscribeHostPinChanges } from "@/data/trust/host-pins";
import { randomBytes } from "@/lib/crypto/bootstrap";
import { bytesToUuid, encodeHex } from "@/lib/crypto/bytes";
import {
  type NativeToWorkerMessage,
  parseWorkerMessage,
  TERMINAL_BRIDGE_VERSION,
  WORKER_NOT_READY_MESSAGE,
  type WorkerToNativeMessage,
} from "@/terminal/transport/bridge";
import {
  CONVERSATION_CAPABILITY,
  CONVERSATION_INSPECT_OP,
  CONVERSATION_LAUNCH_OP,
  type ConversationInspection,
  parseCodexNoDaemon,
  parseConversationInspection,
} from "@/terminal/transport/conversation-codec";
import { canonicalConversationId } from "@/terminal/transport/conversation-id";
import { verifyDaemonHost } from "@/terminal/transport/daemon-trust";
import {
  AGENT_TRANSCRIPTS_OP,
  assertHostFileSize,
  collectHostStream,
  HOST_CONSUMER_LIMIT_CODE,
  HOST_CONSUMER_LIMIT_MESSAGE,
  HOST_CONSUMER_REFUSALS_BEFORE_FAILURE,
  HOST_CONSUMER_REFUSED_CODE,
  HOST_CONTROL_PROTOCOL,
  HOST_CONTROL_REQUEST_BUDGET,
  HOST_CONTROL_ROTATE_AFTER_REQUESTS,
  HOST_FILE_MAX_BYTES,
  HOST_RANGE_MAX_BYTES,
  HOST_STREAM_CHUNK_BYTES,
  HOST_STREAM_TIMEOUT_MS,
  HostControlTransportError,
  type HostReadDeclarationWire,
  HostStreamRuntime,
  hashHostFileSource,
  parseAgentTranscriptReport,
  parseHostHello,
  parseHostReadDeclaration,
  parseHostWriteStreamId,
} from "@/terminal/transport/host-ctl-codec";
import {
  browserIdentityWire,
  signWorkerRequest,
  verifyAnswerFrame,
} from "@/terminal/transport/signed-signalling";
import { reconnectDelay } from "@/terminal/transport/state-machine";
import type {
  AgentTranscriptQuery,
  AgentTranscriptReport,
  HostCapabilities,
  HostFileSource,
  HostPreviewFile,
  HostRangeFile,
  HostReadableFile,
  HostReadHead,
  HostRequestOptions,
  HostTransport,
  HostTransportOptions,
  HostWriteDeclaration,
  HostWriteOptions,
  HostWriteResult,
  SignalChannelLike,
  StreamingHostTransport,
  TransportError,
  TransportState,
  WorkerDiagnostic,
} from "@/terminal/transport/types";
import {
  CANNOT_OPEN_CODE,
  CANNOT_OPEN_MESSAGE,
  CHANNELS_UNANSWERED_CODE,
  CHANNELS_UNANSWERED_MESSAGE,
  CONNECT_TIMEOUT_MESSAGE,
  CONNECT_TIMEOUT_MS,
  HOST_NO_ROOM_CODE,
  HOST_NO_ROOM_MESSAGE,
  iceServersNeedRefresh,
  LOST_CONNECTION_MESSAGE,
  RTC_STATUS_CODES,
  readTransportPolicy,
  sanitizeIceServers,
} from "@/terminal/transport/types";
import { terminalDark, terminalMetrics } from "@/theme";

const MAX_PENDING_REQUESTS = 32;
const REQUEST_TIMEOUT_MS = 15_000;
const PREVIEW_REQUEST_TIMEOUT_MS = 35_000;
const HOST_HELLO_BRIDGE_ID = "$host.hello";
const HOST_STREAM_BRIDGE_PREFIX = "$host.stream:";
const STREAM_COMMAND_PREFIX = "$host.stream.";
const RECONNECT_BUDGET_MS = 3 * 60_000;
/** Once a lost connection's quick attempts are spent: one attempt this often,
 *  while the app is in the foreground and the server lists the host online. */
const SLOW_RETRY_MS = 5 * 60_000;
/** Replacements in a row, without a working connection, at which the person
 *  is told that SPAWN D cannot open terminals on the host. */
const STALLED_AFTER_REBUILDS = 3;
/** How long a connection waits for its worker's document to load before it
 *  fails. A WebView created by an account switch can take most of a minute
 *  to load on a busy device (#201: 36 to 45 s on hosted simulators). */
const WORKER_DOCUMENT_TIMEOUT_MS = 60_000;
/** A network change makes a waiting quick reconnect attempt early at most
 *  this often per connection. */
const EARLY_ATTEMPT_FLOOR_MS = 30_000;
/** A timer this much past its time was held by a suspended app, not slow. */
const SUSPENDED_TIMER_SLACK_MS = 5_000;
const CONNECTION_LOST: TransportError = {
  code: "connection_lost",
  message: "The host connection was lost. Retry the request when it reconnects.",
  retryable: true,
};
const CANNOT_OPEN: TransportError = {
  code: CANNOT_OPEN_CODE,
  message: CANNOT_OPEN_MESSAGE,
  retryable: true,
};
const NO_ROOM: TransportError = {
  code: HOST_NO_ROOM_CODE,
  message: HOST_NO_ROOM_MESSAGE,
  retryable: true,
};
const INDETERMINATE_OPERATIONS = new Set([
  "fs.mkdir",
  "fs.rename",
  "fs.remove",
  "desktop.reveal",
  "desktop.open",
]);

interface FrameRecord extends Record<string, unknown> {
  type?: unknown;
  enabled?: unknown;
  ice_servers?: unknown;
  ice_transport_policy?: unknown;
  scope_type?: unknown;
  scope_id?: unknown;
  protocol?: unknown;
  protocol_version?: unknown;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  dispatched: boolean;
  indeterminate: boolean;
  /** Set when this request opens a stream; see `StreamOpening`. */
  opening?: StreamOpening;
  removeAbort?: () => void;
}

/**
 * A stream-opening request's claim on its channel, counted in
 * `#openingStreams` only while the request is actually on a channel: from its
 * dispatch until its stream is registered or it fails. One held for a swap
 * has no channel yet, so it must not keep the spent one from being swapped.
 */
interface StreamOpening {
  onChannel: boolean;
}

interface PendingCommand {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface CachedRtcConfig {
  iceServers: Array<Record<string, unknown>>;
  iceTransportPolicy: "all" | "relay";
}

function record(value: unknown): FrameRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as FrameRecord)
    : null;
}

function newUuid(): string {
  const bytes = randomBytes(16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return bytesToUuid(bytes);
}

function exposedDeclaration(declaration: HostReadDeclarationWire) {
  return {
    streamId: declaration.streamId,
    path: declaration.path,
    name: declaration.name,
    length: declaration.length,
    sha256: declaration.sha256,
  };
}

class WebViewHostTransport implements StreamingHostTransport {
  readonly hostId: string;
  readonly #streamTimeout: number;
  readonly #streams: HostStreamRuntime;
  #state: TransportState = "idle";
  #lastError: TransportError | null = null;
  #capabilities: HostCapabilities | null = null;
  #browserKey: string | null = null;
  #signal: SignalChannelLike | null = null;
  #signalUnsubscribe: (() => void) | null = null;
  #signalStateUnsubscribe: (() => void) | null = null;
  #bridgeUnsubscribe: (() => void) | null = null;
  #opening: Promise<void> | null = null;
  #prepared = false;
  #prepareEpoch = 0;
  #pinUnsubscribe: (() => void) | null = null;
  #preparePromise: Promise<void> | null = null;
  #documentTimer: ReturnType<typeof setTimeout> | null = null;
  #workerStarted = false;
  #cachedConfig: CachedRtcConfig | null = null;
  #activeRtcSessionId: string | null = null;
  #activeBindingNonce: string | null = null;
  #activeBindingGeneration: number | null = null;
  #signalHasOpened = false;
  #configWaiters = new Set<() => void>();
  #endorsements: Promise<
    readonly import("@/data/trust/carried-endorsements").CarriedEndorsement[]
  > = Promise.resolve([]);
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #resumeTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectAttempt = 0;
  #connectDeadline: number | null = null;
  #hasEverReady = false;
  /** The quick attempts' budget is spent: one attempt every five minutes
   *  until the connection is ready again or the owner retries it. */
  #slow = false;
  #listedOnline = true;
  /** When a network change last made a waiting quick reconnect attempt early. */
  #earlyAttemptAt: number | null = null;
  /** The person has been told SPAWN D cannot open terminals on this host.
   *  Ready does not end that (a peer whose channels do not open is ready
   *  too); a channel opening does, as the worker reports it. Kept across
   *  Retry and the background: nothing has worked since. */
  #stalled = false;
  /** The newest word on this connection's offers, from the host or the
   *  server, was that there is no room for it (`capacity`). Until ready, or
   *  another word, that is what a reconnect says. */
  #noRoom = false;
  /** True once this host has refused an offer from this device. */
  #refused = false;
  #connectTimer: ReturnType<typeof setTimeout> | null = null;
  #resolveOpen: (() => void) | null = null;
  #rejectOpen: ((error: Error) => void) | null = null;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #commands = new Map<string, PendingCommand>();
  readonly #stateListeners = new Set<(state: TransportState) => void>();
  readonly #errorListeners = new Set<(error: TransportError) => void>();
  readonly #diagnosticListeners = new Set<(diagnostic: WorkerDiagnostic) => void>();
  readonly #workingListeners = new Set<() => void>();
  #consumerId: string | null = null;
  #parentUnsubscribe: (() => void) | null = null;
  // Tool channel accounting against the daemon's per-channel id budget
  // (HOST_CONTROL_REQUEST_BUDGET). `#rotating` is a replacement channel
  // opening: requests made meanwhile wait in `#held` and go out once it is
  // ready, so the swap is invisible to callers and the state stays `ready`.
  #channelRequests = 0;
  #rotating = false;
  #rotationTimer: ReturnType<typeof setTimeout> | null = null;
  #held: Array<{ requestId: string; message: NativeToWorkerMessage }> = [];
  // Stream-opening requests sent on the channel whose stream is not
  // registered yet: their first frames are already on the way, so the channel
  // is not idle. A held one is not counted (see `StreamOpening`).
  #openingStreams = 0;
  #consumerRefused = false;
  #consumerRefusals = 0;

  constructor(
    private readonly options: HostTransportOptions,
    private readonly parent?: HostTransport,
  ) {
    this.hostId = options.hostId;
    this.#streamTimeout =
      options.streamTimeoutMs === undefined || !Number.isFinite(options.streamTimeoutMs)
        ? HOST_STREAM_TIMEOUT_MS
        : Math.max(1, Math.min(HOST_STREAM_TIMEOUT_MS, Math.floor(options.streamTimeoutMs)));
    this.#streams = new HostStreamRuntime({
      send: (type, payload) => this.#sendStreamCommand(type, payload),
      fatal: (error) => this.#fail("host_stream_protocol", error.message),
      settled: () => this.#settled(),
      timeoutMs: this.#streamTimeout,
    });
  }

  get state(): TransportState {
    return this.#state;
  }

  get lastError(): TransportError | null {
    return this.#lastError;
  }

  get capabilities(): HostCapabilities | null {
    return this.#capabilities;
  }

  prepare(): void {
    if (this.parent) return;
    if (this.#prepared) return;
    this.#prepared = true;
    this.#lastError = null;
    const epoch = ++this.#prepareEpoch;
    this.#pinUnsubscribe ??= subscribeHostPinChanges((changed) => {
      // A reconfirmed approval reopens a failed connection, and one whose
      // quick attempts are spent, at once: in the foreground, for a host
      // listed online, as any slow attempt.
      if (!changed && this.#state !== "failed" && !(this.#slow && this.#mayTrySlowly())) return;
      this.close();
      void this.open().catch(() => {});
    });
    this.#setState("signalling");
    this.#loadEndorsements(this.#preflightTrust());
    this.#startSignal();
    this.#awaitWorkerDocument(epoch);
    this.#preparePromise = browserIdentityWire().then(async (browserKey) => {
      await verifyDaemonHost(this.hostId, this.options.hostIdentityPublicKey);
      if (epoch === this.#prepareEpoch) this.#browserKey = browserKey;
    });
    // prepare can start before the WebView loads; open observes the rejection.
    void this.#preparePromise.catch(() => {});
  }

  /**
   * The signalling socket opens before the worker's document has loaded, and
   * can be open a long time before it does (#201). Meanwhile no frame goes to
   * the worker (`#handleSignalFrame`) and `open` waits for the document. One
   * that has not loaded within WORKER_DOCUMENT_TIMEOUT_MS fails the
   * connection with the bridge's own words.
   */
  #awaitWorkerDocument(epoch: number): void {
    const { bridge } = this.options;
    if (!bridge.whenReady) return;
    this.#armDocumentTimer(epoch);
    // A retired document rejects; whoever retired it closed this connection
    // first, which clears the timer.
    bridge.whenReady().then(
      () => {
        if (epoch === this.#prepareEpoch) this.#clearDocumentTimer();
      },
      () => {},
    );
  }

  #armDocumentTimer(epoch: number): void {
    this.#clearDocumentTimer();
    const due = Date.now() + WORKER_DOCUMENT_TIMEOUT_MS;
    this.#documentTimer = setTimeout(() => {
      this.#documentTimer = null;
      if (epoch !== this.#prepareEpoch || this.#workerStarted) return;
      // The runtime holds timers while the app is suspended and runs the
      // overdue ones on return. A document left loading behind the app (the
      // background rule waits for it to load) had no minute: it gets one now.
      if (Date.now() - due > SUSPENDED_TIMER_SLACK_MS) {
        this.#armDocumentTimer(epoch);
        return;
      }
      this.#fail("worker_not_ready", WORKER_NOT_READY_MESSAGE);
    }, WORKER_DOCUMENT_TIMEOUT_MS);
  }

  #clearDocumentTimer(): void {
    if (this.#documentTimer === null) return;
    clearTimeout(this.#documentTimer);
    this.#documentTimer = null;
  }

  networkChanged(): void {
    if (this.parent) return;
    // Waiting for its next slow attempt the worker holds no peer to restart
    // (asked to, it would only report one closed): a new network is a reason
    // to try now instead. A slow attempt still signalling has no peer either,
    // and will offer one on whatever network there is now: it is left alone,
    // where ending it would wait five minutes more.
    if (this.#tryNowIfWaiting() || (this.#slow && this.#state === "signalling")) return;
    // A quick attempt still signalling may be waiting on a socket the old
    // network took with it, which nothing else ends before the attempt's
    // 25-second connect limit. It is ended here, through the reconnect a
    // failed attempt takes (the same backoff and budget), so a fresh
    // signalling socket opens on that backoff (half a second for the first
    // retry, doubling after each). The worker is not asked: the attempt has
    // no peer yet (native leaves signalling when it sends
    // `connect`), and the worker would only report one closed. A connection
    // not yet opened (its worker's document still loading) has no attempt in
    // flight, and is left to the check below, as before.
    if (this.#state === "signalling" && this.#workerStarted) {
      this.#scheduleReconnect();
      return;
    }
    // Waiting for its next quick attempt the worker holds no peer either. The
    // new network is a reason to make that attempt now, where a slow one may
    // be made (in the foreground, for a host listed online), and at most once
    // every EARLY_ATTEMPT_FLOOR_MS: a flapping network must not open a
    // signalling socket at every change. Otherwise the wait stands.
    if (this.#state === "reconnecting") {
      const now = Date.now();
      if (
        this.#reconnectTimer !== null &&
        this.#mayTrySlowly() &&
        (this.#earlyAttemptAt === null || now - this.#earlyAttemptAt >= EARLY_ATTEMPT_FLOOR_MS)
      ) {
        this.#earlyAttemptAt = now;
        this.#clearReconnectTimer();
        this.#reconnect();
      }
      return;
    }
    if (!this.#workerStarted || this.#state === "closed" || this.#state === "failed") return;
    this.#refreshConfigBefore(() => {
      if (!this.#workerStarted || this.#state === "closed" || this.#state === "failed") return;
      this.#send({
        v: TERMINAL_BRIDGE_VERSION,
        type: "network-changed",
        ...(this.#cachedConfig
          ? {
              iceServers: this.#cachedConfig.iceServers,
              iceTransportPolicy: this.#cachedConfig.iceTransportPolicy,
            }
          : {}),
      });
    });
  }

  setListedOnline(online: boolean): void {
    const cameOnline = online && !this.#listedOnline;
    this.#listedOnline = online;
    if (cameOnline) this.#tryNowIfWaiting();
  }

  hasCapability(operation: string): boolean {
    return this.#capabilities?.operations.includes(operation) === true;
  }

  async open(): Promise<void> {
    if (this.#state === "ready") return;
    if (this.#state === "failed") throw new Error("Host transport is in a failed state.");
    if (this.#opening) return this.#opening;
    this.#capabilities = null;
    this.#opening = new Promise<void>((resolve, reject) => {
      this.#resolveOpen = resolve;
      this.#rejectOpen = reject;
    });
    if (this.parent) {
      const opening = this.#opening;
      this.#prepared = true;
      this.#bridgeUnsubscribe?.();
      this.#parentUnsubscribe?.();
      this.#bridgeUnsubscribe = this.options.bridge.onMessage((message) => {
        if (message.type !== "host-consumer-event" || message.consumerId !== this.#consumerId)
          return;
        try {
          const event = parseWorkerMessage(
            JSON.stringify({
              ...(record(message.message) ?? {}),
              v: TERMINAL_BRIDGE_VERSION,
            }),
          );
          if (["state", "host-response", "error"].includes(event.type)) {
            void this.#handleWorkerMessage(event)
              .then(() => {
                if (
                  message.consumerId === this.#consumerId &&
                  typeof message.sequence === "number"
                ) {
                  this.options.bridge.send({
                    v: TERMINAL_BRIDGE_VERSION,
                    type: "host-consumer-received",
                    consumerId: message.consumerId,
                    sequence: message.sequence,
                  });
                }
              })
              .catch(() => {
                if (message.consumerId === this.#consumerId)
                  this.#fail("host_consumer_protocol", "Host tool event could not be delivered.");
              });
          }
        } catch {
          this.#fail("host_consumer_protocol", "Host tool channel sent an invalid event.");
        }
      });
      this.#parentUnsubscribe = this.parent.on("state", () => this.#syncConsumer());
      this.#syncConsumer();
      return opening;
    }
    this.prepare();
    const opening = this.#opening;
    try {
      await this.#preparePromise;
      if (this.#opening !== opening || ["closed", "failed"].includes(this.#state)) {
        return opening;
      }
      // Approval or pin-change retries can arrive before the owner's onLoad.
      // postMessage during navigation is lost; the later open would otherwise
      // reuse that stalled attempt until its connection watchdog expires.
      if (this.options.bridge.whenReady) {
        await Promise.race([this.options.bridge.whenReady(), opening]);
      }
      if (this.#opening !== opening || ["closed", "failed"].includes(this.#state)) {
        return opening;
      }
      this.#bridgeUnsubscribe?.();
      this.#bridgeUnsubscribe = this.options.bridge.onMessage((message) => {
        void this.#handleWorkerMessage(message);
      });
      this.#send({
        v: TERMINAL_BRIDGE_VERSION,
        type: "init",
        mode: "host",
        scopeId: this.hostId,
        browserIdentityPublicKey: this.#browserKey ?? "",
        hostIdentityPublicKey: this.options.hostIdentityPublicKey,
        cols: 80,
        rows: 24,
        theme: terminalDark,
        fontSize: terminalMetrics.fontSize,
        skipLoopbackProbe: true,
      });
      this.#workerStarted = true;
      this.#armConnectWatchdog();
      // The cached settings start the peer only on a signalling socket that is
      // open now. On one still opening (every return from the background
      // opens a new one) the worker's offer would be sent into a socket that
      // cannot carry it and lost, with nothing to try again before the connect
      // limit; the server's `rtc.config` on that socket starts the peer instead.
      if (this.#cachedConfig && this.#state === "signalling" && this.#signal?.state === "open")
        this.#startPeer(this.#cachedConfig);
    } catch (error) {
      if (this.#opening !== opening) return opening;
      this.#fail(
        error instanceof HostControlTransportError ? error.code : "host_open",
        error instanceof Error ? error.message : "Host transport failed to open.",
      );
    }
    return this.#opening;
  }

  close(): void {
    if (this.#state === "closed") return;
    this.#pinUnsubscribe?.();
    this.#pinUnsubscribe = null;
    this.#prepared = false;
    this.#retireWorker();
    this.#setState("closed");
    const error = new HostControlTransportError("connection_closed", "Host transport closed.");
    this.#rejectOpen?.(error);
    this.#settleOpening();
    this.#rejectActive(error);
  }

  /** Retire the native generation before publishing either close or failure. */
  #retireWorker(): void {
    this.#parentUnsubscribe?.();
    this.#parentUnsubscribe = null;
    this.#clearConnectWatchdog();
    this.#clearDocumentTimer();
    this.#clearReconnectTimer();
    this.#connectDeadline = null;
    // Reopening (Retry, or coming back to the foreground) starts a fresh
    // three minutes of quick attempts.
    this.#slow = false;
    this.#noRoom = false;
    clearTimeout(this.#resumeTimer ?? undefined);
    this.#resumeTimer = null;
    this.#workerStarted = false;
    this.#prepareEpoch++;
    this.#bridgeUnsubscribe?.();
    this.#bridgeUnsubscribe = null;
    for (const finish of this.#configWaiters) finish();
    this.#configWaiters.clear();
    try {
      this.#send({ v: TERMINAL_BRIDGE_VERSION, type: "close" });
    } catch {
      // A terminated WebContent process has nothing left to close.
    }
    this.#retireSignal();
    this.#browserKey = null;
    this.#preparePromise = null;
    this.#capabilities = null;
  }

  request<T>(operation: string, payload?: unknown, options: HostRequestOptions = {}): Promise<T> {
    return this.#request<T>(operation, payload, options);
  }

  #request<T>(
    operation: string,
    payload: unknown,
    options: HostRequestOptions = {},
    opening?: StreamOpening,
  ): Promise<T> {
    if (this.#state !== "ready") {
      return Promise.reject(
        new HostControlTransportError("not_ready", "Host transport is not ready."),
      );
    }
    if (this.#pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(
        new HostControlTransportError("too_many_requests", "Too many host-control requests."),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new HostControlTransportError("cancelled", "Host-control request was cancelled."),
      );
    }
    const requestId = newUuid();
    const message: NativeToWorkerMessage = {
      v: TERMINAL_BRIDGE_VERSION,
      type: "host-request",
      requestId,
      operation,
      ...(payload === undefined ? {} : { payload }),
    };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          const pending = this.#finishPending(requestId);
          if (!pending) return;
          // A held request never reached the daemon: there is nothing to cancel.
          if (pending.dispatched) this.cancel(requestId);
          pending.reject(
            this.#requestFailure(
              pending,
              new HostControlTransportError("request_timeout", "Host-control request timed out."),
            ),
          );
        },
        Math.max(1, options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      );
      const pending: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        dispatched: false,
        indeterminate: INDETERMINATE_OPERATIONS.has(operation),
        ...(opening ? { opening } : {}),
      };
      if (options.signal) {
        const onAbort = () => {
          const current = this.#finishPending(requestId);
          if (!current) return;
          if (current.dispatched) this.cancel(requestId);
          current.reject(
            this.#requestFailure(
              current,
              new HostControlTransportError("cancelled", "Host-control request was cancelled."),
            ),
          );
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.removeAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }
      this.#pending.set(requestId, pending);
      if (this.#mustHoldRequests()) {
        this.#held.push({ requestId, message });
        this.#rotateWhenIdle();
        return;
      }
      this.#dispatch(requestId, message, pending);
    });
  }

  #dispatch(requestId: string, message: NativeToWorkerMessage, pending: PendingRequest): void {
    try {
      this.#send(message);
      pending.dispatched = true;
      this.#channelRequests += 1;
      if (pending.opening) {
        pending.opening.onChannel = true;
        this.#openingStreams += 1;
      }
    } catch (error) {
      this.#finishPending(requestId);
      pending.reject(error instanceof Error ? error : new Error("Host-control send failed."));
    }
  }

  #mustHoldRequests(): boolean {
    return (
      this.#rotating ||
      (this.parent !== undefined && this.#channelRequests >= HOST_CONTROL_REQUEST_BUDGET)
    );
  }

  /** Every place work on the channel settles calls this; cheap when not due. */
  #settled(): void {
    if (this.#rotating || this.#channelRequests < HOST_CONTROL_ROTATE_AFTER_REQUESTS) return;
    // Deferred: whatever settled may still send its last frame (a stream
    // cancel) on the channel it belongs to.
    queueMicrotask(() => this.#rotateWhenIdle());
  }

  #channelIdle(): boolean {
    if (this.#openingStreams > 0 || this.#streams.active > 0 || this.#commands.size > 0)
      return false;
    for (const pending of this.#pending.values()) if (pending.dispatched) return false;
    return true;
  }

  /**
   * Close a spent tool channel and open its replacement, once nothing is in
   * flight on it: a stream or request in progress belongs to the channel it
   * started on, and closing that channel would end it.
   */
  #rotateWhenIdle(): void {
    if (
      !this.parent ||
      this.#rotating ||
      this.#state !== "ready" ||
      !this.#consumerId ||
      this.#channelRequests < HOST_CONTROL_ROTATE_AFTER_REQUESTS ||
      this.parent.state !== "ready" ||
      !this.#channelIdle()
    )
      return;
    this.#rotating = true;
    this.#detachConsumer();
    if (!this.#openConsumer()) return;
    // A replacement that is never ready must not hold requests for ever.
    this.#rotationTimer = setTimeout(() => {
      this.#rotationTimer = null;
      if (this.#rotating) this.#scheduleReconnect();
    }, this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
  }

  #finishRotation(): void {
    this.#rotating = false;
    this.#clearRotationTimer();
    for (const { requestId, message } of this.#held.splice(0)) {
      const pending = this.#pending.get(requestId);
      if (pending && !pending.dispatched) this.#dispatch(requestId, message, pending);
    }
  }

  #clearRotationTimer(): void {
    if (this.#rotationTimer === null) return;
    clearTimeout(this.#rotationTimer);
    this.#rotationTimer = null;
  }

  /**
   * The worker lost this tool's channel. One the daemon opened and closed
   * before its hello, while the host connection is fine, was refused for the
   * tool limit; twice in a row, the tool fails with that reason rather than
   * retrying until its reconnect budget runs out and blaming the connection.
   * Any other loss breaks the row.
   */
  #consumerChannelLost(): void {
    if (this.#state === "closed" || this.#state === "failed") return;
    const refused = this.#consumerRefused && this.parent?.state === "ready";
    this.#consumerRefused = false;
    this.#rotating = false;
    this.#clearRotationTimer();
    if (!refused) this.#consumerRefusals = 0;
    else {
      this.#consumerRefusals += 1;
      if (this.#consumerRefusals >= HOST_CONSUMER_REFUSALS_BEFORE_FAILURE) {
        this.#fail(HOST_CONSUMER_LIMIT_CODE, HOST_CONSUMER_LIMIT_MESSAGE);
        return;
      }
    }
    this.#scheduleReconnect();
  }

  cancel(requestId: string): void {
    try {
      this.#send({ v: TERMINAL_BRIDGE_VERSION, type: "host-cancel", requestId });
    } catch {
      // Cancellation remains best-effort if WebContent retired at the same instant.
    }
  }

  /**
   * Where the agent in a window left its own record of the conversation.
   * Locate only: the daemon names files, and each is read with `readFile`
   * under the same home root and no-follow rule as any other host file.
   */
  async agentTranscripts(
    query: AgentTranscriptQuery,
    options?: HostRequestOptions,
  ): Promise<AgentTranscriptReport> {
    this.#requireCapability(AGENT_TRANSCRIPTS_OP);
    // A recorded id that is not a UUID is not asked about: the folder is.
    const conversationId = canonicalConversationId(query.conversationId);
    const response = await this.request<unknown>(
      AGENT_TRANSCRIPTS_OP,
      {
        agent_kind: query.agentKind,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(query.cwd ? { cwd: query.cwd } : {}),
      },
      options,
    );
    return parseAgentTranscriptReport(response);
  }

  /**
   * Which conversation a window is actually in, read by its daemon from the
   * window's own processes and the agent's live-session registry — the id
   * `/clear`, `/branch`, `/resume` or agent view moved it to, and whether a
   * process outside the window holds it. Gated on `conv.v1`.
   */
  async inspectConversation(
    sessionId: string,
    options?: HostRequestOptions,
  ): Promise<ConversationInspection> {
    this.#requireCapability(CONVERSATION_CAPABILITY);
    const response = await this.request<unknown>(
      CONVERSATION_INSPECT_OP,
      { session_id: sessionId },
      options,
    );
    return parseConversationInspection(response);
  }

  /**
   * Whether the Codex this window is about to run accepts `--no-daemon`: the
   * daemon runs `codex --no-daemon --version` with the environment and in the
   * folder the window's shell was started with. Null when it cannot tell.
   * Gated on `conv.v1`; an older daemon answers `unsupported_operation`.
   */
  async codexNoDaemon(sessionId: string, options?: HostRequestOptions): Promise<boolean | null> {
    this.#requireCapability(CONVERSATION_CAPABILITY);
    const response = await this.request<unknown>(
      CONVERSATION_LAUNCH_OP,
      { session_id: sessionId },
      options,
    );
    return parseCodexNoDaemon(response);
  }

  async readFile(path: string, options?: HostRequestOptions): Promise<HostReadableFile> {
    const opening: StreamOpening = { onChannel: false };
    try {
      const declaration = await this.#beginIncoming("fs.read", { path }, opening, options);
      return {
        ...exposedDeclaration(declaration),
        stream: this.#streams.beginIncoming(declaration, options),
      };
    } finally {
      this.#releaseOpening(opening);
    }
  }

  /**
   * A stream-opening request keeps its channel from being swapped from its
   * dispatch until its stream is registered, in the same continuation as the
   * response: the stream's first frames are already on their way. Released
   * once registered (the stream then holds the channel) or failed.
   */
  #releaseOpening(opening: StreamOpening): void {
    if (opening.onChannel) {
      opening.onChannel = false;
      this.#openingStreams -= 1;
    }
    this.#settled();
  }

  async readRange(
    path: string,
    offset: number,
    length: number,
    options?: HostRequestOptions,
  ): Promise<HostRangeFile> {
    this.#requireCapability("fs.read.range");
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new HostControlTransportError("invalid_request", "Range offset is invalid.");
    }
    const rangeLimit = Math.min(
      this.#capabilities?.limits.rangeBytes ?? HOST_RANGE_MAX_BYTES,
      HOST_RANGE_MAX_BYTES,
    );
    if (!Number.isSafeInteger(length) || length <= 0 || length > rangeLimit) {
      throw new HostControlTransportError("invalid_request", "Range length is invalid.");
    }
    const opening: StreamOpening = { onChannel: false };
    let declaration: HostReadDeclarationWire;
    let stream: ReadableStream<Uint8Array>;
    try {
      declaration = await this.#beginIncoming(
        "fs.read.range",
        { path, offset, length },
        opening,
        options,
        rangeLimit,
      );
      stream = this.#streams.beginIncoming(declaration, options);
    } finally {
      this.#releaseOpening(opening);
    }
    const raw = declaration.raw;
    if (declaration.length > length || !Number.isSafeInteger(raw["file_size"])) {
      await stream.cancel("Invalid range declaration.");
      throw new HostControlTransportError("invalid_response", "Host returned an invalid range.");
    }
    return {
      ...exposedDeclaration(declaration),
      offset: typeof raw["offset"] === "number" ? raw["offset"] : offset,
      fileSize: raw["file_size"] as number,
      version: typeof raw["version"] === "string" ? raw["version"] : null,
      contentType: typeof raw["content_type"] === "string" ? raw["content_type"] : null,
      openAllowed: raw["open_allowed"] === true,
      eof: raw["eof"] === true,
      stream,
    };
  }

  async readHead(
    path: string,
    limit: number,
    options: HostRequestOptions & { size?: number | null } = {},
  ): Promise<HostReadHead> {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > HOST_RANGE_MAX_BYTES) {
      throw new HostControlTransportError("invalid_request", "Read-head limit is invalid.");
    }
    const { size, ...requestOptions } = options;
    if (typeof size === "number" && size <= limit) {
      const read = await this.readFile(path, requestOptions);
      return {
        bytes: await collectHostStream(read.stream),
        total: read.length,
        truncated: false,
      };
    }
    const read = await this.readRange(path, 0, limit, requestOptions);
    return {
      bytes: await collectHostStream(read.stream),
      total: read.fileSize,
      truncated: !read.eof,
    };
  }

  async previewImage(
    path: string,
    maxPixels: 128 | 256 | 512 | 1024,
    options: HostRequestOptions = {},
  ): Promise<HostPreviewFile> {
    this.#requireCapability("fs.preview");
    if (!this.#capabilities?.limits.previewPixels.includes(maxPixels)) {
      throw new HostControlTransportError("invalid_request", "Unsupported preview size.");
    }
    const requestOptions = {
      ...options,
      timeoutMs: options.timeoutMs ?? PREVIEW_REQUEST_TIMEOUT_MS,
    };
    const opening: StreamOpening = { onChannel: false };
    try {
      const declaration = await this.#beginIncoming(
        "fs.preview",
        { path, max_pixels: maxPixels },
        opening,
        requestOptions,
        this.#capabilities.limits.previewBytes,
      );
      const raw = declaration.raw;
      return {
        ...exposedDeclaration(declaration),
        mime: typeof raw["content_type"] === "string" ? raw["content_type"] : "image/png",
        width: Number.isSafeInteger(raw["width"]) ? (raw["width"] as number) : 0,
        height: Number.isSafeInteger(raw["height"]) ? (raw["height"] as number) : 0,
        version: typeof raw["version"] === "string" ? raw["version"] : null,
        stream: this.#streams.beginIncoming(declaration, requestOptions),
      };
    } finally {
      this.#releaseOpening(opening);
    }
  }

  async writeStream(
    stream: ReadableStream<Uint8Array>,
    declaration: HostWriteDeclaration,
    options: HostWriteOptions = {},
  ): Promise<HostWriteResult> {
    this.#requireCapability("fs.write.begin");
    assertHostFileSize(declaration.length, this.#capabilities?.limits.fileBytes);
    if (!/^[0-9a-f]{64}$/.test(declaration.sha256)) {
      throw new HostControlTransportError("invalid_digest", "Host write digest is invalid.");
    }
    options.onProgress?.({ phase: "declaring", transferred: 0, total: declaration.length });
    const opening: StreamOpening = { onChannel: false };
    let writing: Promise<HostWriteResult>;
    try {
      const begin = await this.#request<unknown>(
        "fs.write.begin",
        declaration,
        {
          timeoutMs: this.#streamTimeout,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        opening,
      );
      // `write` registers its stream before its first await, so the stream
      // already holds the channel when this claim is released.
      writing = this.#streams.write(parseHostWriteStreamId(begin), stream, declaration, options);
    } finally {
      this.#releaseOpening(opening);
    }
    return writing;
  }

  async writeFile(
    source: HostFileSource,
    destination: Omit<HostWriteDeclaration, "length" | "sha256">,
    options: HostWriteOptions = {},
  ): Promise<HostWriteResult> {
    this.#requireCapability("fs.write.begin");
    assertHostFileSize(source.size, this.#capabilities?.limits.fileBytes ?? HOST_FILE_MAX_BYTES);
    options.onProgress?.({ phase: "hashing", transferred: 0, total: source.size });
    const digest = await hashHostFileSource(source, options.signal, (read) =>
      options.onProgress?.({ phase: "hashing", transferred: read, total: source.size }),
    );
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (options.signal?.aborted) {
          controller.error(
            new HostControlTransportError("cancelled", "Host file transfer was cancelled."),
          );
          return;
        }
        if (offset >= source.size) {
          controller.close();
          return;
        }
        const expected = Math.min(HOST_STREAM_CHUNK_BYTES, source.size - offset);
        const chunk = await source.read(offset, expected);
        if (chunk.byteLength !== expected) {
          controller.error(
            new HostControlTransportError(
              "local_file_changed",
              "The selected file changed while it was being read.",
            ),
          );
          return;
        }
        offset += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    return this.writeStream(
      stream,
      { ...destination, length: source.size, sha256: digest },
      options,
    );
  }

  async transferFileTo(
    destination: HostTransport,
    path: string,
    destinationDirectory: string,
    options: HostWriteOptions & { overwrite?: boolean } = {},
  ): Promise<HostWriteResult> {
    if (!destination.writeStream) {
      throw new HostControlTransportError(
        "streaming_unsupported",
        "Destination host transport cannot receive file streams.",
      );
    }
    const read = await this.readFile(path, options);
    try {
      return await destination.writeStream(
        read.stream,
        {
          dir: destinationDirectory,
          name: read.name,
          length: read.length,
          sha256: read.sha256,
          overwrite: options.overwrite ?? false,
        },
        options,
      );
    } catch (error) {
      await read.stream.cancel(error).catch(() => undefined);
      throw error;
    }
  }

  on(ev: "state", fn: (state: TransportState) => void): () => void;
  on(ev: "error", fn: (error: TransportError) => void): () => void;
  on(ev: "diagnostic", fn: (diagnostic: WorkerDiagnostic) => void): () => void;
  on(ev: "working", fn: () => void): () => void;
  on(
    ev: "state" | "error" | "diagnostic" | "working",
    fn:
      | ((state: TransportState) => void)
      | ((error: TransportError) => void)
      | ((diagnostic: WorkerDiagnostic) => void)
      | (() => void),
  ): () => void {
    if (ev === "working") {
      const listener = fn as () => void;
      this.#workingListeners.add(listener);
      return () => this.#workingListeners.delete(listener);
    }
    if (ev === "state") {
      const listener = fn as (state: TransportState) => void;
      this.#stateListeners.add(listener);
      return () => this.#stateListeners.delete(listener);
    }
    if (ev === "error") {
      const listener = fn as (error: TransportError) => void;
      this.#errorListeners.add(listener);
      return () => this.#errorListeners.delete(listener);
    }
    const listener = fn as (diagnostic: WorkerDiagnostic) => void;
    this.#diagnosticListeners.add(listener);
    return () => this.#diagnosticListeners.delete(listener);
  }

  async #beginIncoming(
    operation: "fs.read" | "fs.read.range" | "fs.preview",
    payload: Record<string, unknown>,
    opening: StreamOpening,
    options: HostRequestOptions = {},
    declarationLimit?: number,
  ): Promise<HostReadDeclarationWire> {
    this.#requireCapability(operation);
    const response = await this.#request<unknown>(
      operation,
      payload,
      { ...options, timeoutMs: options.timeoutMs ?? this.#streamTimeout },
      opening,
    );
    return parseHostReadDeclaration(
      response,
      declarationLimit ?? this.#capabilities?.limits.fileBytes,
    );
  }

  #requireCapability(operation: string): void {
    if (!this.#capabilities) {
      throw new HostControlTransportError(
        "capabilities_unavailable",
        "The host has not advertised its capabilities.",
      );
    }
    if (!this.hasCapability(operation)) {
      throw new HostControlTransportError(
        "unsupported_operation",
        `The connected host does not support ${operation}.`,
      );
    }
  }

  #sendStreamCommand(
    type: "ack" | "cancel" | "chunk" | "end",
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (this.#state !== "ready") {
      return Promise.reject(
        new HostControlTransportError("connection_closed", "Host-control channel is not ready."),
      );
    }
    const requestId = newUuid();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#commands.delete(requestId);
        reject(new HostControlTransportError("stream_timeout", "Host stream stalled."));
      }, this.#streamTimeout);
      this.#commands.set(requestId, { resolve, reject, timer });
      try {
        this.#send({
          v: TERMINAL_BRIDGE_VERSION,
          type: "host-request",
          requestId,
          operation: `${STREAM_COMMAND_PREFIX}${type}`,
          payload,
        });
      } catch (error) {
        clearTimeout(timer);
        this.#commands.delete(requestId);
        reject(error instanceof Error ? error : new Error("Host stream send failed."));
      }
    });
  }

  #startSignal(): void {
    this.#retireSignal();
    const openSignal = this.options.openSignal ?? openHostSignal;
    this.#signal = openSignal(this.hostId);
    this.#signalUnsubscribe = this.#signal.onFrame((frame) => this.#handleSignalFrame(frame));
    this.#signalStateUnsubscribe =
      this.#signal.onState?.((state) => this.#handleSignalState(state)) ?? null;
    if (this.#signal.state === "open") this.#signalHasOpened = true;
  }

  #send(message: NativeToWorkerMessage): void {
    if (!this.parent) {
      this.options.bridge.send(message);
      return;
    }
    if (message.type === "close") {
      this.#detachConsumer();
      return;
    }
    if (!this.#consumerId || !["host-request", "host-cancel"].includes(message.type))
      throw new HostControlTransportError("not_ready", "Host tool channel is not ready.");
    if (message.type === "host-request" || message.type === "host-cancel")
      this.options.bridge.send({
        v: TERMINAL_BRIDGE_VERSION,
        type: "host-consumer-command",
        consumerId: this.#consumerId,
        command: message,
      });
  }

  #detachConsumer(): void {
    const consumerId = this.#consumerId;
    this.#consumerId = null;
    if (consumerId) {
      try {
        this.options.bridge.send({
          v: TERMINAL_BRIDGE_VERSION,
          type: "host-consumer-close",
          consumerId,
        });
      } catch {
        /* A retired WebView has no remaining channels. */
      }
    }
  }

  #syncConsumer(): void {
    if (!this.parent || !this.#prepared) return;
    if (this.parent.state !== "ready") {
      this.#clearReconnectTimer();
      this.#detachConsumer();
      this.#clearConnectWatchdog();
      this.#connectDeadline = null;
      this.#capabilities = null;
      // A new peer is a new budget of tool channels at the daemon.
      this.#consumerRefusals = 0;
      const parentError = this.parent.state === "failed" ? this.parent.lastError : null;
      const error = new HostControlTransportError(
        parentError?.code ?? "connection_lost",
        parentError?.message ?? "Host connection is paused.",
      );
      this.#rejectActive(error);
      this.#setState(this.parent.state === "failed" ? "failed" : "connecting");
      if (this.parent.state === "failed") {
        if (parentError) this.#emitError(parentError);
        this.#rejectOpen?.(error);
        this.#settleOpening();
      }
      return;
    }
    if (this.#consumerId) return;
    this.#clearReconnectTimer();
    this.#capabilities = null;
    this.#setState("connecting");
    this.#armConnectWatchdog();
    this.#openConsumer();
  }

  /** Ask the worker for a fresh tool channel. False when it could not. */
  #openConsumer(): boolean {
    this.#consumerId = newUuid();
    this.#consumerRefused = false;
    this.#channelRequests = 0;
    try {
      this.options.bridge.send({
        v: TERMINAL_BRIDGE_VERSION,
        type: "host-consumer-open",
        consumerId: this.#consumerId,
      });
      return true;
    } catch (error) {
      this.#fail(
        "host_consumer_open",
        error instanceof Error ? error.message : "Host tool channel could not open.",
      );
      return false;
    }
  }

  #retireSignal(): void {
    this.#signalUnsubscribe?.();
    this.#signalUnsubscribe = null;
    this.#signalStateUnsubscribe?.();
    this.#signalStateUnsubscribe = null;
    this.#signal?.close();
    this.#signal = null;
  }

  #handleSignalFrame(value: unknown): void {
    const frame = record(value);
    if (!frame) return;
    if (frame.type === "rtc.config") {
      if (frame.protocol_version !== 2) {
        this.#fail(
          "server_update_required",
          "Update the SPAWN D server to share daemon connections.",
        );
        return;
      }
      // /ws/host binds every frame to the host tuple instead of advertising
      // `binding_nonce_required`; that flag only exists on the session channel.
      if (
        frame.enabled !== true ||
        !Array.isArray(frame.ice_servers) ||
        frame.scope_type !== "host" ||
        frame.scope_id !== this.hostId ||
        frame.protocol !== HOST_CONTROL_PROTOCOL ||
        frame.protocol_version !== 2
      ) {
        this.#fail("rtc_config", "Host RTC configuration is disabled or weakly bound.");
        return;
      }
      const iceServers = sanitizeIceServers(frame.ice_servers);
      if (frame.ice_servers.length > 0 && iceServers.length === 0) {
        this.#fail("rtc_config", "Host RTC configuration did not contain a safe ICE server.");
        return;
      }
      this.#cachedConfig = {
        iceServers,
        iceTransportPolicy: readTransportPolicy(frame.ice_transport_policy),
      };
      for (const waiter of this.#configWaiters) waiter();
      this.#configWaiters.clear();
      if (this.#workerStarted && this.#state === "signalling") this.#startPeer(this.#cachedConfig);
      return;
    }
    if (frame.type === "rtc.status") {
      const matchesActiveBinding = frame["session_id"] === this.#activeRtcSessionId;
      const code = frame["code"];
      if (matchesActiveBinding && code === RTC_STATUS_CODES.daemonUpdateRequired) {
        this.#fail(
          "daemon_update_required",
          "Update SPAWN D on this host to share its connection.",
        );
        return;
      }
      if (matchesActiveBinding && Number.isSafeInteger(frame["binding_generation"])) {
        this.#activeBindingGeneration = frame["binding_generation"] as number;
      }
      const ended = frame["status"] === "failed" || frame["status"] === "unavailable";
      // No room, at the host or the server: neither a refusal nor a reason to
      // replace anything. The worker ends the attempt as for `unavailable`,
      // and the reconnect waits its usual backoff, saying why.
      const noRoom = ended && code === RTC_STATUS_CODES.capacity;
      // No daemon for the host: `unavailable`, whatever the status says.
      const status =
        frame["status"] === "failed" && code === RTC_STATUS_CODES.hostOffline
          ? "unavailable"
          : frame["status"];
      if (matchesActiveBinding && ended) this.#noRoom = noRoom;
      if (
        matchesActiveBinding &&
        status === "unavailable" &&
        !noRoom &&
        this.#resumeTimer !== null &&
        this.#cachedConfig &&
        this.#workerStarted
      ) {
        // Only a refused resume earns an immediate fresh binding. An unavailable
        // offer reaches worker teardown below, then the bounded reconnect delay.
        clearTimeout(this.#resumeTimer ?? undefined);
        this.#resumeTimer = null;
        this.#startPeer(this.#cachedConfig, true);
        return;
      }
      if (
        matchesActiveBinding &&
        (noRoom ||
          ["resumed", "rebound", "connected", "negotiating"].includes(String(frame["status"])))
      ) {
        clearTimeout(this.#resumeTimer ?? undefined);
        this.#resumeTimer = null;
      }
      if (matchesActiveBinding && status === "failed" && !noRoom) this.#handleRtcRefusal();
    }
    let verified: unknown;
    try {
      verified = verifyAnswerFrame(
        value,
        this.options.hostIdentityPublicKey,
        this.#browserKey ?? "",
        {
          scopeType: "host",
          scopeId: this.hostId,
          protocol: "spawn.host.ctl",
          protocolVersion: 2,
        },
      );
    } catch (error) {
      this.#fail(
        "signal_verification",
        error instanceof Error ? error.message : "Host RTC answer verification failed.",
      );
      return;
    }
    // A worker that has not started has no peer for a frame to belong to:
    // its document may still be loading, and the server's 25-second
    // keepalive sent to it failed the connection for good (#201). Once the
    // document is ready, `open` gives it `init`, then `connect` with the
    // cached configuration: nothing it needs is lost.
    if (!this.#workerStarted) return;
    try {
      this.#send({ v: TERMINAL_BRIDGE_VERSION, type: "signal-frame", frame: verified });
    } catch (error) {
      // The bridge refused the frame: its document is gone or not loaded.
      this.#fail(
        "worker_bridge",
        error instanceof Error ? error.message : "Terminal worker bridge failed.",
      );
    }
  }

  #startPeer(config: CachedRtcConfig, forceRebuild = false, closePrevious = false): void {
    if (this.#remainingConnectTime() === 0) {
      if (this.#keepsTrying()) {
        this.#scheduleReconnect();
        return;
      }
      this.#fail(
        "connect_timeout",
        this.#hasEverReady ? LOST_CONNECTION_MESSAGE : CONNECT_TIMEOUT_MESSAGE,
      );
      return;
    }
    this.#setState("connecting");
    this.#armConnectWatchdog();
    this.#activeRtcSessionId = newUuid();
    this.#activeBindingNonce = encodeHex(randomBytes(16));
    this.#activeBindingGeneration = null;
    this.#send({
      v: TERMINAL_BRIDGE_VERSION,
      type: "connect",
      rtcSessionId: this.#activeRtcSessionId,
      bindingNonce: this.#activeBindingNonce,
      iceServers: config.iceServers,
      iceTransportPolicy: config.iceTransportPolicy,
      forceRelay: this.options.forceRelay ?? false,
      ...(forceRebuild ? { forceRebuild: true } : {}),
      ...(closePrevious ? { closePrevious: true } : {}),
    });
  }

  /**
   * The host worker found a peer on which no new channel opens: one whose
   * channels go unanswered while its root channel answers, or one on which
   * the WebView cannot create a channel while it is ready (#184)
   * (`worker/worker-channel-watch.js`, which owns the trigger and its
   * backoff). Replace it on the same signalling socket: the worker closes the
   * old binding, then offers a fresh peer. Views and tools leave `ready` with
   * it and attach again once the new one is, as after any reconnect, and say
   * why meanwhile.
   */
  #rebuildPeer(message: Extract<WorkerToNativeMessage, { type: "rebuild" }>): void {
    // Sent before the worker had this native's newest `connect`: about a peer
    // native has since replaced, and the one it has now may be perfectly
    // healthy. The worker names the session of the newest `connect` it has,
    // not its peer's own: one that kept a connected peer through a `connect`
    // that did not force a rebuild still holds an older session.
    if (message.rtcSessionId !== this.#activeRtcSessionId) return;
    if (this.parent || this.#state !== "ready" || !this.#cachedConfig || !this.#workerStarted)
      return;
    // The daemon side of #120 stays visible from here: the host and what each
    // step found, nothing a terminal carries.
    const why =
      message.reason === "channel_not_created"
        ? "a channel could not be created on it while it was ready"
        : `one waited ${seconds(message.waitedMs)}, two probes ${seconds(message.probeMs)}, ` +
          (message.rootAnswered === true
            ? `while the root channel answered a ping in ${Math.round(message.rootMs)} ms`
            : `and the root channel did not answer two pings in ${seconds(message.rootMs)}`);
    console.warn(
      `SPAWN D: host ${this.hostId}: no new channel opens on its connection (${why}); ` +
        `making a new connection (${message.rebuilds} in a row).`,
    );
    // From the third replacement in a row, replacing is not working, and the
    // person is told so until a channel opens.
    if (message.rebuilds >= STALLED_AFTER_REBUILDS) {
      this.#stalled = true;
      this.#emitError(CANNOT_OPEN);
    } else {
      this.#emitError({
        code: CHANNELS_UNANSWERED_CODE,
        message: CHANNELS_UNANSWERED_MESSAGE,
        retryable: true,
      });
    }
    this.#startPeer(this.#cachedConfig, true, true);
  }

  /** The worker heard the daemon speak first on a channel of its peer. */
  #connectionWorks(message: Extract<WorkerToNativeMessage, { type: "connection-works" }>): void {
    if (this.parent || message.rtcSessionId !== this.#activeRtcSessionId || !this.#stalled) return;
    this.#stalled = false;
    for (const listener of this.#workingListeners) listener();
  }

  #handleSignalState(state: string): void {
    if (state === "open") {
      if (
        this.#signalHasOpened &&
        this.#state === "ready" &&
        this.#activeRtcSessionId &&
        this.#activeBindingNonce &&
        this.#activeBindingGeneration
      ) {
        this.#signal?.send({
          type: "rtc.resume",
          session_id: this.#activeRtcSessionId,
          binding_nonce: this.#activeBindingNonce,
          binding_generation: this.#activeBindingGeneration,
          scope_type: "host",
          scope_id: this.hostId,
          protocol: HOST_CONTROL_PROTOCOL,
          protocol_version: 2,
        });
        clearTimeout(this.#resumeTimer ?? undefined);
        this.#resumeTimer = setTimeout(() => {
          this.#resumeTimer = null;
          if (this.#state === "ready" && this.#cachedConfig && this.#workerStarted) {
            this.#startPeer(this.#cachedConfig, true);
          }
        }, 2_000);
      }
      this.#signalHasOpened = true;
      return;
    }
    if (state !== "failed" && state !== "unauthenticated") return;
    const close = this.#signal?.closeInfo;
    const message =
      close?.code === 4003
        ? "Update SPAWN D to reconnect to this host."
        : state === "unauthenticated" || close?.code === 1008
          ? "You've been signed out."
          : close?.reason || "The host signalling connection failed.";
    this.#fail("signal_failed", message);
  }

  #refreshConfigBefore(callback: () => void): void {
    if (
      !this.#cachedConfig ||
      !iceServersNeedRefresh(this.#cachedConfig.iceServers) ||
      this.#signal?.state !== "open"
    ) {
      callback();
      return;
    }
    const epoch = this.#prepareEpoch;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.#configWaiters.delete(finish);
      if (epoch === this.#prepareEpoch) callback();
    };
    const timer = setTimeout(finish, 2_000);
    this.#configWaiters.add(finish);
    try {
      this.#signal.send({ type: "rtc.config.request" });
    } catch {
      finish();
    }
  }

  async #handleWorkerMessage(message: WorkerToNativeMessage): Promise<void> {
    if (this.#state === "closed" || this.#state === "failed") return;
    switch (message.type) {
      case "state":
        // Only an explicit native close command produces this acknowledgement.
        // close() already retired the transport synchronously. WebView delivery
        // may reach a later open() on the same bridge, so it cannot close that
        // replacement or stop its signing and signalling messages.
        if (message.state === "closed") break;
        if (message.state === "reconnecting") {
          if (this.parent) this.#consumerChannelLost();
          else this.#scheduleReconnect();
        } else if (message.state === "ready" && this.#rotating) this.#finishRotation();
        else if (message.state === "connecting" && !this.parent && this.#state === "ready") {
          // The ready peer dropped and the worker is restarting it on its own
          // timers, which a suspended web view may never run. A peer that is
          // not ready again within the connect limit gets the reconnect any
          // failed attempt gets. Ready, a reconnect and closing clear it. Only
          // the root: a host tool's channel never reports this, and its
          // rotation keeps it ready. Native's own replacements leave ready
          // before the worker speaks and arm the limit themselves.
          this.#setState("connecting");
          this.#armConnectWatchdog(false);
        } else this.#setState(message.state);
        break;
      case "signal-frame":
        try {
          this.#signal?.send(message.frame);
        } catch {
          // The reconnecting signalling socket will either resume this binding
          // or the worker's restart deadline will request a fresh one.
        }
        break;
      case "sign-request": {
        const epoch = this.#prepareEpoch;
        try {
          const [signature, carriedEndorsements] = await Promise.all([
            signWorkerRequest(message),
            this.#endorsements,
          ]);
          if (epoch !== this.#prepareEpoch || !this.#workerStarted) return;
          this.#send({
            v: TERMINAL_BRIDGE_VERSION,
            type: "sign-response",
            requestId: message.requestId,
            signature,
            ...(carriedEndorsements.length > 0 ? { carriedEndorsements } : {}),
          });
        } catch (error) {
          if (epoch !== this.#prepareEpoch || !this.#workerStarted) return;
          this.#send({
            v: TERMINAL_BRIDGE_VERSION,
            type: "sign-response",
            requestId: message.requestId,
            error: error instanceof Error ? error.message : "Signal signing failed.",
          });
        }
        break;
      }
      case "host-response":
        this.#handleHostResponse(message);
        break;
      case "rebuild":
        this.#rebuildPeer(message);
        break;
      case "connection-works":
        this.#connectionWorks(message);
        break;
      case "diagnostic":
        for (const listener of this.#diagnosticListeners) listener(message.diagnostic);
        if (
          !message.diagnostic.isSecureContext ||
          !message.diagnostic.peerConnection ||
          !message.diagnostic.dataChannel ||
          !message.diagnostic.loopback
        ) {
          this.#fail(
            "worker_capability",
            message.diagnostic.detail ?? "WKWebView cannot create host WebRTC control.",
          );
        }
        break;
      case "error":
        // Not news for anyone listening: one refusal can be a race. The loss
        // that follows decides (see #consumerChannelLost).
        if (this.parent && message.code === HOST_CONSUMER_REFUSED_CODE) {
          this.#consumerRefused = true;
          break;
        }
        if (!message.retryable) {
          this.#fail(message.code, message.message);
          break;
        }
        // The worker closing its peer for a no-room answer, which carries no
        // text of its own: say why, not "closed before the session retired".
        if (!this.parent && this.#noRoom && message.code === "channel_closed") {
          this.#emitError(NO_ROOM);
          break;
        }
        this.#emitError({
          code: message.code,
          message: message.message,
          retryable: message.retryable,
          ...(message.detail === undefined ? {} : { detail: message.detail }),
        });
        break;
      default:
        break;
    }
  }

  #handleHostResponse(message: Extract<WorkerToNativeMessage, { type: "host-response" }>): void {
    if (message.requestId === HOST_HELLO_BRIDGE_ID) {
      try {
        this.#capabilities = parseHostHello(message.result);
        this.#consumerRefusals = 0;
        if (!this.parent && !this.hasCapability("session.transport.v1")) {
          this.#fail(
            "daemon_update_required",
            "Update SPAWN D on this host to share its connection.",
          );
        }
      } catch (error) {
        this.#fail(
          "host_hello",
          error instanceof Error ? error.message : "Host hello could not be decoded.",
        );
      }
      return;
    }
    if (message.requestId.startsWith(HOST_STREAM_BRIDGE_PREFIX)) {
      this.#streams.handle(message.result);
      return;
    }
    const command = this.#commands.get(message.requestId);
    if (command) {
      clearTimeout(command.timer);
      this.#commands.delete(message.requestId);
      this.#settled();
      if (message.ok) command.resolve();
      else {
        command.reject(
          new HostControlTransportError(
            message.error?.code ?? "stream_send_failed",
            message.error?.detail,
          ),
        );
      }
      return;
    }
    const pending = this.#finishPending(message.requestId);
    if (!pending) return;
    if (message.ok) pending.resolve(message.result);
    else {
      pending.reject(
        new HostControlTransportError(
          message.error?.code ?? "request_failed",
          message.error?.detail ?? "Host-control request failed.",
        ),
      );
    }
  }

  #finishPending(requestId: string): PendingRequest | undefined {
    const pending = this.#pending.get(requestId);
    if (!pending) return undefined;
    this.#pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.removeAbort?.();
    if (pending.dispatched) this.#settled();
    return pending;
  }

  #requestFailure(
    pending: PendingRequest,
    fallback: HostControlTransportError,
  ): HostControlTransportError {
    return pending.indeterminate && pending.dispatched
      ? new HostControlTransportError(
          "outcome_unknown",
          "The host mutation may have completed; reconcile before retrying.",
        )
      : fallback;
  }

  #setState(state: TransportState): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const listener of this.#stateListeners) listener(state);
    if (state === "ready") {
      this.#clearReconnectTimer();
      this.#hasEverReady = true;
      this.#reconnectAttempt = 0;
      this.#connectDeadline = null;
      this.#slow = false;
      this.#noRoom = false;
      this.#clearConnectWatchdog();
      if (!this.#capabilities) {
        this.#fail("host_hello", "Host became ready without a capability hello.");
        return;
      }
      this.#resolveOpen?.();
      this.#settleOpening();
      // Ready is not working: told SPAWN D cannot open terminals here, the
      // person goes on being told so, over whatever cleared it on ready,
      // until a channel opens.
      if (this.#stalled) this.#emitError(CANNOT_OPEN);
    }
  }

  /** `startsBudget` false: a ready connection's drop arms only the limit;
   *  its three minutes of quick reconnects start at the reconnect, as before. */
  #armConnectWatchdog(startsBudget = true): void {
    this.#clearConnectWatchdog();
    const limit = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    const remaining = startsBudget ? this.#remainingConnectTime() : limit;
    this.#connectTimer = setTimeout(
      () => {
        this.#connectTimer = null;
        if (this.#state === "ready" || this.#state === "closed" || this.#state === "failed") return;
        // An attempt that timed out was not refused; it breaks a row of refusals.
        this.#consumerRefusals = 0;
        if (this.#keepsTrying() || (this.#hasEverReady && this.#remainingConnectTime() > 0)) {
          this.#scheduleReconnect();
          return;
        }
        this.#fail(
          "connect_timeout",
          this.#hasEverReady ? LOST_CONNECTION_MESSAGE : CONNECT_TIMEOUT_MESSAGE,
        );
      },
      Math.min(remaining, limit),
    );
  }

  #remainingConnectTime(): number {
    // Prompt refusals must not extend the same connection attempt indefinitely.
    // Once the quick attempts are spent, each slow attempt has one attempt's time.
    this.#connectDeadline ??=
      Date.now() +
      (this.#hasEverReady && !this.#slow
        ? RECONNECT_BUDGET_MS
        : (this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS));
    return Math.max(0, this.#connectDeadline - Date.now());
  }

  /**
   * Whether a spent budget leaves this connection trying slowly rather than
   * failed. A host's connection that has worked is never given up: the person
   * is told SPAWN D can't open terminals on it, and it tries again every five
   * minutes. So does a first connection the host or server answered with no
   * room: it was answered, and failing it would say the host may not have
   * approved this device. A first connection that never got an answer, and a
   * host tool's own channel, still fail as before.
   */
  #keepsTrying(): boolean {
    return !this.parent && (this.#hasEverReady || this.#noRoom);
  }

  /** Slow attempts happen only while someone could be waiting for them: the
   *  app is in the foreground and the server lists the host as online. */
  #mayTrySlowly(): boolean {
    const foreground = this.options.isForeground ?? (() => AppState.currentState !== "background");
    return foreground() && this.#listedOnline;
  }

  /**
   * Something changed that could let a slow attempt through (the network, the
   * host's listing). If the connection is waiting for its next one, make it
   * now, in place of the waiting one, so there is never a second timer; but
   * only where a slow attempt may be made at all. True when it was waiting,
   * whether or not it tried.
   */
  #tryNowIfWaiting(): boolean {
    if (!this.#slow || this.#reconnectTimer === null) return false;
    if (this.#mayTrySlowly()) {
      this.#clearReconnectTimer();
      this.#reconnect();
    }
    return true;
  }

  /** Say what a reconnect means: that the host has no room, if that was its
   *  newest word; that SPAWN D cannot open terminals here, once the quick
   *  attempts are spent and until a channel opens; or the plain loss. */
  #tellReconnecting(): void {
    if (this.#noRoom) {
      this.#emitError(NO_ROOM);
      return;
    }
    if (this.#slow) this.#stalled = true;
    this.#emitError(this.#stalled ? CANNOT_OPEN : CONNECTION_LOST);
  }

  #clearConnectWatchdog(): void {
    if (this.#connectTimer === null) return;
    clearTimeout(this.#connectTimer);
    this.#connectTimer = null;
  }

  #scheduleReconnect(): void {
    if (this.#state === "closed" || this.#state === "failed" || this.#reconnectTimer !== null) {
      return;
    }
    this.#clearConnectWatchdog();
    const remaining = this.#remainingConnectTime();
    if (remaining === 0 && this.#keepsTrying()) this.#slow = true;
    this.#setState("reconnecting");
    this.#tellReconnecting();
    this.#rejectActive(
      new HostControlTransportError(CONNECTION_LOST.code, CONNECTION_LOST.message),
    );
    const delay = this.#slow
      ? SLOW_RETRY_MS
      : Math.min(remaining, reconnectDelay(this.#reconnectAttempt++));
    this.#reconnectTimer = setTimeout(() => this.#reconnect(), delay);
  }

  #reconnect(): void {
    this.#reconnectTimer = null;
    if (this.#state === "closed" || this.#state === "failed") return;
    if (this.#slow) {
      // Not now (in the background, or the host is listed offline): the next
      // look is five minutes on. Reopening on return to the foreground and
      // Retry do not wait for it.
      if (!this.#mayTrySlowly()) {
        this.#reconnectTimer = setTimeout(() => this.#reconnect(), SLOW_RETRY_MS);
        return;
      }
      this.#connectDeadline = null;
    } else if (this.#remainingConnectTime() === 0) {
      if (!this.#keepsTrying()) {
        this.#fail(
          "connect_timeout",
          this.#hasEverReady ? LOST_CONNECTION_MESSAGE : CONNECT_TIMEOUT_MESSAGE,
        );
        return;
      }
      // The quick attempts are spent: say so, and try again in five minutes.
      this.#slow = true;
      this.#tellReconnecting();
      this.#reconnectTimer = setTimeout(() => this.#reconnect(), SLOW_RETRY_MS);
      return;
    }
    this.#capabilities = null;
    if (this.parent) {
      this.#detachConsumer();
      this.#syncConsumer();
      return;
    }
    this.#setState("signalling");
    this.#loadEndorsements(this.#preflightTrust());
    this.#armConnectWatchdog();
    this.#startSignal();
  }

  #clearReconnectTimer(): void {
    clearTimeout(this.#reconnectTimer ?? undefined);
    this.#reconnectTimer = null;
  }

  /**
   * The endorsement edges the next offer will carry, read once per attempt.
   * Mirrors the session transport: a set frozen when the channel opened is the
   * set from before the refusal, and the edge that admits this device is
   * written by the approval that follows it.
   */
  #loadEndorsements(trust: Promise<DeviceHostTrustResult>): void {
    this.#endorsements = trust
      .then((result) =>
        result.directlyPinned && !this.#refused
          ? []
          : (this.options.loadCarriedEndorsements ?? loadMemoizedCarriedEndorsements)(),
      )
      .catch(() => []);
  }

  /** A refusal makes both memoized views of this device's admission wrong: the
   * verdict, and the edges the next offer carries. */
  #handleRtcRefusal(): void {
    this.#refused = true;
    invalidateDeviceHostTrust(this.hostId);
  }

  /** Mirrors the session transport: a host that never pinned this device drops
   * its offers silently, so name that instead of waiting out the watchdog. */
  #preflightTrust(): Promise<DeviceHostTrustResult> {
    const epoch = this.#prepareEpoch;
    const result = (
      this.options.probeTrustResult
        ? this.options.probeTrustResult(this.hostId)
        : this.options.probeTrust
          ? this.options
              .probeTrust(this.hostId)
              .then((status) => ({ status, directlyPinned: false, confirmed: false }))
          : probeDeviceHostTrustResult(this.hostId)
    ).catch(() => ({ status: "unknown" as const, directlyPinned: false, confirmed: false }));
    void result.then(({ status }) => {
      if (epoch !== this.#prepareEpoch) return;
      if (status !== "untrusted") return;
      if (this.#state === "ready" || this.#state === "closed" || this.#state === "failed") return;
      this.#fail(DEVICE_NOT_TRUSTED_CODE, DEVICE_NOT_TRUSTED_MESSAGE);
    });
    return result;
  }

  #fail(code: string, message: string): void {
    if (this.#state === "failed" || this.#state === "closed") return;
    this.#retireWorker();
    const error = new HostControlTransportError(code, message);
    this.#emitError({ code, message, retryable: false });
    this.#setState("failed");
    this.#rejectOpen?.(error);
    this.#settleOpening();
    this.#rejectActive(error);
  }

  #rejectActive(error: Error): void {
    // Held requests are still pending, so the loop below settles them.
    this.#held = [];
    this.#rotating = false;
    this.#clearRotationTimer();
    this.#channelRequests = 0;
    for (const requestId of [...this.#pending.keys()]) {
      const pending = this.#finishPending(requestId);
      if (pending) {
        pending.reject(
          this.#requestFailure(
            pending,
            error instanceof HostControlTransportError
              ? error
              : new HostControlTransportError("connection_closed", error.message),
          ),
        );
      }
    }
    for (const [requestId, command] of this.#commands) {
      clearTimeout(command.timer);
      command.reject(error);
      this.#commands.delete(requestId);
    }
    this.#streams.close(error);
  }

  #emitError(error: TransportError): void {
    this.#lastError = error;
    for (const listener of this.#errorListeners) listener(error);
  }

  #settleOpening(): void {
    this.#opening = null;
    this.#resolveOpen = null;
    this.#rejectOpen = null;
  }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

export function createHostTransport(options: HostTransportOptions): StreamingHostTransport {
  return new WebViewHostTransport(options);
}

/** A file-tool protocol instance with its own channel on the retained root. */
export function createHostConsumerTransport(
  options: HostTransportOptions,
  parent: HostTransport,
): StreamingHostTransport {
  return new WebViewHostTransport(options, parent);
}
