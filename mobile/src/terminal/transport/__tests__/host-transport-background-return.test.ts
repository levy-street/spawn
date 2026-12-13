/**
 * The phone's host connection coming back from the background, and dropping
 * after it. Real pieces: host-transport.ts, host-signal.ts (HostSignalChannel),
 * socket.ts (ReconnectingSocket, whose send() throws until the socket is open),
 * the connection store. Faked: the WebView worker (a bridge that records what
 * native sends and lets the test speak for the worker), the WebSocket, auth.
 */
jest.mock("@/terminal/transport/daemon-trust", () => ({
  verifyDaemonHost: jest.fn(async () => {}),
}));
jest.mock("@/terminal/transport/signed-signalling", () => ({
  browserIdentityWire: jest.fn(async () => "browser-key"),
  signWorkerRequest: jest.fn(async () => "signature"),
  verifyAnswerFrame: jest.fn((value: unknown) => value),
}));
jest.mock("@/lib/crypto/bootstrap", () => ({
  ...jest.requireActual("@/lib/crypto/bootstrap"),
  randomBytes: jest.fn((length: number) => new Uint8Array(length)),
}));
jest.mock("@/data/api/socket-urls", () => ({
  buildHostSocketUrl: jest.fn(
    async (hostId: string) => `wss://spawn.test/ws/host?host_id=${hostId}`,
  ),
  buildBrowserSocketUrl: jest.fn(
    async (id: string) => `wss://spawn.test/ws/browser?session_id=${id}`,
  ),
}));
jest.mock("@/data/api/auth-token", () => ({
  authToken: {
    snapshot: jest.fn(async () => ({
      baseUrl: "https://spawn.test",
      token: "secret",
      revision: 0,
      identity: 0,
    })),
  },
}));

import { openHostSignal } from "@/data/realtime/host-signal";
import { useConnectionStore } from "@/data/stores/connection";
import type { NativeToWorkerMessage, WorkerToNativeMessage } from "@/terminal/transport/bridge";
import { createHostTransport } from "@/terminal/transport/host-transport";
import type { WorkerEndpoint } from "@/terminal/transport/types";

