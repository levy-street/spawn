import { sha256 } from "@noble/hashes/sha2.js";

jest.mock("@/terminal/transport/daemon-trust", () => ({
  verifyDaemonHost: jest.fn(async () => {}),
}));

import type { CarriedEndorsement } from "@/data/trust/carried-endorsements";
import * as deviceTrust from "@/data/trust/device-trust";
import { createHostPinStore, type HostPin } from "@/data/trust/host-pins";
import { randomBytes } from "@/lib/crypto/bootstrap";
import type { NativeToWorkerMessage, WorkerToNativeMessage } from "@/terminal/transport/bridge";
import { decodeBridgeBytes, encodeBridgeBytes, WorkerBridge } from "@/terminal/transport/bridge";
import { HOST_FILE_MAX_BYTES, HOST_STREAM_CHUNK_BYTES } from "@/terminal/transport/host-ctl-codec";
import { createHostTransport } from "@/terminal/transport/host-transport";
import type {
  HostTransportOptions,
  SignalChannelLike,
  TransportError,
  WorkerEndpoint,
} from "@/terminal/transport/types";
import { TERMINAL_WORKER_HTML } from "@/terminal/worker/worker-html";

jest.mock("@/terminal/transport/signed-signalling", () => ({
  browserIdentityWire: jest.fn(async () => "browser-key"),
  signWorkerRequest: jest.fn(async () => "signature"),
  verifyAnswerFrame: jest.fn((value: unknown) => value),
}));

jest.mock("@/lib/crypto/bootstrap", () => ({
  ...jest.requireActual("@/lib/crypto/bootstrap"),
  randomBytes: jest.fn((length: number) => new Uint8Array(length)),
}));

const FULL_CAPABILITIES = ["fs.read", "fs.read.range", "fs.preview", "fs.write.begin"] as const;
const CARRIED_EDGE: CarriedEndorsement = {
  account_id: "account-id",
  endorser_public_key: "endorser-key",
  endorsed_public_key: "browser-key",
  endorsed_device_id: "endorsed-device-id",
  signature: "endorsement-signature",
};