const HOST_ID = "00112233-4455-6677-8899-aabbccddeeff";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly protocol: string;
  readyState = 0;
  sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  constructor(_url: string, protocol: string) {
    this.protocol = protocol;
    FakeWebSocket.instances.push(this);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  message(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

/** Stands in for the hidden host-worker WebView. */
class FakeWorker implements WorkerEndpoint {
  readonly sent: NativeToWorkerMessage[] = [];
  readonly listeners = new Set<(message: WorkerToNativeMessage) => void>();
  /** Offer the moment native asks for a peer, as worker-transport.js does. */
  offersAtOnce = false;
  send(message: NativeToWorkerMessage): void {
    this.sent.push(message);
    if (this.offersAtOnce && message.type === "connect")
      void Promise.resolve().then(() => this.offer());
  }
  onMessage(listener: (message: WorkerToNativeMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(message: WorkerToNativeMessage): void {
    for (const listener of this.listeners) listener(message);
  }
  count(type: string): number {
    return this.sent.filter((message) => message.type === type).length;
  }
  lastConnectSession(): string {
    const connect = [...this.sent].reverse().find((message) => message.type === "connect");
    return (connect as { rtcSessionId: string }).rtcSessionId;
  }
  /** The worker's signed offer for the newest `connect`, as worker-transport.js emits it. */
  offer(): void {
    this.emit({
      v: 1,
      type: "signal-frame",
      frame: { type: "rtc.offer", session_id: this.lastConnectSession(), signed_envelope: "{}" },
    } as WorkerToNativeMessage);
  }
  state(state: "connecting" | "ready"): void {
    this.emit({ v: 1, type: "state", state } as WorkerToNativeMessage);
  }
  /** The daemon answered and its hello arrived on the root channel. */
  ready(): void {
    this.emit({
      v: 1,
      type: "host-response",
      requestId: "$host.hello",
      ok: true,
      result: {
        version: 1,
        type: "hello",
        protocol: "spawn.host.ctl",
        capabilities: ["session.transport.v1"],
        limits: {
          frame_bytes: 16 * 1024,
          chunk_bytes: 64 * 1024,
          file_bytes: 1024 * 1024,
          range_bytes: 1024 * 1024,
          preview_bytes: 1024 * 1024,
          preview_pixels: [128],
        },
      },
    } as WorkerToNativeMessage);
    this.state("ready");
  }
}

const RTC_CONFIG = {
  type: "rtc.config",
  enabled: true,
  ice_servers: [],
  scope_type: "host",
  scope_id: HOST_ID,
  protocol: "spawn.host.ctl",
  protocol_version: 2,
};

const tick = () => jest.advanceTimersByTimeAsync(0);
const offersOn = (socket: FakeWebSocket | undefined) =>
  (socket?.sent ?? []).filter((raw) => raw.includes('"rtc.offer"')).length;
const sockets = () => FakeWebSocket.instances.length;

const OriginalWebSocket = globalThis.WebSocket;

async function connectedHost() {
  const worker = new FakeWorker();
  const transport = createHostTransport({
    hostId: HOST_ID,
    hostIdentityPublicKey: "host-key",
    bridge: worker,
    // The real default `openSignal` (HostSignalChannel over ReconnectingSocket).
    probeTrustResult: async () => ({ status: "trusted", directlyPinned: true, confirmed: true }),
    loadCarriedEndorsements: async () => [],
    isForeground: () => true,
  });
  const opening = transport.open();
  await tick();
  const first = FakeWebSocket.instances.at(-1);
  first?.open();
  first?.message(RTC_CONFIG);
  await tick();
  worker.offer();
  expect(offersOn(first)).toBe(1);
  worker.ready();
  await opening;
  expect(transport.state).toBe("ready");
  return { worker, transport };
}

/** HostTransportSurface on return after more than three seconds away:
 *  `retireBackground()` closes the root, then `openTransport()` reopens it. */
async function returnFromBackground(
  transport: ReturnType<typeof createHostTransport>,
): Promise<FakeWebSocket | undefined> {
  const before = sockets();
  transport.close();
  void transport.open().catch(() => {});
  await tick();
  expect(sockets()).toBe(before + 1);
  return FakeWebSocket.instances.at(-1);
}

/** The server accepts a fresh signalling socket and sends its `rtc.config`. */
async function serverAccepts(socket: FakeWebSocket | undefined): Promise<void> {
  socket?.open();
  socket?.message(RTC_CONFIG);
  await tick();
}

describe("phone host connection, back from the background", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    FakeWebSocket.instances = [];
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    useConnectionStore.getState().reset();
  });
  afterEach(() => {
    globalThis.WebSocket = OriginalWebSocket;
    jest.useRealTimers();
  });

  test("the peer waits for the new signalling socket to open, and its first offer reaches the server", async () => {
    const { worker, transport } = await connectedHost();
    try {
      const socket = await returnFromBackground(transport);
      // The socket is still opening: no peer yet, so no offer it cannot carry.
      expect(socket?.readyState).toBe(0);
      expect(worker.count("connect")).toBe(1);
      expect(transport.state).toBe("signalling");
      await serverAccepts(socket);
      expect(worker.count("connect")).toBe(2);
      worker.offer();
      expect(offersOn(socket)).toBe(1);
      worker.ready();
      await tick();
      expect(transport.state).toBe("ready");
    } finally {
      transport.close();
    }
  });

  test("a worker that offers the moment it is asked is ready once the socket opens, its peer started exactly once", async () => {
    const { worker, transport } = await connectedHost();
    try {
      worker.offersAtOnce = true;
      const socket = await returnFromBackground(transport);
      await tick();
      await serverAccepts(socket);
      expect(offersOn(socket)).toBe(1);
      worker.ready();
      await tick();
      expect(transport.state).toBe("ready");
      const after = sockets();
      // Past the 25-second connect limit: nothing more was needed.
      await jest.advanceTimersByTimeAsync(30_000);
      expect(worker.count("connect")).toBe(2);
      expect(sockets()).toBe(after);
      expect(transport.state).toBe("ready");
    } finally {
      transport.close();
    }
  });

  test("a ready connection its worker reports as connecting is retried by native when the worker goes quiet", async () => {
    const { worker, transport } = await connectedHost();
    try {
      const before = sockets();
      const connects = worker.count("connect");
      // worker-transport.js posts this on pc 'disconnected'/'failed', then
      // relies on its own timers, which a suspended web view may never run.
      worker.state("connecting");
      await tick();
      expect(transport.state).toBe("connecting");
      await jest.advanceTimersByTimeAsync(24_900);
      expect(transport.state).toBe("connecting");
      expect(sockets()).toBe(before);
      // The 25-second connect limit, then the first reconnect's 0.35 to 0.65 s.
      await jest.advanceTimersByTimeAsync(800);
      expect(transport.state).toBe("signalling");
      expect(sockets()).toBe(before + 1);
      await serverAccepts(FakeWebSocket.instances.at(-1));
      expect(worker.count("connect")).toBe(connects + 1);
      worker.offer();
      worker.ready();
      await tick();
      expect(transport.state).toBe("ready");
    } finally {
      transport.close();
    }
  });

  test("a connection ready again within the connect limit is left alone, and a later drop gets a limit of its own", async () => {
    const { worker, transport } = await connectedHost();
    try {
      const before = sockets();
      const connects = worker.count("connect");
      worker.state("connecting");
      await jest.advanceTimersByTimeAsync(24_000);
      // The worker's own ICE restart worked.
      worker.state("ready");
      await tick();
      expect(transport.state).toBe("ready");
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(transport.state).toBe("ready");
      expect(sockets()).toBe(before);
      expect(worker.count("connect")).toBe(connects);

      worker.state("connecting");
      await jest.advanceTimersByTimeAsync(24_900);
      expect(sockets()).toBe(before);
      await jest.advanceTimersByTimeAsync(800);
      expect(sockets()).toBe(before + 1);
    } finally {
      transport.close();
    }
  });

  test("native's own peer replacement keeps its own limit: the worker's connecting for the new peer does not extend it", async () => {
    const { worker, transport } = await connectedHost();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = sockets();
      worker.emit({
        v: 1,
        type: "rebuild",
        reason: "channels_unanswered",
        rtcSessionId: worker.lastConnectSession(),
        waitedMs: 10_000,
        probeMs: 20_000,
        rootAnswered: true,
        rootMs: 42,
        rebuilds: 1,
      } as WorkerToNativeMessage);
      expect(transport.state).toBe("connecting");
      await jest.advanceTimersByTimeAsync(10_000);
      // As worker-transport.js does for every peer it starts.
      worker.state("connecting");
      await jest.advanceTimersByTimeAsync(14_900);
      expect(sockets()).toBe(before);
      // 25 s after the replacement, not after the worker spoke.
      await jest.advanceTimersByTimeAsync(800);
      expect(sockets()).toBe(before + 1);
    } finally {
      warn.mockRestore();
      transport.close();
    }
  });

  test("a connection closed on purpose while it is down stays closed", async () => {
    const { worker, transport } = await connectedHost();
    const before = sockets();
    const connects = worker.count("connect");
    worker.state("connecting");
    await tick();
    transport.close();
    await jest.advanceTimersByTimeAsync(30 * 60_000);
    expect(transport.state).toBe("closed");
    expect(sockets()).toBe(before);
    expect(worker.count("connect")).toBe(connects);
  });

  test("the host's Retry, problem and seen-ready survive a background retire", async () => {
    const retry = jest.fn();
    // DaemonSurface registers Retry once, on mount (DaemonConnections.tsx).
    useConnectionStore.getState().setHostRetry(HOST_ID, retry);
    const { transport } = await connectedHost();
    try {
      useConnectionStore.getState().setHostTransport(HOST_ID, "ready");
      useConnectionStore.getState().setHostProblem(HOST_ID, "Host problem.");
      await returnFromBackground(transport);
      const store = useConnectionStore.getState();
      expect(store.hostRetries[HOST_ID]).toBe(retry);
      expect(store.hostProblems[HOST_ID]).toBe("Host problem.");
      expect(store.hostsSeenReady[HOST_ID]).toBe(true);
    } finally {
      transport.close();
    }
  });

  test("closing a host's signalling channel drops only its own entry; removing the host drops everything", async () => {
    const retry = jest.fn();
    const store = useConnectionStore.getState();
    store.setHostRetry(HOST_ID, retry);
    store.setHostTransport(HOST_ID, "ready");
    store.setHostProblem(HOST_ID, "Host problem.");
    const channel = openHostSignal(HOST_ID);
    await tick();
    FakeWebSocket.instances.at(-1)?.open();
    expect(useConnectionStore.getState().hostSignals[HOST_ID]).toBe("open");

    channel.close();
    expect(useConnectionStore.getState()).toMatchObject({
      hostSignals: {},
      hostTransports: { [HOST_ID]: "ready" },
      hostProblems: { [HOST_ID]: "Host problem." },
      hostsSeenReady: { [HOST_ID]: true },
      hostRetries: { [HOST_ID]: retry },
    });

    // The host's next attempt has a socket of its own; then the host goes.
    const next = openHostSignal(HOST_ID);
    await tick();
    FakeWebSocket.instances.at(-1)?.open();
    expect(useConnectionStore.getState().hostSignals[HOST_ID]).toBe("open");
    useConnectionStore.getState().removeHost(HOST_ID);
    next.close();
    expect(useConnectionStore.getState()).toMatchObject({
      hostSignals: {},
      hostTransports: {},
      hostProblems: {},
      hostsSeenReady: {},
      hostRetries: {},
    });
  });
});