function digest(bytes: Uint8Array): string {
  return [...sha256(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

class FakeBridge implements WorkerEndpoint {
  readonly sent: NativeToWorkerMessage[] = [];
  readonly listeners = new Set<(message: WorkerToNativeMessage) => void>();
  autoAcknowledgeCommands = true;

  send(message: NativeToWorkerMessage): void {
    this.sent.push(message);
    if (
      this.autoAcknowledgeCommands &&
      message.type === "host-request" &&
      message.operation.startsWith("$host.stream.")
    ) {
      this.acknowledge(message);
    }
  }

  onMessage(listener: (message: WorkerToNativeMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(message: WorkerToNativeMessage): void {
    for (const listener of this.listeners) listener(message);
  }

  acknowledge(message: Extract<NativeToWorkerMessage, { type: "host-request" }>): void {
    this.emit({
      v: 1,
      type: "host-response",
      requestId: message.requestId,
      ok: true,
      result: { sent: true },
    });
  }

  stream(frame: Record<string, unknown>): void {
    this.emit({
      v: 1,
      type: "host-response",
      requestId: `$host.stream:${String(frame["stream_id"])}`,
      ok: true,
      result: frame,
    });
  }
}

class FakeSignal implements SignalChannelLike {
  state = "open";
  closeInfo: { code: number; reason: string } | null = null;
  readonly sent: unknown[] = [];
  readonly listeners = new Set<(frame: unknown) => void>();
  readonly stateListeners = new Set<(state: string) => void>();
  send(frame: unknown): void {
    this.sent.push(frame);
  }
  onFrame(listener: (frame: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  close(): void {
    this.listeners.clear();
    this.stateListeners.clear();
  }
  emit(frame: unknown): void {
    for (const listener of this.listeners) listener(frame);
  }
  onState(listener: (state: string) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }
  emitState(state: string): void {
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function hostRequests(bridge: FakeBridge, operation: string) {
  return bridge.sent.filter(
    (message): message is Extract<NativeToWorkerMessage, { type: "host-request" }> =>
      message.type === "host-request" && message.operation === operation,
  );
}

async function waitForRequest(bridge: FakeBridge, operation: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const request = hostRequests(bridge, operation).at(-1);
    if (request) return request;
    await flush();
  }
  throw new Error(`Timed out waiting for ${operation}.`);
}

function respond(bridge: FakeBridge, request: { requestId: string }, result: unknown): void {
  bridge.emit({
    v: 1,
    type: "host-response",
    requestId: request.requestId,
    ok: true,
    result,
  });
}

/** The worker's peer is up: the daemon's hello on the root, then ready. */
function greet(
  bridge: Pick<FakeBridge, "emit">,
  options?: { capabilities?: readonly string[]; omitCapabilities?: boolean },
): void {
  bridge.emit({
    v: 1,
    type: "host-response",
    requestId: "$host.hello",
    ok: true,
    result: {
      version: 1,
      type: "hello",
      protocol: "spawn.host.ctl",
      ...(options?.omitCapabilities
        ? {}
        : {
            capabilities: [...(options?.capabilities ?? FULL_CAPABILITIES), "session.transport.v1"],
          }),
      limits: {
        frame_bytes: 16 * 1024,
        chunk_bytes: HOST_STREAM_CHUNK_BYTES,
        file_bytes: HOST_FILE_MAX_BYTES,
        range_bytes: 16 * 1024 * 1024,
        preview_bytes: 2 * 1024 * 1024,
        preview_pixels: [128, 256, 512, 1024],
      },
    },
  });
  bridge.emit({ v: 1, type: "state", state: "ready" });
}

async function readyTransport(options?: {
  capabilities?: readonly string[];
  omitCapabilities?: boolean;
  streamTimeoutMs?: number;
  loadCarriedEndorsements?: () => Promise<readonly CarriedEndorsement[]>;
  probeTrustResult?: HostTransportOptions["probeTrustResult"];
  isForeground?: () => boolean;
}) {
  const bridge = new FakeBridge();
  const signal = new FakeSignal();
  let signals = 0;
  const transport = createHostTransport({
    hostId: "00112233-4455-6677-8899-aabbccddeeff",
    hostIdentityPublicKey: "host-key",
    bridge,
    openSignal: () => {
      signals += 1;
      return signal;
    },
    ...(options?.streamTimeoutMs === undefined ? {} : { streamTimeoutMs: options.streamTimeoutMs }),
    ...(options?.loadCarriedEndorsements === undefined
      ? {}
      : { loadCarriedEndorsements: options.loadCarriedEndorsements }),
    ...(options?.probeTrustResult === undefined
      ? {}
      : { probeTrustResult: options.probeTrustResult }),
    ...(options?.isForeground === undefined ? {} : { isForeground: options.isForeground }),
  });
  const opening = transport.open();
  await flush();
  signal.emit({
    type: "rtc.config",
    enabled: true,
    ice_servers: [],
    scope_type: "host",
    scope_id: "00112233-4455-6677-8899-aabbccddeeff",
    protocol: "spawn.host.ctl",
    protocol_version: 2,
  });
  greet(bridge, options);
  try {
    await opening;
  } catch (error) {
    transport.close();
    throw error;
  }
  /** How many signalling sockets the transport has opened: one per attempt. */
  return { bridge, signal, transport, signals: () => signals };
}

test("reconfirmed trust preserves a ready root and retries a refused root only once", async () => {
  const pins: HostPin[] = [];
  const store = createHostPinStore({
    load: async () => pins,
    save: async (pin) => {
      pins.splice(0, pins.length, pin);
    },
    deleteAccount: async () => {
      pins.length = 0;
    },
  });
  const approval = {
    accountId: "00000000-0000-4000-8000-000000000001",
    serverOrigin: "https://spawn.example",
    hostPublicKey: "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw",
    hostId: "00112233-4455-6677-8899-aabbccddeeff",
  };
  await store.approveExact(approval);
  const { bridge, signal, transport } = await readyTransport();
  const count = (type: string) => bridge.sent.filter((message) => message.type === type).length;
  try {
    const initialMessages = bridge.sent.length;
    await store.approveExact(approval);
    await flush();
    expect(transport.state).toBe("ready");
    expect(bridge.sent).toHaveLength(initialMessages);
    const request = transport.request("fs.read", { path: "~/notes.txt" });
    respond(bridge, await waitForRequest(bridge, "fs.read"), { stillAttached: true });
    await expect(request).resolves.toEqual({ stillAttached: true });

    signal.emitState("failed");
    expect(transport.state).toBe("failed");
    signal.state = "open";
    await store.approveExact(approval);
    await flush();
    expect(transport.state).toBe("connecting");
    expect(count("init")).toBe(2);
    const closes = count("close");
    await store.approveExact(approval);
    await store.approveExact(approval);
    await flush();
    expect(count("init")).toBe(2);
    expect(count("close")).toBe(closes);

    // A genuine trust change still fences a recovering root immediately.
    await store.revokeExact(approval);
    await flush();
    expect(count("close")).toBeGreaterThan(closes);
  } finally {
    transport.close();
  }
});

async function beginRead(
  bridge: FakeBridge,
  transport: Awaited<ReturnType<typeof readyTransport>>["transport"],
  bytes: Uint8Array,
) {
  const pending = transport.readFile("~/notes.txt");
  const request = await waitForRequest(bridge, "fs.read");
  respond(bridge, request, {
    stream_id: "read-stream",
    path: "/Users/me/notes.txt",
    name: "notes.txt",
    length: bytes.byteLength,
    sha256: digest(bytes),
  });
  return pending;
}

const HOST_ID = "00112233-4455-6677-8899-aabbccddeeff";
const SLOW_RETRY_MS = 5 * 60_000;
/** The words are the browser's too: asserted literally, not through the constant. */
const CANNOT_OPEN = {
  code: "cannot_open_terminals",
  message: "SPAWN D can't open terminals on this host right now. It keeps trying.",
  retryable: true,
};
const CHANNELS_UNANSWERED = {
  code: "channels_unanswered",
  message: "The connection stopped opening new terminals and tools. SPAWN D is making a new one.",
  retryable: true,
};
const NO_ROOM = {
  code: "host_no_room",
  message: "This host has no room for another connection right now. SPAWN D keeps trying.",
  retryable: true,
};

/**
 * The host (or the server) answers native's newest offer with `status`, and
 * `code` when given, and the bundled worker ends that attempt as it does for
 * any such status: an error carrying the status's own text, or its generic
 * one, then `reconnecting`.
 */
function answerOffer(signal: FakeSignal, bridge: FakeBridge, status: string, code?: string) {
  const offer = bridge.sent.filter((message) => message.type === "connect").at(-1);
  signal.emit({
    type: "rtc.status",
    session_id: offer?.type === "connect" ? offer.rtcSessionId : null,
    scope_type: "host",
    scope_id: HOST_ID,
    protocol: "spawn.host.ctl",
    protocol_version: 2,
    status,
    ...(code === undefined ? {} : { code }),
  });
  bridge.emit({
    v: 1,
    type: "error",
    code: "channel_closed",
    message: `RTC ${status} closed before the session retired.`,
    retryable: true,
  });
  bridge.emit({ v: 1, type: "state", state: "reconnecting" });
}

function openTransport(bridge: FakeBridge, signal: FakeSignal) {
  const transport = createHostTransport({
    hostId: HOST_ID,
    hostIdentityPublicKey: "host-key",
    bridge,
    openSignal: () => signal,
  });
  // Settle before any frame arrives: #fail rejects synchronously from emit().
  const settled = transport.open().then(
    () => null,
    (error: unknown) => error,
  );
  return { transport, settled };
}

const HOST_RTC_CONFIG = {
  type: "rtc.config",
  enabled: true,
  ice_servers: [],
  scope_type: "host",
  scope_id: HOST_ID,
  protocol: "spawn.host.ctl",
  protocol_version: 2,
};

function workerModule(marker: string): string {
  const markerIndex = TERMINAL_WORKER_HTML.indexOf(marker);
  const start = TERMINAL_WORKER_HTML.lastIndexOf("(() => {", markerIndex);
  const end = TERMINAL_WORKER_HTML.indexOf("\n})();", markerIndex) + "\n})();".length;
  if (markerIndex < 0 || start < 0 || end < start)
    throw new Error(`Missing worker module: ${marker}`);
  return TERMINAL_WORKER_HTML.slice(start, end);
}

/** A FakeBridge that also delivers what native sends to a bundled worker, a
 *  turn later, as the WebView does. */
class WiredBridge extends FakeBridge {
  deliver: ((message: NativeToWorkerMessage) => void) | null = null;
  override send(message: NativeToWorkerMessage): void {
    super.send(message);
    const deliver = this.deliver;
    if (deliver) void Promise.resolve().then(() => deliver(message));
  }
}

interface WorkerChannel {
  label: string;
  readyState: string;
  bufferedAmount: number;
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  send(value: unknown): void;
  close(): void;
  addEventListener(): void;
  removeEventListener(): void;
}

/**
 * The host worker's own transport, host protocol, channel watch and terminal
 * pairs, from the bundle, on a fake peer, wired to native through `bridge`.
 * The daemon answers pings on the root and says nothing on any other channel.
 * Nothing global is replaced: the bundle's `globalThis` and
 * `RTCPeerConnection` are handed to it.
 */
function bundledHostWorker(bridge: WiredBridge, signal: FakeSignal) {
  const peers: WorkerPeer[] = [];
  let rebuilds = 0;
  const harness: Record<string, unknown> & {
    state: Record<string, unknown>;
    receiveHostCtl?: (value: unknown) => void;
    handleTransportMessage?: (message: unknown) => Promise<void>;
  } = {
    state: {
      mode: "host",
      scopeId: HOST_ID,
      browserKey: "browser-key",
      hostKey: "host-key",
      pc: null,
      pty: null,
      ctl: null,
      rtcSessionId: null,
      bindingNonce: null,
      bindingGeneration: null,
      offerSent: false,
      pendingLocalCandidates: [],
      pendingRemoteCandidates: [],
      pendingSign: new Map(),
      disconnectTimer: null,
      stopped: false,
    },
    post: (message: Record<string, unknown>) => {
      if (message["type"] === "rebuild") rebuilds += 1;
      void Promise.resolve().then(() => bridge.emit({ v: 1, ...message } as WorkerToNativeMessage));
    },
    error: (code: string, message: string, retryable = false) =>
      bridge.emit({ v: 1, type: "error", code, message, retryable }),
    decodeBase64: (value: string) => new Uint8Array(Buffer.from(value, "base64")),
    encodeBase64: (value: Uint8Array) => Buffer.from(value).toString("base64"),
    bytesFromMessage: async (value: unknown) => new Uint8Array(value as ArrayBuffer),
  };
  const channel = (label: string): WorkerChannel => {
    const created: WorkerChannel = {
      label,
      readyState: "connecting",
      bufferedAmount: 0,
      binaryType: "blob",
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send(value: unknown) {
        if (label !== "spawn.host.ctl") return;
        const frame = JSON.parse(String(value)) as { request_id?: string; operation?: string };
        if (frame.operation !== "ping") return;
        void Promise.resolve().then(() =>
          harness.receiveHostCtl?.(
            JSON.stringify({
              version: 1,
              type: "response",
              request_id: frame.request_id,
              ok: true,
              result: { pong: true },
            }),
          ),
        );
      },
      close() {
        created.readyState = "closed";
      },
      addEventListener() {},
      removeEventListener() {},
    };
    if (label !== "spawn.host.ctl")
      void Promise.resolve().then(() => {
        if (created.readyState !== "connecting") return;
        created.readyState = "open";
        created.onopen?.();
      });
    return created;
  };
  class WorkerPeer {
    connectionState = "new";
    remoteDescription: unknown = null;
    readonly channels: WorkerChannel[] = [];
    /** Set once the peer is up: `createDataChannel` throws, as it does on a
     *  peer that has nothing left to give a new channel (#184). */
    cannotCreate = false;
    onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    constructor() {
      peers.push(this);
    }
    createDataChannel(label: string) {
      if (this.cannotCreate) throw new Error("RTCDataChannel creation failed");
      const created = channel(label);
      this.channels.push(created);
      return created;
    }
    createOffer() {
      return Promise.resolve({ type: "offer", sdp: "v=0\r\nlocal-offer" });
    }
    setLocalDescription() {
      return Promise.resolve();
    }
    setRemoteDescription(description: unknown) {
      this.remoteDescription = description;
      return Promise.resolve();
    }
    addIceCandidate() {
      return Promise.resolve();
    }
    getStats() {
      return Promise.resolve(new Map());
    }
    close() {
      this.connectionState = "closed";
    }
  }
  const sources = [
    "const CHANNEL_OPTIONS = Object.freeze({ ordered: true })",
    "const host = { binding: false, channel: false, hello: false }",
    "const DAEMON_SPEAKS_FIRST = ",
    "const MAX_RECEIVE = 2 * 1024 * 1024",
  ].map(workerModule);
  new Function("globalThis", "RTCPeerConnection", sources.join("\n"))(
    { spawnWorker: harness },
    WorkerPeer,
  );
  bridge.deliver = (message) => {
    // `init` is the worker runtime's own, not part of this wiring.
    if (message.type === "init") return;
    void harness.handleTransportMessage?.(message).catch(() => {});
  };
  const hello = (peer: WorkerPeer) =>
    peer.channels[0]?.onmessage?.({
      data: JSON.stringify({
        version: 1,
        type: "hello",
        protocol: "spawn.host.ctl",
        capabilities: [...FULL_CAPABILITIES, "session.transport.v1"],
        limits: {
          frame_bytes: 16 * 1024,
          chunk_bytes: HOST_STREAM_CHUNK_BYTES,
          file_bytes: HOST_FILE_MAX_BYTES,
          range_bytes: 16 * 1024 * 1024,
          preview_bytes: 2 * 1024 * 1024,
          preview_pixels: [128, 256, 512, 1024],
        },
      }),
    });
  return {
    peers: () => peers,
    rebuildsAsked: () => rebuilds,
    hello,
    /** The host answers the worker's newest peer, for `sessionId`; the peer
     *  connects and its root opens, with the daemon's hello or without it. */
    bringUp(sessionId: string, { hello: greet }: { hello: boolean }) {
      const peer = peers.at(-1);
      if (!peer) throw new Error("The worker made no peer.");
      signal.emit({
        type: "rtc.answer",
        session_id: sessionId,
        binding_nonce: "f".repeat(32),
        scope_type: "host",
        scope_id: HOST_ID,
        protocol: "spawn.host.ctl",
        protocol_version: 2,
        signed_envelope: JSON.stringify({
          sender_identity_public_key: "host-key",
          sdp: "v=0\r\nremote-answer",
        }),
      });
      peer.connectionState = "connected";
      peer.onconnectionstatechange?.();
      const root = peer.channels[0];
      if (root) {
        root.readyState = "open";
        root.onopen?.();
      }
      if (greet) hello(peer);
      return peer;
    },
    retire() {
      bridge.deliver = null;
    },
  };
}

/**
 * Native and the bundled host worker for one host, ready on a first peer,
 * with fake timers on and every peer under its own session id. `retire` puts
 * back everything it replaced.
 */
async function replacingHost(options: { isForeground?: () => boolean } = {}) {
  const ids = jest.mocked(randomBytes);
  let drawn = 0;
  ids.mockImplementation((length: number) => {
    const bytes = new Uint8Array(length);
    new DataView(bytes.buffer).setUint32(0, ++drawn);
    return bytes;
  });
  const bridge = new WiredBridge();
  const signal = new FakeSignal();
  const worker = bundledHostWorker(bridge, signal);
  let signals = 0;
  const transport = createHostTransport({
    hostId: HOST_ID,
    hostIdentityPublicKey: "host-key",
    bridge,
    openSignal: () => {
      signals += 1;
      return signal;
    },
    probeTrustResult: async () => ({ status: "trusted", directlyPinned: true, confirmed: true }),
    ...(options.isForeground === undefined ? {} : { isForeground: options.isForeground }),
  });
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  const connects = () =>
    bridge.sent.filter(
      (message): message is Extract<NativeToWorkerMessage, { type: "connect" }> =>
        message.type === "connect",
    );
  const asked: Array<{ at: number; rebuilds: number }> = [];
  bridge.onMessage((message) => {
    if (message.type === "rebuild") asked.push({ at: Date.now(), rebuilds: message.rebuilds });
  });
  let attachments = 0;
  const retire = () => {
    jest.useRealTimers();
    warn.mockRestore();
    transport.close();
    worker.retire();
    ids.mockImplementation((length: number) => new Uint8Array(length));
  };
  const host = {
    bridge,
    signal,
    worker,
    transport,
    connects,
    /** Signalling sockets opened: one per connection attempt. */
    signals: () => signals,
    /** Each rebuild the worker asked native for: when, and the row's count. */
    asked,
    retire,
    /** A terminal asks for its channels on the newest peer. */
    async attach() {
      attachments += 1;
      bridge.send({
        v: 1,
        type: "pair-attach",
        attachmentId: `00000000-0000-4000-8000-${String(attachments).padStart(12, "0")}`,
        sessionId: "11111111-2222-4333-8444-555555555555",
        viewId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      });
      await jest.advanceTimersByTimeAsync(0);
    },
    /** The newest peer comes up, and native is ready on it. */
    async up() {
      const peer = worker.bringUp(connects().at(-1)?.rtcSessionId ?? "", { hello: true });
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("ready");
      return peer;
    },
  };
  try {
    const opened = transport.open().then(
      () => null,
      (error: unknown) => error,
    );
    await flush();
    signal.emit(HOST_RTC_CONFIG);
    await flush();
    jest.useFakeTimers();
    await host.up();
    expect(await opened).toBeNull();
  } catch (error) {
    retire();
    throw error;
  }
  return host;
}

describe("HostTransport signalling", () => {
  test("an early retry waits for the worker document before sending initialization", async () => {
    let loaded!: () => void;
    const workerReady = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    const bridge = Object.assign(new FakeBridge(), { whenReady: () => workerReady });
    const signal = new FakeSignal();
    const { transport, settled } = openTransport(bridge, signal);
    try {
      await flush();
      signal.emit({
        type: "rtc.config",
        enabled: true,
        ice_servers: [],
        scope_type: "host",
        scope_id: HOST_ID,
        protocol: "spawn.host.ctl",
        protocol_version: 2,
      });
      expect(bridge.sent).toEqual([]);
      loaded();
      await flush();
      expect(bridge.sent.map((message) => message.type)).toEqual(["init", "connect"]);
    } finally {
      transport.close();
      loaded();
      await settled;
    }
  });

  test("closing an attempt waiting for its document cannot revive it after load", async () => {
    let loaded!: () => void;
    const workerReady = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    const bridge = Object.assign(new FakeBridge(), { whenReady: () => workerReady });
    const { transport, settled } = openTransport(bridge, new FakeSignal());
    const cancelled = jest.fn();
    void settled.then(cancelled);
    try {
      await flush();
      transport.close();
      await flush();
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(transport.state).toBe("closed");
      loaded();
      await flush();
      expect(bridge.sent.map((message) => message.type)).toEqual(["close"]);
    } finally {
      transport.close();
      loaded();
      await settled;
    }
  });

  describe("a worker document that loads late (#201)", () => {
    /** The real bridge, attached as the host surface attaches it: before its
     *  document has loaded, so a send throws until `load`. */
    function lateDocument() {
      const bridge = new WorkerBridge();
      const sent: NativeToWorkerMessage[] = [];
      const sender = (raw: string) => {
        sent.push(JSON.parse(raw) as NativeToWorkerMessage);
      };
      bridge.attach(sender, false);
      return {
        bridge,
        sent,
        load: () => bridge.setReady(sender, true),
        unload: () => bridge.setReady(sender, false),
        emit: (message: WorkerToNativeMessage) => bridge.receive(JSON.stringify(message)),
      };
    }
    function lateTransport(bridge: WorkerBridge, signal: FakeSignal) {
      const transport = createHostTransport({
        hostId: HOST_ID,
        hostIdentityPublicKey: "host-key",
        bridge,
        openSignal: () => signal,
        probeTrustResult: async () => ({
          status: "trusted",
          directlyPinned: true,
          confirmed: true,
        }),
      });
      const errors: TransportError[] = [];
      transport.on("error", (error) => errors.push(error));
      return { transport, errors };
    }
    /** The server's keepalive on /ws/host, every 25 seconds. */
    const KEEPALIVE = { type: "ping", ts: 1 };

    test("an open made before the document loads outlives the server's keepalive and connects once it loads", async () => {
      jest.useFakeTimers();
      const worker = lateDocument();
      const signal = new FakeSignal();
      const { transport, errors } = lateTransport(worker.bridge, signal);
      const opened = transport.open().then(
        () => null,
        (error: unknown) => error,
      );
      try {
        await jest.advanceTimersByTimeAsync(0);
        signal.emit(HOST_RTC_CONFIG);
        await jest.advanceTimersByTimeAsync(25_000);
        signal.emit(KEEPALIVE);
        await jest.advanceTimersByTimeAsync(20_000);
        expect(transport.state).toBe("signalling");
        expect(errors).toEqual([]);
        expect(worker.sent).toEqual([]);

        worker.load();
        await jest.advanceTimersByTimeAsync(0);
        expect(worker.sent.map((message) => message.type)).toEqual(["init", "connect"]);
        greet(worker);
        await jest.advanceTimersByTimeAsync(0);
        expect(transport.state).toBe("ready");
        expect(await opened).toBeNull();
        // A started worker gets every frame, as before; the minute is over.
        signal.emit(KEEPALIVE);
        expect(worker.sent.at(-1)).toEqual({ v: 1, type: "signal-frame", frame: KEEPALIVE });
        await jest.advanceTimersByTimeAsync(60_000);
        expect(transport.state).toBe("ready");
        expect(errors).toEqual([]);
      } finally {
        transport.close();
        await opened;
        jest.useRealTimers();
      }
    });

    test("a document that never loads fails the connection in the bridge's own words after a minute", async () => {
      jest.useFakeTimers();
      const worker = lateDocument();
      const signal = new FakeSignal();
      const { transport, errors } = lateTransport(worker.bridge, signal);
      try {
        // As the host surface does once it holds the worker, before any load.
        transport.prepare?.();
        await jest.advanceTimersByTimeAsync(0);
        signal.emit(HOST_RTC_CONFIG);
        await jest.advanceTimersByTimeAsync(25_000);
        signal.emit(KEEPALIVE);
        await jest.advanceTimersByTimeAsync(25_000);
        signal.emit(KEEPALIVE);
        await jest.advanceTimersByTimeAsync(9_999);
        expect(transport.state).toBe("signalling");
        expect(errors).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(transport.state).toBe("failed");
        expect(errors).toEqual([
          {
            code: "worker_not_ready",
            message: "Terminal worker document is not ready.",
            retryable: false,
          },
        ]);
        expect(worker.sent).toEqual([]);
      } finally {
        transport.close();
        jest.useRealTimers();
      }
    });

    test("a minute held by a suspended app starts again on return instead of failing at once", async () => {
      jest.useFakeTimers();
      const worker = lateDocument();
      const signal = new FakeSignal();
      const { transport, errors } = lateTransport(worker.bridge, signal);
      try {
        transport.prepare?.();
        await jest.advanceTimersByTimeAsync(30_000);
        // Suspended for two minutes: the clock moves on, the timers do not.
        jest.setSystemTime(Date.now() + 120_000);
        // Back in the app, the overdue timer runs, two minutes late.
        await jest.advanceTimersByTimeAsync(30_000);
        expect(transport.state).toBe("signalling");
        expect(errors).toEqual([]);
        // The document gets its minute from the return.
        await jest.advanceTimersByTimeAsync(59_999);
        expect(transport.state).toBe("signalling");
        await jest.advanceTimersByTimeAsync(1);
        expect(transport.state).toBe("failed");
        expect(errors.map((error) => error.code)).toEqual(["worker_not_ready"]);
      } finally {
        transport.close();
        jest.useRealTimers();
      }
    });

    test("a started worker whose bridge refuses a frame fails as a bridge failure, not a verification failure", async () => {
      jest.useFakeTimers();
      const worker = lateDocument();
      const signal = new FakeSignal();
      const { transport, errors } = lateTransport(worker.bridge, signal);
      const opened = transport.open().then(
        () => null,
        (error: unknown) => error,
      );
      try {
        await jest.advanceTimersByTimeAsync(0);
        signal.emit(HOST_RTC_CONFIG);
        worker.load();
        await jest.advanceTimersByTimeAsync(0);
        expect(worker.sent.map((message) => message.type)).toEqual(["init", "connect"]);
        worker.unload();
        signal.emit(KEEPALIVE);
        expect(transport.state).toBe("failed");
        expect(errors).toEqual([
          {
            code: "worker_bridge",
            message: "Terminal worker document is not ready.",
            retryable: false,
          },
        ]);
      } finally {
        transport.close();
        await opened;
        jest.useRealTimers();
      }
    });
  });

  test("an unavailable initial offer waits for worker teardown and delayed reconnect", async () => {
    jest.useFakeTimers();
    const bridge = new FakeBridge();
    const signal = new FakeSignal();
    const { transport, settled } = openTransport(bridge, signal);
    const config = {
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      scope_type: "host",
      scope_id: HOST_ID,
      protocol: "spawn.host.ctl",
      protocol_version: 2,
    };
    try {
      await jest.advanceTimersByTimeAsync(0);
      signal.emit(config);
      const first = bridge.sent.find((message) => message.type === "connect");
      if (first?.type !== "connect") throw new Error("Missing initial peer.");
      const unavailable = {
        type: "rtc.status",
        session_id: first.rtcSessionId,
        scope_type: "host",
        scope_id: HOST_ID,
        protocol: "spawn.host.ctl",
        protocol_version: 2,
        status: "unavailable",
      };
      signal.emit(unavailable);
      expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(1);
      expect(bridge.sent).toContainEqual({ v: 1, type: "signal-frame", frame: unavailable });
      // The bundled worker closes its peer before requesting a delayed retry.
      bridge.emit({ v: 1, type: "state", state: "reconnecting" });
      await jest.advanceTimersByTimeAsync(349);
      expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(302);
      signal.emit(config);
      expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(2);
    } finally {
      transport.close();
      await settled;
      jest.useRealTimers();
    }
  });

  test("prompt repeated refusals cannot extend the initial connection deadline", async () => {
    jest.useFakeTimers();
    const bridge = new FakeBridge();
    const signal = new FakeSignal();
    const transport = createHostTransport({
      hostId: HOST_ID,
      hostIdentityPublicKey: "host-key",
      bridge,
      openSignal: () => signal,
      connectTimeoutMs: 2_000,
    });
    const settled = transport.open().catch((error: unknown) => error);
    try {
      await jest.advanceTimersByTimeAsync(0);
      for (let tick = 0; tick < 20 && transport.state !== "failed"; tick += 1) {
        signal.emit({
          type: "rtc.config",
          enabled: true,
          ice_servers: [],
          scope_type: "host",
          scope_id: HOST_ID,
          protocol: "spawn.host.ctl",
          protocol_version: 2,
        });
        bridge.emit({ v: 1, type: "state", state: "reconnecting" });
        await jest.advanceTimersByTimeAsync(250);
      }
      expect(transport.state).toBe("failed");
      await expect(settled).resolves.toMatchObject({ code: "connect_timeout" });
      const created = bridge.sent.filter((message) => message.type === "connect").length;
      expect(created).toBeLessThanOrEqual(4);
      await jest.advanceTimersByTimeAsync(180_000);
      expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(created);
      expect(bridge.listeners.size).toBe(0);
    } finally {
      transport.close();
      await settled;
      jest.useRealTimers();
    }
  });

  test("a lost connection is never given up: three minutes of quick attempts, then one every five minutes in the foreground while the host is listed online, and Retry at once", async () => {
    let foreground = true;
    const { transport, signal, bridge, signals } = await readyTransport({
      isForeground: () => foreground,
    });
    const told: Array<{ at: number; error: TransportError }> = [];
    transport.on("error", (error) => told.push({ at: Date.now(), error }));
    const connects = () => bridge.sent.filter((message) => message.type === "connect").length;
    /** The host answers every offer with a prompt refusal. */
    const refuse = () => {
      signal.emit(HOST_RTC_CONFIG);
      bridge.emit({ v: 1, type: "state", state: "reconnecting" });
    };
    jest.useFakeTimers();
    try {
      bridge.emit({ v: 1, type: "state", state: "reconnecting" });
      for (let second = 0; second < 180; second += 1) {
        refuse();
        await jest.advanceTimersByTimeAsync(1_000);
      }
      await jest.advanceTimersByTimeAsync(1_000);
      expect(connects()).toBeLessThan(20);
      // Not failed: the person is told, and it keeps trying.
      expect(transport.state).toBe("reconnecting");
      expect(transport.lastError).toEqual(CANNOT_OPEN);
      const toldAt = told.find(({ error }) => error.code === CANNOT_OPEN.code)?.at ?? 0;
      expect(toldAt).toBeGreaterThan(0);

      // Five minutes after that, one attempt.
      const attempts = signals();
      await jest.advanceTimersByTimeAsync(toldAt + SLOW_RETRY_MS - Date.now() - 1);
      expect(signals()).toBe(attempts);
      await jest.advanceTimersByTimeAsync(1);
      expect(signals()).toBe(attempts + 1);
      expect(transport.state).toBe("signalling");
      // Refused at once: said again, and the next is five minutes on.
      refuse();
      expect(transport.state).toBe("reconnecting");
      expect(transport.lastError).toEqual(CANNOT_OPEN);
      await jest.advanceTimersByTimeAsync(SLOW_RETRY_MS - 1);
      expect(signals()).toBe(attempts + 1);
      // Due in the background: none.
      foreground = false;
      await jest.advanceTimersByTimeAsync(1);
      expect(signals()).toBe(attempts + 1);
      // Nor while the server lists the host offline.
      foreground = true;
      transport.setListedOnline?.(false);
      await jest.advanceTimersByTimeAsync(SLOW_RETRY_MS);
      expect(signals()).toBe(attempts + 1);
      // Listed online again: at the next look.
      transport.setListedOnline?.(true);
      await jest.advanceTimersByTimeAsync(SLOW_RETRY_MS);
      expect(signals()).toBe(attempts + 2);
      refuse();

      // Retry, as the host's card does it: at once, without waiting.
      const before = connects();
      transport.close();
      const retried = transport.open().catch(() => {});
      expect(signals()).toBe(attempts + 3);
      await jest.advanceTimersByTimeAsync(0);
      expect(connects()).toBe(before + 1);
      expect(transport.state).toBe("connecting");
      transport.close();
      await retried;
    } finally {
      transport.close();
      jest.useRealTimers();
    }
  });

  test("a refused resume rebuilds immediately once, then ordinary refusal tears down", async () => {
    const { transport, signal, bridge } = await readyTransport();
    jest.useFakeTimers();
    try {
      const first = bridge.sent.find((message) => message.type === "connect");
      if (first?.type !== "connect") throw new Error("Missing initial peer.");
      signal.emit({
        type: "rtc.status",
        session_id: first.rtcSessionId,
        status: "connected",
        binding_generation: 1,
      });
      signal.emitState("open");
      expect(signal.sent).toContainEqual(expect.objectContaining({ type: "rtc.resume" }));
      const unavailable = {
        type: "rtc.status",
        session_id: first.rtcSessionId,
        status: "unavailable",
      };
      signal.emit(unavailable);
      expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(2);
      signal.emit(unavailable);
      expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(2);
      expect(bridge.sent.at(-1)).toEqual({ v: 1, type: "signal-frame", frame: unavailable });
      bridge.emit({ v: 1, type: "state", state: "reconnecting" });
      transport.close();
      await jest.advanceTimersByTimeAsync(180_000);
      expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(2);
    } finally {
      transport.close();
      jest.useRealTimers();
    }
  });

  test("a peer on which no channel opens is replaced at the worker's word, and views are told why", async () => {
    const { transport, bridge, signal } = await readyTransport();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errors: unknown[] = [];
    transport.on("error", (error) => errors.push(error));
    const states: string[] = [];
    transport.on("state", (state) => states.push(state));
    try {
      const connects = () =>
        bridge.sent.filter(
          (message): message is Extract<NativeToWorkerMessage, { type: "connect" }> =>
            message.type === "connect",
        );
      const active = connects()[0]?.rtcSessionId ?? "";
      const rebuild = (rtcSessionId: string, rebuilds: number) =>
        bridge.emit({
          v: 1,
          type: "rebuild",
          reason: "channels_unanswered",
          rtcSessionId,
          waitedMs: 10_000,
          probeMs: 20_000,
          rootAnswered: true,
          rootMs: 42,
          rebuilds,
        });
      rebuild(active, 1);
      // A fresh peer on the same signalling socket, closing the old binding.
      expect(connects()).toHaveLength(2);
      expect(connects()[1]).toMatchObject({ forceRebuild: true, closePrevious: true });
      // The signalling socket stays open: it carries the old binding's close
      // and the new offer.
      expect(signal.listeners.size).toBeGreaterThan(0);
      expect(states).toEqual(["connecting"]);
      expect(errors).toEqual([
        {
          code: "channels_unanswered",
          message:
            "The connection stopped opening new terminals and tools. SPAWN D is making a new one.",
          retryable: true,
        },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toBe(
        "SPAWN D: host 00112233-4455-6677-8899-aabbccddeeff: no new channel opens on its " +
          "connection (one waited 10.0 s, two probes 20.0 s, while the root channel answered " +
          "a ping in 42 ms); making a new connection (1 in a row).",
      );

      // Not ready: nothing to replace, and no second peer is stacked on it.
      rebuild(active, 2);
      expect(connects()).toHaveLength(2);
    } finally {
      warn.mockRestore();
      transport.close();
    }
  });

  test("a rebuild the worker asked for about a peer native has since replaced is ignored", async () => {
    const { transport, bridge } = await readyTransport();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errors: unknown[] = [];
    transport.on("error", (error) => errors.push(error));
    try {
      const connects = () => bridge.sent.filter((message) => message.type === "connect");
      // Ready on its current peer; the message names the one before it.
      bridge.emit({
        v: 1,
        type: "rebuild",
        reason: "channels_unanswered",
        rtcSessionId: "a-peer-already-replaced",
        waitedMs: 10_000,
        probeMs: 20_000,
        rootAnswered: true,
        rootMs: 1,
        rebuilds: 1,
      });
      expect(connects()).toHaveLength(1);
      expect(transport.state).toBe("ready");
      expect(errors).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      transport.close();
    }
  });

  test("a peer on which a channel cannot be created is replaced at the worker's word, and says so truly", async () => {
    const { transport, bridge } = await readyTransport();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errors: unknown[] = [];
    transport.on("error", (error) => errors.push(error));
    try {
      const connects = () =>
        bridge.sent.filter(
          (message): message is Extract<NativeToWorkerMessage, { type: "connect" }> =>
            message.type === "connect",
        );
      bridge.emit({
        v: 1,
        type: "rebuild",
        reason: "channel_not_created",
        rtcSessionId: connects()[0]?.rtcSessionId ?? "",
        rebuilds: 1,
      });
      expect(connects()).toHaveLength(2);
      expect(connects()[1]).toMatchObject({ forceRebuild: true, closePrevious: true });
      // What a terminal and the host's card say is as true for this cause.
      expect(errors).toEqual([
        {
          code: "channels_unanswered",
          message:
            "The connection stopped opening new terminals and tools. SPAWN D is making a new one.",
          retryable: true,
        },
      ]);
      expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
        "SPAWN D: host 00112233-4455-6677-8899-aabbccddeeff: no new channel opens on its " +
          "connection (a channel could not be created on it while it was ready); making a new " +
          "connection (1 in a row).",
      ]);
    } finally {
      warn.mockRestore();
      transport.close();
    }
  });

  test("a peer the worker kept while native's session id moved on is still replaced at the worker's word", async () => {
    // Native names a new session in every `connect`; a worker whose peer is
    // connected keeps it and ignores one that does not force a rebuild. A
    // rebuilt peer whose hello came after native's own deadline did just
    // that: native, reconnecting, asked for a new session; the worker kept
    // the connected one; its late hello made native ready on it.
    const ids = jest.mocked(randomBytes);
    let drawn = 0;
    ids.mockImplementation((length: number) => {
      const bytes = new Uint8Array(length);
      new DataView(bytes.buffer).setUint32(0, ++drawn);
      return bytes;
    });
    const bridge = new WiredBridge();
    const signal = new FakeSignal();
    const worker = bundledHostWorker(bridge, signal);
    const transport = createHostTransport({
      hostId: HOST_ID,
      hostIdentityPublicKey: "host-key",
      bridge,
      openSignal: () => signal,
      probeTrustResult: async () => ({ status: "trusted", directlyPinned: true, confirmed: true }),
    });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const connects = () =>
      bridge.sent.filter(
        (message): message is Extract<NativeToWorkerMessage, { type: "connect" }> =>
          message.type === "connect",
      );
    try {
      const opened = transport.open().then(
        () => null,
        (error: unknown) => error,
      );
      await flush();
      signal.emit(HOST_RTC_CONFIG);
      await flush();
      worker.bringUp(connects()[0]?.rtcSessionId ?? "", { hello: true });
      await flush();
      expect(await opened).toBeNull();
      expect(transport.state).toBe("ready");

      jest.useFakeTimers();
      // The first peer is replaced; its successor connects, but its hello
      // waits past native's deadline.
      bridge.emit({
        v: 1,
        type: "rebuild",
        reason: "channels_unanswered",
        rtcSessionId: connects()[0]?.rtcSessionId ?? "",
        waitedMs: 10_000,
        probeMs: 20_000,
        rootAnswered: true,
        rootMs: 1,
        rebuilds: 1,
      });
      await jest.advanceTimersByTimeAsync(0);
      const kept = connects()[1]?.rtcSessionId ?? "";
      const keptPeer = worker.bringUp(kept, { hello: false });
      await jest.advanceTimersByTimeAsync(25_000);
      expect(transport.state).toBe("reconnecting");
      await jest.advanceTimersByTimeAsync(1_000);
      signal.emit(HOST_RTC_CONFIG);
      await jest.advanceTimersByTimeAsync(0);
      expect(connects()).toHaveLength(3);
      expect(connects()[2]).not.toHaveProperty("forceRebuild");
      // The worker kept its connected peer, and that peer's late hello makes
      // native ready on it.
      expect(worker.peers()).toHaveLength(2);
      worker.hello(keptPeer);
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("ready");

      // That peer stops opening channels while its root answers.
      bridge.send({
        v: 1,
        type: "pair-attach",
        attachmentId: "00000000-0000-4000-8000-000000000001",
        sessionId: "11111111-2222-4333-8444-555555555555",
        viewId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(worker.rebuildsAsked()).toBe(1);
      // Native acts on it: the old binding, as the server knows it, is closed
      // and a fresh peer offered.
      expect(connects()).toHaveLength(4);
      expect(connects()[3]).toMatchObject({ forceRebuild: true, closePrevious: true });
      await jest.advanceTimersByTimeAsync(0);
      expect(signal.sent).toContainEqual(
        expect.objectContaining({ type: "rtc.close", session_id: kept }),
      );
      expect(worker.peers()).toHaveLength(3);
    } finally {
      jest.useRealTimers();
      warn.mockRestore();
      transport.close();
      worker.retire();
      ids.mockImplementation((length: number) => new Uint8Array(length));
    }
  });

  test("replacements share one row across new peers: 30 s, then 60 s, and each says how many the row holds", async () => {
    const host = await replacingHost();
    const { asked, attach, connects, worker } = host;
    /** The newest peer comes up ready, and then cannot give anyone a channel. */
    const upAndFull = async () => {
      (await host.up()).cannotCreate = true;
    };
    const at = (index: number) => asked[index]?.at ?? Number.NaN;
    try {
      const first = worker.peers()[0];
      if (first) first.cannotCreate = true;
      await attach();
      expect(asked).toHaveLength(1);
      expect(connects()).toHaveLength(2);
      // The next peer fails the same way inside the row's wait: nothing asked.
      await upAndFull();
      await jest.advanceTimersByTimeAsync(1_000);
      await attach();
      expect(asked).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(at(0) + 30_000 - Date.now());
      await attach();
      expect(asked).toHaveLength(2);
      expect(at(1) - at(0)).toBe(30_000);

      // And the one after it waits twice as long.
      await upAndFull();
      await jest.advanceTimersByTimeAsync(at(1) + 60_000 - Date.now() - 1);
      await attach();
      expect(asked).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);
      await attach();
      expect(asked.map(({ rebuilds }) => rebuilds)).toEqual([1, 2, 3]);
      expect(at(2) - at(1)).toBe(60_000);
      // Native acted on each, at once: native adds no pacing of its own.
      expect(connects()).toHaveLength(4);
      for (const replacement of connects().slice(1))
        expect(replacement).toMatchObject({ forceRebuild: true, closePrevious: true });
      expect(worker.peers()).toHaveLength(4);
    } finally {
      host.retire();
    }
  });

  test("from the third replacement in a row the person is told SPAWN D can't open terminals, past ready, until a channel opens", async () => {
    const host = await replacingHost();
    const { attach, bridge, transport, worker } = host;
    const told: TransportError[] = [];
    transport.on("error", (error) => told.push(error));
    let working = 0;
    transport.on("working", () => {
      working += 1;
    });
    const upAndFull = async () => {
      (await host.up()).cannotCreate = true;
    };
    try {
      const first = worker.peers()[0];
      if (first) first.cannotCreate = true;
      await attach();
      await upAndFull();
      await jest.advanceTimersByTimeAsync(30_000);
      await attach();
      // The first two replacements say what they always said.
      expect(told).toEqual([CHANNELS_UNANSWERED, CHANNELS_UNANSWERED]);
      await upAndFull();
      await jest.advanceTimersByTimeAsync(60_000);
      await attach();
      expect(host.asked.map(({ rebuilds }) => rebuilds)).toEqual([1, 2, 3]);
      expect(told.at(-1)).toEqual(CANNOT_OPEN);

      // The next peer is ready, which is not working: still said.
      const peer = await host.up();
      expect(told.at(-1)).toEqual(CANNOT_OPEN);
      expect(transport.lastError).toEqual(CANNOT_OPEN);
      expect(working).toBe(0);
      // A terminal's channel opens on it, the daemon speaking first: over.
      await attach();
      expect(working).toBe(0);
      const ctl = peer.channels.find((channel) => channel.label.startsWith("spawn.ctl/"));
      ctl?.onmessage?.({ data: '{"event":"ready"}' });
      await jest.advanceTimersByTimeAsync(0);
      expect(working).toBe(1);
      // Later news is plain again.
      bridge.emit({ v: 1, type: "state", state: "reconnecting" });
      expect(transport.lastError).toMatchObject({ code: "connection_lost" });
      expect(working).toBe(1);
    } finally {
      host.retire();
    }
  });

  test("told at the spent budget, the person goes on being told past ready, until the worker says a channel opened on the newest peer", async () => {
    const { transport, signal, bridge } = await readyTransport();
    let working = 0;
    transport.on("working", () => {
      working += 1;
    });
    const connects = () =>
      bridge.sent.filter(
        (message): message is Extract<NativeToWorkerMessage, { type: "connect" }> =>
          message.type === "connect",
      );
    jest.useFakeTimers();
    try {
      // Lost, and every attempt goes unanswered for three minutes.
      bridge.emit({ v: 1, type: "state", state: "reconnecting" });
      await jest.advanceTimersByTimeAsync(181_000);
      expect(transport.state).toBe("reconnecting");
      expect(transport.lastError).toEqual(CANNOT_OPEN);
      // A slow attempt reaches the host.
      await jest.advanceTimersByTimeAsync(SLOW_RETRY_MS);
      expect(transport.state).toBe("signalling");
      signal.emit(HOST_RTC_CONFIG);
      const active = connects().at(-1)?.rtcSessionId ?? "";
      greet(bridge);
      expect(transport.state).toBe("ready");
      expect(transport.lastError).toEqual(CANNOT_OPEN);
      // About another peer than native's newest: nothing.
      bridge.emit({ v: 1, type: "connection-works", rtcSessionId: "an-older-peer" });
      expect(working).toBe(0);
      bridge.emit({ v: 1, type: "connection-works", rtcSessionId: active });
      expect(working).toBe(1);
      bridge.emit({ v: 1, type: "connection-works", rtcSessionId: active });
      expect(working).toBe(1);
    } finally {
      transport.close();
      jest.useRealTimers();
    }
  });

  test("fatal signalling retires the worker and rejects active work without losing the failure", async () => {
    const { bridge, signal, transport } = await readyTransport();
    const pending = transport.request("host.metrics", {});
    const rejected = expect(pending).rejects.toMatchObject({ code: "signal_failed" });
    signal.emitState("failed");
    await rejected;
    expect(transport.state).toBe("failed");
    expect(transport.lastError).toMatchObject({ code: "signal_failed", retryable: false });
    expect(bridge.sent.filter((message) => message.type === "close")).toHaveLength(1);
    expect(bridge.listeners.size).toBe(0);
    expect(signal.listeners.size).toBe(0);
    await expect(transport.open()).rejects.toThrow("failed state");
    transport.close();
  });

  test("trust refusal after peer creation closes the worker and rejects opening", async () => {
    let refuse = (_status: "untrusted") => {};
    const verdict = new Promise<"untrusted">((resolve) => {
      refuse = resolve;
    });
    const bridge = new FakeBridge();
    const signal = new FakeSignal();
    const transport = createHostTransport({
      hostId: HOST_ID,
      hostIdentityPublicKey: "host-key",
      bridge,
      openSignal: () => signal,
      probeTrust: () => verdict,
    });
    const settled = transport.open().catch((error: unknown) => error);
    await flush();
    signal.emit({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      scope_type: "host",
      scope_id: HOST_ID,
      protocol: "spawn.host.ctl",
      protocol_version: 2,
    });
    expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(1);
    refuse("untrusted");
    await expect(settled).resolves.toMatchObject({ code: "device_not_trusted" });
    expect(transport.state).toBe("failed");
    expect(bridge.sent.filter((message) => message.type === "close")).toHaveLength(1);
    transport.close();
  });

  test("pending endorsements cannot deliver a signature after fatal failure", async () => {
    let release = (_edges: readonly CarriedEndorsement[]) => {};
    const edges = new Promise<readonly CarriedEndorsement[]>((resolve) => {
      release = resolve;
    });
    const { bridge, signal, transport } = await readyTransport({
      loadCarriedEndorsements: () => edges,
    });
    bridge.emit({
      v: 1,
      type: "sign-request",
      requestId: "retired-signature",
      transcript: {
        signalKind: "offer",
        sessionId: "11112222-3333-4444-8888-9999aaaabbbb",
        scopeType: "host",
        scopeId: HOST_ID,
        protocolVersion: 2,
        senderRole: "browser",
        intendedPeerIdentityPublicKey: "host-key",
        sdp: "offer",
      },
    });
    signal.emitState("failed");
    release([CARRIED_EDGE]);
    await flush();
    expect(bridge.sent.filter((message) => message.type === "sign-response")).toHaveLength(0);
    expect(transport.state).toBe("failed");
    transport.close();
  });

  test("a refused prepare generation cannot fail an explicit retry", async () => {
    let refuse = (_status: "untrusted") => {};
    const verdict = new Promise<"untrusted">((resolve) => {
      refuse = resolve;
    });
    const probeTrust = jest.fn().mockReturnValueOnce(verdict).mockResolvedValue("trusted");
    const bridge = new FakeBridge();
    const first = new FakeSignal();
    const second = new FakeSignal();
    const openSignal = jest.fn().mockReturnValueOnce(first).mockReturnValue(second);
    const transport = createHostTransport({
      hostId: HOST_ID,
      hostIdentityPublicKey: "host-key",
      bridge,
      openSignal,
      probeTrust,
    });
    const failed = transport.open().catch((error: unknown) => error);
    await flush();
    first.emitState("failed");
    await failed;
    transport.close();
    const retry = transport.open().catch((error: unknown) => error);
    await flush();
    expect(transport.state).toBe("signalling");
    refuse("untrusted");
    await flush();
    expect(transport.state).toBe("signalling");
    expect(second.listeners.size).toBe(1);
    transport.close();
    await retry;
  });

  test("a retired ICE refresh cannot change the replacement worker after retry", async () => {
    const { bridge, signal, transport } = await readyTransport();
    jest.useFakeTimers();
    let retry: Promise<unknown> | undefined;
    try {
      signal.emit({
        type: "rtc.config",
        enabled: true,
        ice_servers: [{ urls: "turn:localhost:3478", username: "1:expired", credential: "test" }],
        scope_type: "host",
        scope_id: HOST_ID,
        protocol: "spawn.host.ctl",
        protocol_version: 2,
      });
      transport.networkChanged?.();
      expect(signal.sent).toContainEqual({ type: "rtc.config.request" });
      signal.emitState("failed");
      transport.close();
      signal.state = "open";
      retry = transport.open().catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(2_001);
      expect(transport.state).toBe("connecting");
      expect(bridge.sent.filter((message) => message.type === "network-changed")).toHaveLength(0);
    } finally {
      transport.close();
      await retry;
      jest.useRealTimers();
    }
  });

  test("rejects active requests as retryable and schedules reconnect after channel loss", async () => {
    const { bridge, transport } = await readyTransport();
    jest.useFakeTimers();
    try {
      const errors: Array<{ code: string; retryable: boolean }> = [];
      transport.on("error", (error) => errors.push(error));
      const pending = transport.request("host.metrics", {});
      bridge.emit({ v: 1, type: "state", state: "reconnecting" });
      await expect(pending).rejects.toMatchObject({ code: "connection_lost" });
      expect(transport.state).toBe("reconnecting");
      expect(errors).toContainEqual({
        code: "connection_lost",
        retryable: true,
        message: expect.any(String),
      });
      transport.close();
    } finally {
      jest.useRealTimers();
    }
  });

  test("passes loaded carried endorsements in the sign response", async () => {
    const loadCarriedEndorsements = jest.fn(async () => [CARRIED_EDGE]);
    const { bridge, transport } = await readyTransport({ loadCarriedEndorsements });

    bridge.emit({
      v: 1,
      type: "sign-request",
      requestId: "sign-with-chain",
      transcript: {
        signalKind: "offer",
        protocolVersion: 2,
        sessionId: "11112222-3333-4444-8888-9999aaaabbbb",
        scopeType: "host",
        scopeId: HOST_ID,
        senderRole: "browser",
        intendedPeerIdentityPublicKey: "host-key",
        sdp: "v=0",
      },
    });
    await flush();

    expect(loadCarriedEndorsements).toHaveBeenCalledTimes(1);
    expect(bridge.sent).toContainEqual({
      v: 1,
      type: "sign-response",
      requestId: "sign-with-chain",
      signature: "signature",
      carriedEndorsements: [CARRIED_EDGE],
    });
    transport.close();
  });

  test("still sends the signature when loading carried endorsements fails", async () => {
    const loadCarriedEndorsements = jest.fn(async () => {
      throw new Error("offline");
    });
    const { bridge, transport } = await readyTransport({ loadCarriedEndorsements });

    bridge.emit({
      v: 1,
      type: "sign-request",
      requestId: "sign-without-chain",
      transcript: {
        signalKind: "offer",
        protocolVersion: 2,
        sessionId: "11112222-3333-4444-8888-9999aaaabbbb",
        scopeType: "host",
        scopeId: HOST_ID,
        senderRole: "browser",
        intendedPeerIdentityPublicKey: "host-key",
        sdp: "v=0",
      },
    });
    await flush();

    const response = bridge.sent.find(
      (message) => message.type === "sign-response" && message.requestId === "sign-without-chain",
    );
    expect(response).toEqual({
      v: 1,
      type: "sign-response",
      requestId: "sign-without-chain",
      signature: "signature",
    });
    expect(response).not.toHaveProperty("carriedEndorsements");
    transport.close();
  });

  test("accepts the bound rtc.config /ws/host actually sends", async () => {
    const bridge = new FakeBridge();
    const signal = new FakeSignal();
    const { transport, settled } = openTransport(bridge, signal);
    await flush();

    // Byte-for-byte the server frame: no `binding_nonce_required` field.
    signal.emit({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      ice_transport_policy: "all",
      scope_type: "host",
      scope_id: HOST_ID,
      protocol: "spawn.host.ctl",
      protocol_version: 2,
    });
    await flush();

    expect(transport.state).toBe("connecting");
    expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(1);
    signal.emit({
      type: "rtc.config",
      enabled: true,
      ice_servers: [{ urls: "stun:refreshed.example" }],
      scope_type: "host",
      scope_id: HOST_ID,
      protocol: "spawn.host.ctl",
      protocol_version: 2,
    });
    expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(1);
    transport.close();
    await settled;
  });

  test("carries the deployment's relay-only policy through to the worker", async () => {
    const bridge = new FakeBridge();
    const signal = new FakeSignal();
    const { transport, settled } = openTransport(bridge, signal);
    await flush();

    signal.emit({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      // A deployment with no direct path on offer says so here. Native used to
      // ignore this field entirely and keep hunting for one.
      ice_transport_policy: "relay",
      scope_type: "host",
      scope_id: HOST_ID,
      protocol: "spawn.host.ctl",
      protocol_version: 2,
    });
    await flush();

    const connect = bridge.sent.find((message) => message.type === "connect");
    expect(connect).toMatchObject({ iceTransportPolicy: "relay" });
    transport.close();
    await settled;
  });

  test("a server that never sends the policy still gets direct paths", async () => {
    const bridge = new FakeBridge();
    const signal = new FakeSignal();
    const { transport, settled } = openTransport(bridge, signal);
    await flush();

    // An older server omits the field; that is not an instruction to relay.
    signal.emit({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      scope_type: "host",
      scope_id: HOST_ID,
      protocol: "spawn.host.ctl",
      protocol_version: 2,
    });
    await flush();

    const connect = bridge.sent.find((message) => message.type === "connect");
    expect(connect).toMatchObject({ iceTransportPolicy: "all" });
    transport.close();
    await settled;
  });

  test("rejects an rtc.config bound to another host", async () => {
    const bridge = new FakeBridge();
    const signal = new FakeSignal();
    const { transport, settled } = openTransport(bridge, signal);
    await flush();

    signal.emit({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      scope_type: "host",
      scope_id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
      protocol: "spawn.host.ctl",
      protocol_version: 2,
    });
    await flush();

    expect(transport.state).toBe("failed");
    expect(bridge.sent.filter((message) => message.type === "connect")).toHaveLength(0);
    expect(await settled).toMatchObject({ code: "rtc_config" });
  });
});

describe("HostTransport waiting five minutes for its next attempt", () => {
  const PINNED = async () => ({
    status: "trusted" as const,
    directlyPinned: true,
    confirmed: true,
  });

  /** A host whose quick attempts went unanswered for three minutes, now
   *  waiting for its next slow attempt, with fake timers on. */
  async function waiting() {
    let foreground = true;
    const ready = await readyTransport({
      isForeground: () => foreground,
      probeTrustResult: PINNED,
    });
    jest.useFakeTimers();
    ready.bridge.emit({ v: 1, type: "state", state: "reconnecting" });
    await jest.advanceTimersByTimeAsync(181_000);
    expect(ready.transport.state).toBe("reconnecting");
    expect(ready.transport.lastError).toEqual(CANNOT_OPEN);
    // Its one timer: the next attempt.
    expect(jest.getTimerCount()).toBe(1);
    return {
      ...ready,
      setForeground(value: boolean) {
        foreground = value;
      },
      /** Nothing happens: still waiting on its one timer. */
      expectStillWaiting(attempts: number) {
        expect(ready.signals()).toBe(attempts);
        expect(ready.transport.state).toBe("reconnecting");
        expect(jest.getTimerCount()).toBe(1);
      },
      /** An attempt began at once, and its connect deadline is its one timer. */
      expectTriedNow(attempts: number) {
        expect(ready.signals()).toBe(attempts + 1);
        expect(ready.transport.state).not.toBe("reconnecting");
        expect(jest.getTimerCount()).toBe(1);
      },
      restore() {
        ready.transport.close();
        jest.useRealTimers();
      },
    };
  }

  test("an approval reconfirmed while waiting tries at once, but not in the background or for a host listed offline", async () => {
    const pins: HostPin[] = [];
    const store = createHostPinStore({
      load: async () => pins,
      save: async (pin) => {
        pins.splice(0, pins.length, pin);
      },
      deleteAccount: async () => {
        pins.length = 0;
      },
    });
    const approval = {
      accountId: "00000000-0000-4000-8000-000000000001",
      serverOrigin: "https://spawn.example",
      hostPublicKey: "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw",
      hostId: HOST_ID,
    };
    await store.approveExact(approval);
    const host = await waiting();
    const reconfirm = async () => {
      await store.approveExact(approval);
      await jest.advanceTimersByTimeAsync(0);
    };
    try {
      const attempts = host.signals();
      host.setForeground(false);
      await reconfirm();
      host.expectStillWaiting(attempts);
      host.setForeground(true);
      host.transport.setListedOnline?.(false);
      await reconfirm();
      host.expectStillWaiting(attempts);
      // Listed online again while in the background: still nothing.
      host.setForeground(false);
      host.transport.setListedOnline?.(true);
      host.expectStillWaiting(attempts);
      host.setForeground(true);
      await reconfirm();
      host.expectTriedNow(attempts);
    } finally {
      host.restore();
    }
  });

  test("a network change while waiting tries at once instead of restarting a peer that is not there", async () => {
    const host = await waiting();
    const restarts = () =>
      host.bridge.sent.filter((message) => message.type === "network-changed").length;
    try {
      const attempts = host.signals();
      host.setForeground(false);
      host.transport.networkChanged?.();
      host.expectStillWaiting(attempts);
      host.setForeground(true);
      host.transport.setListedOnline?.(false);
      host.transport.networkChanged?.();
      host.expectStillWaiting(attempts);
      host.setForeground(false);
      host.transport.setListedOnline?.(true);
      host.setForeground(true);
      host.transport.networkChanged?.();
      host.expectTriedNow(attempts);
      // The worker was never asked to restart a peer it does not hold.
      expect(restarts()).toBe(0);
      expect(host.transport.lastError).toEqual(CANNOT_OPEN);
    } finally {
      host.restore();
    }
  });

  test("a network change while a five-minute attempt is still signalling is left to that attempt", async () => {
    // The bundled worker, so that what it does with a network change is its own.
    const host = await replacingHost();
    const { bridge, signal, transport, connects } = host;
    const told: TransportError[] = [];
    transport.on("error", (error) => told.push(error));
    try {
      // The host ends the peer: the worker drops it, and every attempt after
      // goes unanswered for three minutes.
      signal.emit({
        type: "rtc.status",
        session_id: connects().at(-1)?.rtcSessionId,
        scope_type: "host",
        scope_id: HOST_ID,
        protocol: "spawn.host.ctl",
        protocol_version: 2,
        status: "unavailable",
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("reconnecting");
      await jest.advanceTimersByTimeAsync(181_000);
      expect(transport.lastError).toEqual(CANNOT_OPEN);
      // A five-minute attempt starts; before its offer the network changes.
      await jest.advanceTimersByTimeAsync(SLOW_RETRY_MS);
      expect(transport.state).toBe("signalling");
      const offers = connects().length;
      const before = told.length;
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      // Nothing for the worker to restart, and nothing said: the attempt goes on.
      expect(bridge.sent.filter((message) => message.type === "network-changed")).toHaveLength(0);
      expect(transport.state).toBe("signalling");
      expect(told.slice(before)).toEqual([]);
      signal.emit(HOST_RTC_CONFIG);
      await jest.advanceTimersByTimeAsync(0);
      expect(connects()).toHaveLength(offers + 1);
      expect(transport.state).toBe("connecting");
    } finally {
      host.retire();
    }
  });

  test("a host listed online again tries at once, in the foreground, and the next wait starts from that attempt", async () => {
    const host = await waiting();
    try {
      const attempts = host.signals();
      // Listed online and still online: no change, nothing to do.
      host.transport.setListedOnline?.(true);
      host.expectStillWaiting(attempts);
      host.setForeground(false);
      host.transport.setListedOnline?.(false);
      host.transport.setListedOnline?.(true);
      host.expectStillWaiting(attempts);
      host.setForeground(true);
      host.transport.setListedOnline?.(false);
      host.transport.setListedOnline?.(true);
      host.expectTriedNow(attempts);
      // Refused at once: one timer again, five minutes from now; the one it
      // replaced does not fire as well.
      host.signal.emit(HOST_RTC_CONFIG);
      host.bridge.emit({ v: 1, type: "state", state: "reconnecting" });
      host.expectStillWaiting(attempts + 1);
      await jest.advanceTimersByTimeAsync(SLOW_RETRY_MS - 1);
      host.expectStillWaiting(attempts + 1);
      await jest.advanceTimersByTimeAsync(1);
      expect(host.signals()).toBe(attempts + 2);
    } finally {
      host.restore();
    }
  });
});

describe("HostTransport network change while reconnecting", () => {
  /** The host ends the newest peer: the bundled worker drops it, and native
   *  waits for its next quick attempt. */
  async function peerEnded(host: Awaited<ReturnType<typeof replacingHost>>) {
    host.signal.emit({
      type: "rtc.status",
      session_id: host.connects().at(-1)?.rtcSessionId,
      scope_type: "host",
      scope_id: HOST_ID,
      protocol: "spawn.host.ctl",
      protocol_version: 2,
      status: "unavailable",
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(host.transport.state).toBe("reconnecting");
  }

  /** Native and the bundled worker, with what native ever asked the worker to
   *  restart, and everything the person was told. */
  async function watched(options: { isForeground?: () => boolean } = {}) {
    const host = await replacingHost(options);
    const told: TransportError[] = [];
    host.transport.on("error", (error) => told.push(error));
    return {
      ...host,
      told,
      restarts: () => host.bridge.sent.filter((message) => message.type === "network-changed"),
    };
  }

  test("a network change while waiting for a quick attempt tries at once, only in the foreground for a host listed online, and never reaches the worker", async () => {
    // The bundled worker, so that what it would do with a network change is its own.
    let foreground = true;
    const host = await watched({ isForeground: () => foreground });
    const { transport } = host;
    try {
      await peerEnded(host);
      const attempts = host.signals();
      const before = host.told.length;
      // In the background the wait stands, and the worker is not asked.
      foreground = false;
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("reconnecting");
      // Nor for a host the server lists as offline.
      foreground = true;
      transport.setListedOnline?.(false);
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("reconnecting");
      expect(host.signals()).toBe(attempts);
      expect(host.restarts()).toHaveLength(0);
      // In the foreground, listed online: the next attempt is made now.
      transport.setListedOnline?.(true);
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(host.restarts()).toHaveLength(0);
      expect(host.signals()).toBe(attempts + 1);
      expect(transport.state).toBe("signalling");
      // Nothing is said: no internal text about a peer the worker never held.
      expect(host.told.slice(before)).toEqual([]);
      expect(transport.lastError?.message).not.toMatch(/RTCPeerConnection/);
      // The attempt goes on as any other.
      host.signal.emit(HOST_RTC_CONFIG);
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("connecting");
      await host.up();
      expect(host.told.slice(before)).toEqual([]);
    } finally {
      host.retire();
    }
  });

  test("a network change makes at most one early attempt every 30 seconds", async () => {
    const host = await watched();
    const { transport } = host;
    try {
      await peerEnded(host);
      const attempts = host.signals();
      const early = Date.now();
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(host.signals()).toBe(attempts + 1);
      // That attempt is refused at once, and native waits for its next one.
      host.signal.emit(HOST_RTC_CONFIG);
      await jest.advanceTimersByTimeAsync(0);
      await peerEnded(host);
      // Five seconds after the early attempt, with that wait still standing
      // (the clock moves, no timer runs): the network changes again.
      jest.setSystemTime(early + 5_000);
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(host.signals()).toBe(attempts + 1);
      expect(transport.state).toBe("reconnecting");
      expect(host.restarts()).toHaveLength(0);
      // Thirty-one seconds after it, a network change makes one again.
      jest.setSystemTime(early + 31_000);
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(host.signals()).toBe(attempts + 2);
      expect(transport.state).toBe("signalling");
      expect(host.restarts()).toHaveLength(0);
      expect(transport.lastError?.message).not.toMatch(/RTCPeerConnection/);
    } finally {
      host.retire();
    }
  });

  test("a network change while a quick attempt is signalling ends it, and a fresh socket opens about a second later, with nothing sent to the worker", async () => {
    // The attempt's socket may be on the network that went away, and nothing
    // else would end the attempt before its 25-second connect limit.
    const host = await watched();
    const { transport } = host;
    try {
      await peerEnded(host);
      // The waiting attempt starts on its own timer (backoff attempt 0).
      await jest.advanceTimersByTimeAsync(1_000);
      expect(transport.state).toBe("signalling");
      const attempts = host.signals();
      const before = host.told.length;
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("reconnecting");
      expect(host.restarts()).toHaveLength(0);
      // The plain loss, never the worker's words about a peer it does not hold.
      expect(host.told.slice(before)).toEqual([
        {
          code: "connection_lost",
          message: "The host connection was lost. Retry the request when it reconnects.",
          retryable: true,
        },
      ]);
      // Backoff attempt 1: 0.7 to 1.3 seconds, then one fresh socket.
      await jest.advanceTimersByTimeAsync(650);
      expect(host.signals()).toBe(attempts);
      await jest.advanceTimersByTimeAsync(700);
      expect(host.signals()).toBe(attempts + 1);
      expect(transport.state).toBe("signalling");
      // The fresh attempt ends at its own 25-second limit (25.7 to 26.3 s
      // after the change), not the ended attempt's (24.35 to 24.65 s).
      await jest.advanceTimersByTimeAsync(23_800);
      expect(transport.state).toBe("signalling");
      expect(host.signals()).toBe(attempts + 1);
      await jest.advanceTimersByTimeAsync(1_200);
      expect(transport.state).toBe("reconnecting");
      expect(host.restarts()).toHaveLength(0);
    } finally {
      host.retire();
    }
  });

  test("a network change while the first attempt is signalling ends it, and a fresh socket opens half a second later, with nothing sent to the worker", async () => {
    const bridge = new WiredBridge();
    const signal = new FakeSignal();
    const worker = bundledHostWorker(bridge, signal);
    let signals = 0;
    const transport = createHostTransport({
      hostId: HOST_ID,
      hostIdentityPublicKey: "host-key",
      bridge,
      openSignal: () => {
        signals += 1;
        return signal;
      },
      probeTrustResult: async () => ({ status: "trusted", directlyPinned: true, confirmed: true }),
    });
    const told: TransportError[] = [];
    transport.on("error", (error) => told.push(error));
    try {
      const opened = transport.open().then(
        () => null,
        (error: unknown) => error,
      );
      await flush();
      jest.useFakeTimers();
      expect(transport.state).toBe("signalling");
      expect(signals).toBe(1);
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("reconnecting");
      expect(bridge.sent.filter((message) => message.type === "network-changed")).toHaveLength(0);
      expect(told.map((error) => error.code)).toEqual(["connection_lost"]);
      // Backoff attempt 0: 0.35 to 0.65 seconds, then one fresh socket.
      await jest.advanceTimersByTimeAsync(300);
      expect(signals).toBe(1);
      await jest.advanceTimersByTimeAsync(400);
      expect(signals).toBe(2);
      expect(transport.state).toBe("signalling");
      signal.emit(HOST_RTC_CONFIG);
      await jest.advanceTimersByTimeAsync(0);
      const connect = bridge.sent.filter((message) => message.type === "connect").at(-1);
      worker.bringUp(connect?.type === "connect" ? connect.rtcSessionId : "", { hello: true });
      await jest.advanceTimersByTimeAsync(0);
      expect(transport.state).toBe("ready");
      expect(await opened).toBeNull();
      expect(told.map((error) => error.code)).toEqual(["connection_lost"]);
    } finally {
      jest.useRealTimers();
      transport.close();
      worker.retire();
    }
  });

  test("a network change before the connection is opened, its worker document still loading, changes nothing", async () => {
    const bridge = Object.assign(new FakeBridge(), {
      whenReady: () => new Promise<void>(() => {}),
    });
    const signal = new FakeSignal();
    let signals = 0;
    const transport = createHostTransport({
      hostId: HOST_ID,
      hostIdentityPublicKey: "host-key",
      bridge,
      openSignal: () => {
        signals += 1;
        return signal;
      },
    });
    const told: TransportError[] = [];
    transport.on("error", (error) => told.push(error));
    try {
      transport.prepare?.();
      await flush();
      expect(transport.state).toBe("signalling");
      transport.networkChanged?.();
      await flush();
      expect(transport.state).toBe("signalling");
      expect(signals).toBe(1);
      expect(told).toEqual([]);
      expect(bridge.sent).toEqual([]);
    } finally {
      transport.close();
    }
  });

  test("a network change on a connected peer still asks the worker for an ICE restart", async () => {
    const host = await watched();
    const { bridge, transport } = host;
    try {
      const attempts = host.signals();
      let signs = 0;
      bridge.onMessage((message) => {
        if (message.type === "sign-request") signs += 1;
      });
      transport.networkChanged?.();
      await jest.advanceTimersByTimeAsync(0);
      expect(host.restarts()).toHaveLength(1);
      // The worker offers again on the peer it holds: a restart, not a new attempt.
      expect(signs).toBe(1);
      expect(host.signals()).toBe(attempts);
      expect(transport.state).toBe("ready");
      expect(host.told).toEqual([]);
    } finally {
      host.retire();
    }
  });
});

describe("HostTransport rtc.status codes", () => {
  const PINNED = async () => ({
    status: "trusted" as const,
    directlyPinned: true,
    confirmed: true,
  });

  /** A ready host whose connection is then lost, native's first reconnect
   *  attempt offering a fresh peer, with fake timers on. */
  async function lostAndRetrying() {
    const loadCarriedEndorsements = jest.fn(async () => [CARRIED_EDGE]);
    const invalidate = jest.spyOn(deviceTrust, "invalidateDeviceHostTrust");
    const ready = await readyTransport({ loadCarriedEndorsements, probeTrustResult: PINNED });
    const told: TransportError[] = [];
    ready.transport.on("error", (error) => told.push(error));
    jest.useFakeTimers();
    ready.bridge.emit({ v: 1, type: "state", state: "reconnecting" });
    await jest.advanceTimersByTimeAsync(650);
    ready.signal.emit(HOST_RTC_CONFIG);
    expect(ready.transport.state).toBe("connecting");
    return {
      ...ready,
      told,
      loadCarriedEndorsements,
      invalidate,
      connects: () => ready.bridge.sent.filter((message) => message.type === "connect").length,
      restore() {
        invalidate.mockRestore();
        ready.transport.close();
        jest.useRealTimers();
      },
    };
  }

  test.each(["failed", "unavailable"])(
    "capacity with %s is no room: its own sentence, the usual backoff, no refusal and no replacement",
    async (status) => {
      const host = await lostAndRetrying();
      const { transport, signal, bridge, told, signals } = host;
      try {
        const offers = host.connects();
        const attempts = signals();
        const before = told.length;
        answerOffer(signal, bridge, status, "capacity");
        expect(transport.state).toBe("reconnecting");
        // Said in so many words, and nothing else said meanwhile.
        expect(told.slice(before)).toEqual([NO_ROOM, NO_ROOM]);
        expect(transport.lastError).toEqual(NO_ROOM);
        // Not a refusal: this device's standing with the host is not doubted.
        expect(host.invalidate).not.toHaveBeenCalled();
        // Nothing replaced at once; the next attempt waits the backoff it
        // would after `unavailable` (the second attempt: 1 s, jittered).
        expect(host.connects()).toBe(offers);
        await jest.advanceTimersByTimeAsync(699);
        expect(signals()).toBe(attempts);
        await jest.advanceTimersByTimeAsync(602);
        expect(signals()).toBe(attempts + 1);
        signal.emit(HOST_RTC_CONFIG);
        await jest.advanceTimersByTimeAsync(0);
        expect(host.connects()).toBe(offers + 1);
        // Its offer carries no endorsement edges: nothing was refused.
        expect(host.loadCarriedEndorsements).not.toHaveBeenCalled();
        expect(told.map(({ code }) => code)).not.toContain(deviceTrust.DEVICE_NOT_TRUSTED_CODE);
      } finally {
        host.restore();
      }
    },
  );

  test.each([
    ["no room", "capacity", NO_ROOM],
    ["unavailable", undefined, CANNOT_OPEN],
  ] as const)(
    "%s spends the three quick minutes at the same pace, then is tried every five minutes",
    async (_name, code, saidAfter) => {
      const host = await lostAndRetrying();
      const { transport, signal, bridge, signals } = host;
      /** The host answers each offer at once, for `ms`. */
      const answerFor = async (ms: number) => {
        for (let elapsed = 0; elapsed < ms; elapsed += 5_000) {
          if (transport.state === "signalling") signal.emit(HOST_RTC_CONFIG);
          if (transport.state === "connecting")
            answerOffer(signal, bridge, code ? "failed" : "unavailable", code);
          await jest.advanceTimersByTimeAsync(5_000);
        }
      };
      try {
        // Inside the three minutes, quick attempts to the end: attempts are at
        // most 44 s apart (a 39 s backoff, answered within 5 s), so one comes
        // between 130 s and 175 s.
        await answerFor(130_000);
        const quick = signals();
        await answerFor(45_000);
        expect(signals()).toBeGreaterThan(quick);
        // Past them, one attempt five minutes on, and the person told why.
        await answerFor(10_000);
        const slow = signals();
        expect(transport.state).toBe("reconnecting");
        expect(transport.lastError).toEqual(saidAfter);
        await jest.advanceTimersByTimeAsync(SLOW_RETRY_MS - 15_000);
        expect(signals()).toBe(slow);
        await jest.advanceTimersByTimeAsync(15_000);
        expect(signals()).toBe(slow + 1);
      } finally {
        host.restore();
      }
    },
  );

  test("a first connection the host has no room for keeps trying, saying so, rather than failing as if unapproved", async () => {
    const bridge = new FakeBridge();
    const signal = new FakeSignal();
    let signals = 0;
    const transport = createHostTransport({
      hostId: HOST_ID,
      hostIdentityPublicKey: "host-key",
      bridge,
      openSignal: () => {
        signals += 1;
        return signal;
      },
      probeTrustResult: PINNED,
    });
    const settled = transport.open().then(
      () => null,
      (error: unknown) => error,
    );
    jest.useFakeTimers();
    try {
      await jest.advanceTimersByTimeAsync(0);
      for (let elapsed = 0; elapsed < 30_000; elapsed += 1_000) {
        if (transport.state === "signalling") signal.emit(HOST_RTC_CONFIG);
        if (transport.state === "connecting") answerOffer(signal, bridge, "failed", "capacity");
        await jest.advanceTimersByTimeAsync(1_000);
      }
      expect(transport.state).toBe("reconnecting");
      expect(transport.lastError).toEqual(NO_ROOM);
      const before = signals;
      await jest.advanceTimersByTimeAsync(SLOW_RETRY_MS);
      expect(signals).toBe(before + 1);
    } finally {
      transport.close();
      await settled;
      jest.useRealTimers();
    }
  });

  test("host_offline is unavailable whatever the status: no refusal, and a resume it answers gets a fresh peer at once", async () => {
    const host = await lostAndRetrying();
    const { transport, signal, bridge, told } = host;
    try {
      answerOffer(signal, bridge, "failed", "host_offline");
      expect(host.invalidate).not.toHaveBeenCalled();
      expect(told).toContainEqual(
        expect.objectContaining({ message: "RTC failed closed before the session retired." }),
      );
      expect(transport.lastError).toMatchObject({ code: "connection_lost" });
    } finally {
      host.restore();
    }

    const {
      transport: resumed,
      signal: resumeSignal,
      bridge: resumeBridge,
    } = await readyTransport();
    jest.useFakeTimers();
    try {
      const first = resumeBridge.sent.find((message) => message.type === "connect");
      if (first?.type !== "connect") throw new Error("Missing initial peer.");
      resumeSignal.emit({
        type: "rtc.status",
        session_id: first.rtcSessionId,
        status: "connected",
        binding_generation: 1,
      });
      resumeSignal.emitState("open");
      expect(resumeSignal.sent).toContainEqual(expect.objectContaining({ type: "rtc.resume" }));
      resumeSignal.emit({
        type: "rtc.status",
        session_id: first.rtcSessionId,
        status: "failed",
        code: "host_offline",
      });
      expect(resumeBridge.sent.filter((message) => message.type === "connect")).toHaveLength(2);
    } finally {
      resumed.close();
      jest.useRealTimers();
    }
  });

  test.each([
    ["no code", undefined],
    ["not_approved", "not_approved"],
    ["another code on the list", "never_connected"],
    ["a code this phone does not know", "a_code_from_later"],
  ])("failed with %s is a refusal, as before", async (_name, code) => {
    const host = await lostAndRetrying();
    const { transport, signal, bridge, told, signals } = host;
    try {
      const attempts = signals();
      answerOffer(signal, bridge, "failed", code);
      expect(host.invalidate).toHaveBeenCalledTimes(1);
      expect(told).toContainEqual(
        expect.objectContaining({ message: "RTC failed closed before the session retired." }),
      );
      expect(transport.lastError).toMatchObject({ code: "connection_lost" });
      await jest.advanceTimersByTimeAsync(1_301);
      expect(signals()).toBe(attempts + 1);
      // The next offer carries this device's endorsement edges.
      expect(host.loadCarriedEndorsements).toHaveBeenCalled();
    } finally {
      host.restore();
    }
  });
});

describe("HostTransport capabilities", () => {
  test("exposes supported operations and correlates unary requests", async () => {
    const { bridge, transport } = await readyTransport();
    expect(transport.capabilities?.limits.chunkBytes).toBe(HOST_STREAM_CHUNK_BYTES);
    expect(transport.hasCapability("fs.read")).toBe(true);

    const pending = transport.request<{ home_dir: string }>("fs.home");
    const request = await waitForRequest(bridge, "fs.home");
    respond(bridge, request, { home_dir: "/Users/me" });
    await expect(pending).resolves.toEqual({ home_dir: "/Users/me" });
    transport.close();
  });

  test("rejects an unsupported streamed operation before dispatch", async () => {
    const { bridge, transport } = await readyTransport({ capabilities: ["fs.list"] });
    await expect(transport.readFile("~/notes.txt")).rejects.toMatchObject({
      code: "unsupported_operation",
    });
    expect(hostRequests(bridge, "fs.read")).toHaveLength(0);
    transport.close();
  });

  test("refuses shared root readiness without the session transport capability", async () => {
    await expect(readyTransport({ omitCapabilities: true })).rejects.toMatchObject({
      code: "daemon_update_required",
    });
  });
});

describe("HostTransport conversation inspection", () => {
  const sessionId = "33333333-3333-4333-8333-333333333333";

  test("asks about one window where the host offers conv.v1", async () => {
    const { bridge, transport } = await readyTransport({ capabilities: ["fs.list", "conv.v1"] });
    const pending = transport.inspectConversation(sessionId);
    const request = await waitForRequest(bridge, "conv.inspect");
    expect(request.payload).toEqual({ session_id: sessionId });
    const result = {
      agent: "claude-code",
      conversation_id: "4e0b4642-0972-40ac-9a18-61d542276b76",
      state: "running",
      cli_version: "2.1.288",
      live_elsewhere: false,
      fresh: false,
      shared_server: false,
      source: "registry",
    };
    respond(bridge, request, result);
    await expect(pending).resolves.toEqual(result);
    transport.close();
  });

  test("a host without conv.v1 is not asked", async () => {
    const { bridge, transport } = await readyTransport({ capabilities: ["fs.list"] });
    await expect(transport.inspectConversation(sessionId)).rejects.toMatchObject({
      code: "unsupported_operation",
    });
    await expect(transport.codexNoDaemon(sessionId)).rejects.toMatchObject({
      code: "unsupported_operation",
    });
    expect(hostRequests(bridge, "conv.inspect")).toHaveLength(0);
    expect(hostRequests(bridge, "conv.launch")).toHaveLength(0);
    transport.close();
  });

  test("asks whether the window's Codex accepts --no-daemon, and reads only a yes, no or unknown", async () => {
    const { bridge, transport } = await readyTransport({ capabilities: ["fs.list", "conv.v1"] });
    const asked = async (count: number) => {
      while (hostRequests(bridge, "conv.launch").length < count) await flush();
      return hostRequests(bridge, "conv.launch")[count - 1];
    };
    let count = 0;
    for (const answer of [true, false, null]) {
      const pending = transport.codexNoDaemon(sessionId);
      const request = await asked(++count);
      expect(request?.payload).toEqual({ session_id: sessionId });
      if (request) respond(bridge, request, { codex_no_daemon: answer });
      await expect(pending).resolves.toBe(answer);
    }
    const malformed = transport.codexNoDaemon(sessionId);
    const request = await asked(++count);
    if (request) respond(bridge, request, { codex_no_daemon: "yes" });
    await expect(malformed).rejects.toMatchObject({ code: "invalid_response" });
    transport.close();
  });
});

describe("HostTransport verified reads", () => {
  test("delivers exact 8 KiB chunks, verifies SHA-256, and acknowledges pulls", async () => {
    const bytes = Uint8Array.from({ length: HOST_STREAM_CHUNK_BYTES + 1 }, (_, index) => index);
    const { bridge, transport } = await readyTransport();
    const read = await beginRead(bridge, transport, bytes);
    const reader = read.stream.getReader();

    const firstPending = reader.read();
    bridge.stream({
      version: 1,
      type: "stream.chunk",
      stream_id: read.streamId,
      sequence: 0,
      bytes_b64: encodeBridgeBytes(bytes.subarray(0, HOST_STREAM_CHUNK_BYTES)),
    });
    await expect(firstPending).resolves.toEqual({
      done: false,
      value: bytes.subarray(0, HOST_STREAM_CHUNK_BYTES),
    });

    const secondPending = reader.read();
    bridge.stream({
      version: 1,
      type: "stream.chunk",
      stream_id: read.streamId,
      sequence: 1,
      bytes_b64: encodeBridgeBytes(bytes.subarray(HOST_STREAM_CHUNK_BYTES)),
    });
    await expect(secondPending).resolves.toEqual({
      done: false,
      value: bytes.subarray(HOST_STREAM_CHUNK_BYTES),
    });
    await flush();
    bridge.stream({
      version: 1,
      type: "stream.end",
      stream_id: read.streamId,
      length: bytes.byteLength,
      sha256: digest(bytes),
    });
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
    expect(hostRequests(bridge, "$host.stream.ack").map((item) => item.payload)).toEqual([
      { stream_id: "read-stream", sequence: 1 },
      { stream_id: "read-stream", sequence: 2 },
    ]);
    transport.close();
  });

  test("rejects a corrupted chunk when the final digest is verified", async () => {
    const expected = Uint8Array.of(1, 2, 3);
    const { bridge, transport } = await readyTransport();
    const read = await beginRead(bridge, transport, expected);
    const reader = read.stream.getReader();
    const first = reader.read();
    bridge.stream({
      version: 1,
      type: "stream.chunk",
      stream_id: read.streamId,
      sequence: 0,
      bytes_b64: encodeBridgeBytes(Uint8Array.of(1, 2, 4)),
    });
    await first;
    bridge.stream({
      version: 1,
      type: "stream.end",
      stream_id: read.streamId,
      length: expected.byteLength,
      sha256: digest(expected),
    });
    await expect(reader.read()).rejects.toMatchObject({ code: "hash_mismatch" });
    transport.close();
  });

  test("cancels mid-stream and authorizes only the bounded late window", async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const { bridge, transport } = await readyTransport();
    const read = await beginRead(bridge, transport, bytes);
    const reader = read.stream.getReader();
    await reader.cancel("leave preview");
    expect(hostRequests(bridge, "$host.stream.cancel")).toHaveLength(1);
    transport.close();
  });

  test("enforces the inactivity timeout and 512 MiB ceiling", async () => {
    const { bridge, transport } = await readyTransport({ streamTimeoutMs: 5 });
    const read = await beginRead(bridge, transport, Uint8Array.of(1));
    await expect(read.stream.getReader().read()).rejects.toMatchObject({ code: "stream_timeout" });

    const oversized = transport.readFile("~/huge.bin");
    const request = await waitForRequest(bridge, "fs.read");
    respond(bridge, request, {
      stream_id: "huge",
      path: "/Users/me/huge.bin",
      name: "huge.bin",
      length: HOST_FILE_MAX_BYTES + 1,
      sha256: "0".repeat(64),
    });
    await expect(oversized).rejects.toMatchObject({ code: "file_too_large" });
    transport.close();
  });
});

describe("HostTransport streamed writes", () => {
  test("writes exact 8 KiB chunks and completes only after atomic commit", async () => {
    const bytes = Uint8Array.from({ length: HOST_STREAM_CHUNK_BYTES + 1 }, (_, index) => index);
    const phases: string[] = [];
    const { bridge, transport } = await readyTransport();
    const pending = transport.writeStream(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      {
        dir: "/Users/me",
        name: "upload.bin",
        length: bytes.byteLength,
        sha256: digest(bytes),
      },
      { onProgress: (progress) => phases.push(progress.phase) },
    );
    respond(bridge, await waitForRequest(bridge, "fs.write.begin"), {
      stream_id: "write-stream",
    });
    await waitForRequest(bridge, "$host.stream.end");
    const chunks = hostRequests(bridge, "$host.stream.chunk");
    expect(
      chunks.map((item) => {
        const payload = item.payload as Readonly<Record<string, unknown>>;
        return decodeBridgeBytes(String(payload["bytes_b64"])).length;
      }),
    ).toEqual([HOST_STREAM_CHUNK_BYTES, 1]);
    expect(phases).toContain("outcome_unknown");
    bridge.stream({
      version: 1,
      type: "stream.committed",
      stream_id: "write-stream",
      path: "/Users/me/upload.bin",
    });
    await expect(pending).resolves.toEqual({
      path: "/Users/me/upload.bin",
      length: bytes.byteLength,
      sha256: digest(bytes),
    });
    expect(phases.at(-1)).toBe("complete");
    transport.close();
  });

  test("waits for each worker acknowledgement to bound backpressure", async () => {
    const bytes = new Uint8Array(HOST_STREAM_CHUNK_BYTES * 2);
    const { bridge, transport } = await readyTransport();
    bridge.autoAcknowledgeCommands = false;
    const pending = transport.writeStream(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { dir: "/tmp", name: "two.bin", length: bytes.length, sha256: digest(bytes) },
    );
    respond(bridge, await waitForRequest(bridge, "fs.write.begin"), { stream_id: "bounded" });
    const first = await waitForRequest(bridge, "$host.stream.chunk");
    expect(hostRequests(bridge, "$host.stream.chunk")).toHaveLength(1);
    bridge.acknowledge(first);
    const second = (await (async () => {
      for (;;) {
        const chunks = hostRequests(bridge, "$host.stream.chunk");
        if (chunks.length === 2) return chunks[1];
        await flush();
      }
    })()) as Extract<NativeToWorkerMessage, { type: "host-request" }>;
    bridge.acknowledge(second);
    const end = await waitForRequest(bridge, "$host.stream.end");
    bridge.acknowledge(end);
    bridge.stream({
      version: 1,
      type: "stream.committed",
      stream_id: "bounded",
      path: "/tmp/two.bin",
    });
    await pending;
    transport.close();
  });

  test("cancellation before final dispatch sends cancel and never publishes an end frame", async () => {
    const controller = new AbortController();
    const bytes = new Uint8Array(HOST_STREAM_CHUNK_BYTES * 2);
    const { bridge, transport } = await readyTransport({ streamTimeoutMs: 50 });
    bridge.autoAcknowledgeCommands = false;
    const pending = transport.writeStream(
      new ReadableStream({
        start(streamController) {
          streamController.enqueue(bytes);
        },
      }),
      { dir: "/tmp", name: "partial.bin", length: bytes.length, sha256: digest(bytes) },
      { signal: controller.signal },
    );
    respond(bridge, await waitForRequest(bridge, "fs.write.begin"), { stream_id: "partial" });
    await waitForRequest(bridge, "$host.stream.chunk");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(hostRequests(bridge, "$host.stream.cancel")).toHaveLength(1);
    expect(hostRequests(bridge, "$host.stream.end")).toHaveLength(0);
    transport.close();
  });

  test("reports outcome_unknown after final dispatch times out", async () => {
    const bytes = Uint8Array.of(7);
    const { bridge, transport } = await readyTransport({ streamTimeoutMs: 5 });
    const pending = transport.writeStream(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { dir: "/tmp", name: "maybe.bin", length: 1, sha256: digest(bytes) },
    );
    // Observe rejection before yielding: the deliberately short timeout may
    // expire while a loaded runner is still polling for the final frame.
    const outcome = expect(pending).rejects.toMatchObject({ code: "outcome_unknown" });
    respond(bridge, await waitForRequest(bridge, "fs.write.begin"), { stream_id: "maybe" });
    await waitForRequest(bridge, "$host.stream.end");
    await outcome;
    transport.close();
  });

  test("rejects digest changes and the hard 512 MiB ceiling before final dispatch", async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const { bridge, transport } = await readyTransport();
    const mismatch = transport.writeStream(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { dir: "/tmp", name: "bad.bin", length: 3, sha256: "0".repeat(64) },
    );
    respond(bridge, await waitForRequest(bridge, "fs.write.begin"), { stream_id: "bad" });
    await expect(mismatch).rejects.toMatchObject({ code: "hash_mismatch" });
    expect(hostRequests(bridge, "$host.stream.end")).toHaveLength(0);

    await expect(
      transport.writeStream(new ReadableStream(), {
        dir: "/tmp",
        name: "huge.bin",
        length: HOST_FILE_MAX_BYTES + 1,
        sha256: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "file_too_large" });
    transport.close();
  });
});
