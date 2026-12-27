import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react-native";
import { type ForwardedRef, useSyncExternalStore } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { useConnectionStore } from "@/data/stores/connection";
import {
  activeDeviceIdentityAccount,
  clearDeviceIdentityAccount,
  setDeviceIdentityAccount,
  subscribeDeviceIdentityAccount,
} from "@/lib/crypto/identity";
import { DaemonConnections } from "@/terminal/DaemonConnections";
import { HostTransportSurface } from "@/terminal/HostTransportSurface";
import { TerminalSurface } from "@/terminal/TerminalSurface";
import { WORKER_NOT_READY_MESSAGE } from "@/terminal/transport/bridge";
import { peekHostTransport } from "@/terminal/transport/host-transport-registry";
import type {
  HostTransport,
  SessionTransport,
  SignalChannelLike,
  TransportError,
} from "@/terminal/transport/types";

// #201: after quick account switches the host's new worker document loaded
// long after its signalling socket opened (WebContent took 36 to 45 s to
// launch on slow hosted simulators), the server's 25-second keepalive came
// first, and the connection failed for good with "Terminal worker document is
// not ready." Everything here is real but the WebView and the socket.

jest.mock("@/terminal/transport/daemon-trust", () => ({
  verifyDaemonHost: jest.fn(async () => {}),
}));
jest.mock("@/terminal/transport/signed-signalling", () => ({
  browserIdentityWire: jest.fn(async () => "browser-key"),
  signWorkerRequest: jest.fn(async () => "signature"),
  verifyAnswerFrame: jest.fn((value: unknown) => value),
}));
jest.mock("@/theme", () => {
  const actual = jest.requireActual<typeof import("@/theme")>("@/theme");
  return { ...actual, useTheme: () => actual.darkTheme };
});
jest.mock("@/terminal/chat-title-sync", () => ({ useChatTitleSync: () => {} }));
jest.mock("@/data/trust/use-host-approval-watch", () => ({ useHostApprovalWatch: () => null }));
jest.mock("@/data/api/endpoints/hosts", () => ({
  listHosts: async () => [
    { id: mockHost.hostId, host_public_key: mockHost.hostIdentityPublicKey, status: "online" },
  ],
}));
jest.mock("@/data/realtime/host-signal", () => ({ openHostSignal: () => mockOpenSignal() }));
let mockRandom = 0;
jest.mock("@/lib/crypto/bootstrap", () => ({
  randomBytes: (length: number) => new Uint8Array(length).fill(++mockRandom),
}));

type Message = { type: string; mode?: string; attachmentId?: string };
interface WorkerProps {
  accessibilityLabel?: string;
  onLoad(): void;
  onMessage(event: { nativeEvent: { data: string } }): void;
  onError(): void;
  onContentProcessDidTerminate(): void;
  onRenderProcessGone(): void;
}
interface Worker {
  props: WorkerProps;
  sent: Message[];
  mounted: boolean;
}
const mockWorkers: Worker[] = [];
function mockEmit(worker: Worker, message: Record<string, unknown>) {
  worker.props.onMessage({ nativeEvent: { data: JSON.stringify({ v: 1, ...message }) } });
}
function mockSend(worker: Worker, raw: string) {
  const message = JSON.parse(raw) as Message;
  worker.sent.push(message);
  // A terminal document shows the session as soon as its view is paired.
  if (message.type === "pair-view")
    void Promise.resolve().then(() => {
      mockEmit(worker, {
        type: "display",
        owner: true,
        viewers: 1,
        attachmentId: message.attachmentId,
      });
      mockEmit(worker, { type: "state", state: "ready", attachmentId: message.attachmentId });
    });
}
jest.mock("react-native-webview", () => {
  const ReactModule = jest.requireActual<typeof import("react")>("react");
  const Native = jest.requireActual<typeof import("react-native")>("react-native");
  return {
    __esModule: true,
    default: ReactModule.forwardRef(
      (
        props: WorkerProps,
        ref: ForwardedRef<{ postMessage(raw: string): void; reload(): void }>,
      ) => {
        const worker = ReactModule.useRef<Worker>({ props, sent: [], mounted: true });
        worker.current.props = props;
        ReactModule.useImperativeHandle(ref, () => ({
          postMessage: (raw: string) => mockSend(worker.current, raw),
          // As WebKit's, for a page made from inline HTML: nothing happens.
          reload: jest.fn(),
        }));
        ReactModule.useEffect(() => {
          const current = worker.current;
          mockWorkers.push(current);
          return () => {
            current.mounted = false;
          };
        }, []);
        return ReactModule.createElement(Native.View, { testID: "worker" });
      },
    ),
  };
});

const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const OTHER_ACCOUNT = "00000000-0000-4000-8000-000000000002";
const mockHost = {
  hostId: "11111111-2222-4333-8444-555555555555",
  hostIdentityPublicKey: "host-key",
};
const host = mockHost;
const SESSIONS = {
  a: "00112233-4455-6677-8899-aabbccddeeff",
  b: "00112233-4455-6677-8899-aabbccddee00",
} as const;

/** The host's signalling socket: the server's `rtc.config` on subscribing, and
 *  its keepalive whenever the test says 25 seconds have passed. */
class Signal implements SignalChannelLike {
  state = "open";
  closeInfo = null;
  closed = false;
  listeners = new Set<(frame: unknown) => void>();
  send() {}
  close() {
    this.closed = true;
    this.listeners.clear();
  }
  onFrame(listener: (frame: unknown) => void) {
    this.listeners.add(listener);
    void Promise.resolve().then(() => {
      if (this.listeners.has(listener))
        listener({
          type: "rtc.config",
          enabled: true,
          ice_servers: [],
          scope_type: "host",
          scope_id: host.hostId,
          protocol: "spawn.host.ctl",
          protocol_version: 2,
        });
    });
    return () => this.listeners.delete(listener);
  }
  onState() {
    return () => {};
  }
  keepalive() {
    for (const listener of this.listeners) listener({ type: "ping", ts: Date.now() });
  }
}
const signals: Signal[] = [];
const mockOpenSignal = () => {
  const signal = new Signal();
  signals.push(signal);
  return signal;
};

let roots: HostTransport[] = [];
const sessions = new Map<string, SessionTransport>();
const sessionErrors: TransportError[] = [];
const rootStates: string[] = [];

/** As the app mounts them: the host's connection and the terminals exist only
 *  while the account that owns them is the device identity's. A replaced
 *  signing key keeps them mounted; each surface starts over on its own. */
function SignedInApp({
  keepMounted = false,
  tool,
}: {
  keepMounted?: boolean;
  tool?: React.ReactNode;
}) {
  const account = useSyncExternalStore(
    subscribeDeviceIdentityAccount,
    activeDeviceIdentityAccount,
    activeDeviceIdentityAccount,
  );
  if (account !== ACCOUNT && !keepMounted) return null;
  return (
    <>
      <HostTransportSurface
        connectionOwner
        {...host}
        openSignal={mockOpenSignal}
        onTransport={(transport) => roots.push(transport)}
        onStateChange={(state) => rootStates.push(state)}
      />
      {(["a", "b"] as const).map((key) => (
        <TerminalSurface
          key={key}
          {...host}
          sessionId={SESSIONS[key]}
          initialSize={{ cols: 80, rows: 24 }}
          onTransport={(transport) => sessions.set(key, transport)}
          onError={(error) => sessionErrors.push(error)}
        />
      ))}
      {tool}
    </>
  );
}

const appStateListeners = new Set<(state: AppStateStatus) => void>();
let initialAppState: AppStateStatus;
beforeEach(() => {
  jest.useFakeTimers();
  mockWorkers.length = 0;
  signals.length = 0;
  roots = [];
  sessions.clear();
  sessionErrors.length = 0;
  rootStates.length = 0;
  initialAppState = AppState.currentState;
  AppState.currentState = "active";
  setDeviceIdentityAccount(ACCOUNT);
  appStateListeners.clear();
  jest.spyOn(AppState, "addEventListener").mockImplementation((_event, listener) => {
    appStateListeners.add(listener);
    return { remove: () => appStateListeners.delete(listener) };
  });
});
afterEach(() => {
  AppState.currentState = initialAppState;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function drain() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
async function elapse(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
    await drain();
  });
}
const live = () => mockWorkers.filter((worker) => worker.mounted);
const hostWorkers = () => live().filter((worker) => worker.props.accessibilityLabel !== "Terminal");
const root = () => {
  const current = roots.at(-1);
  if (!current) throw new Error("No host connection.");
  return current;
};

async function loadDocuments() {
  await act(async () => {
    for (const worker of live()) worker.props.onLoad();
    await drain();
  });
}
/** The daemon answers the host worker's peer: its hello, then ready. */
async function hostAnswers() {
  const [worker] = hostWorkers();
  if (!worker) throw new Error("No host worker.");
  await act(async () => {
    mockEmit(worker, {
      type: "host-response",
      requestId: "$host.hello",
      ok: true,
      result: {
        version: 1,
        type: "hello",
        protocol: "spawn.host.ctl",
        capabilities: ["fs.home", "session.transport.v1"],
      },
    });
    mockEmit(worker, { type: "state", state: "ready" });
    await drain();
  });
}
/**
 * Identity changes as the acceptance lane makes them, each a render of its
 * own, half a second apart, the last one back to this account: an account
 * switch signs out, adopts the other account, signs out and comes back; a
 * signing-key replacement retires the identity and registers a new one.
 */
const IDENTITY_CHANGES = {
  "account switches": [
    () => clearDeviceIdentityAccount(),
    () => setDeviceIdentityAccount(OTHER_ACCOUNT),
    () => clearDeviceIdentityAccount(),
    () => setDeviceIdentityAccount(ACCOUNT),
  ],
  "signing-key replacements": [
    () => clearDeviceIdentityAccount(),
    () => setDeviceIdentityAccount(ACCOUNT),
  ],
};
type Shape = keyof typeof IDENTITY_CHANGES;
async function changeIdentity(shape: Shape) {
  for (const change of IDENTITY_CHANGES[shape]) {
    await act(async () => {
      change();
      await drain();
    });
    await elapse(500);
  }
}
const SHAPES = Object.keys(IDENTITY_CHANGES) as Shape[];

test.each(SHAPES)(
  "after quick %s, terminals connect once a document that loads after the server's keepalive is ready",
  async (shape) => {
    const screen = await render(<SignedInApp keepMounted={shape === "signing-key replacements"} />);
    try {
      await loadDocuments();
      await hostAnswers();
      expect(sessions.get("a")?.state).toBe("ready");
      expect(sessions.get("b")?.state).toBe("ready");

      for (let round = 0; round < 3; round++) await changeIdentity(shape);
      // One host document and one per terminal, all new and none loaded yet.
      expect(hostWorkers()).toHaveLength(1);
      expect(live()).toHaveLength(3);
      const [worker] = hostWorkers();
      if (!worker) throw new Error("No host worker.");
      expect(worker.sent).toEqual([]);

      // The server's keepalive arrives 25 s after the newest socket opened; the
      // documents take 45 s to load.
      await elapse(25_000);
      signals.at(-1)?.keepalive();
      await elapse(20_000);
      expect(root().state).not.toBe("failed");
      expect(sessionErrors).toEqual([]);

      await loadDocuments();
      expect(worker.sent.map((message) => message.type)).toEqual(["init", "connect"]);
      await hostAnswers();
      expect(root().state).toBe("ready");
      expect(sessions.get("a")?.state).toBe("ready");
      expect(sessions.get("b")?.state).toBe("ready");
      // One ready host document, one attachment per terminal on it, and every
      // earlier socket closed.
      expect(hostWorkers()).toEqual([worker]);
      expect(worker.sent.filter((message) => message.type === "pair-attach")).toHaveLength(2);
      expect(signals.slice(0, -1).every((signal) => signal.closed)).toBe(true);
    } finally {
      await screen.unmount();
    }
  },
);

async function appState(next: AppStateStatus) {
  await act(async () => {
    AppState.currentState = next;
    for (const listener of [...appStateListeners]) listener(next);
    await drain();
  });
}
function hostWorker(): Worker {
  const [worker] = hostWorkers();
  if (!worker) throw new Error("No host worker.");
  return worker;
}
const loads = () =>
  mockWorkers.filter((worker) => worker.props.accessibilityLabel !== "Terminal").length;
async function emit(
  worker: Worker,
  event: "onLoad" | "onError" | "onContentProcessDidTerminate" | "onRenderProcessGone",
) {
  await act(async () => {
    worker.props[event]();
    await drain();
  });
}
/** Only the terminals' own documents: the host's is the one in question. */
async function loadTerminals() {
  for (const worker of live())
    if (worker.props.accessibilityLabel === "Terminal") await emit(worker, "onLoad");
}
/** The host's document in use loads, and everything on it ends up connected. */
async function connects() {
  await emit(hostWorker(), "onLoad");
  await hostAnswers();
  expect(root().state).toBe("ready");
  expect(sessions.get("a")?.state).toBe("ready");
  expect(sessions.get("b")?.state).toBe("ready");
}
async function mounted(run: (screen: Awaited<ReturnType<typeof render>>) => Promise<void>) {
  const screen = await render(<SignedInApp />);
  try {
    await loadTerminals();
    await run(screen);
  } finally {
    await screen.unmount();
  }
}
/** All three loads: 50 s each, 2 s and 8 s apart. A step for each, so that
 *  every web view of the row is really mounted. */
const ROW_STEPS = [50_000, 2_000, 50_000, 8_000, 50_000];
async function elapseRow(lessMs = 0) {
  for (const step of ROW_STEPS.slice(0, -1)) await elapse(step);
  await elapse((ROW_STEPS.at(-1) ?? 0) - lessMs);
}

test("a host document that does not load is loaded again in a new web view, and everything connects", () =>
  mounted(async () => {
    const first = hostWorker();
    await elapse(50_000 - 1);
    expect(hostWorker()).toBe(first);
    await elapse(1 + 2_000);
    expect(hostWorker()).not.toBe(first);
    expect(root().state).toBe("signalling");
    await connects();
    expect(rootStates).not.toContain("failed");
    expect(sessionErrors).toEqual([]);
    await elapseRow();
    expect(loads()).toBe(2);
  }));

test("a load error is retried without waiting out the limit", () =>
  mounted(async () => {
    await emit(hostWorker(), "onError");
    await elapse(2_000);
    expect(loads()).toBe(2);
    await connects();
    expect(sessionErrors).toEqual([]);
  }));

test.each([
  [1_000, 2_000],
  [60_000, 0],
])(
  "a process lost in the foreground %i ms after its document loaded is replaced after %i ms, and everything reconnects",
  (age, delay) =>
    mounted(async () => {
      await connects();
      await elapse(age);
      await emit(hostWorker(), "onContentProcessDidTerminate");
      expect(root().state).toBe("signalling");
      await elapse(delay);
      expect(loads()).toBe(2);
      await connects();
      expect(sessionErrors).toEqual([]);
    }),
);

test("a process lost in the background is replaced on return, not before", () =>
  mounted(async () => {
    await connects();
    await appState("background");
    await elapse(4_000);
    await emit(hostWorker(), "onContentProcessDidTerminate");
    await elapseRow();
    expect(loads()).toBe(1);
    await appState("active");
    expect(loads()).toBe(2);
    await loadTerminals();
    await connects();
  }));

test("nothing is loaded in the background; the return starts a fresh load", () =>
  mounted(async () => {
    await elapse(30_000);
    await appState("background");
    await elapseRow();
    expect(loads()).toBe(1);
    expect(root().state).toBe("signalling");
    await appState("active");
    expect(loads()).toBe(2);
    await connects();
    expect(sessionErrors).toEqual([]);
  }));

test("a look at the notifications while it loads does not start the load over", () =>
  mounted(async () => {
    await appState("inactive");
    await appState("active");
    expect(loads()).toBe(1);
    await connects();
  }));

test("a document that dies as soon as it loads is not loaded for ever", () =>
  mounted(async () => {
    for (let round = 0; round < 6; round++) {
      await emit(hostWorker(), "onLoad");
      await emit(hostWorker(), "onContentProcessDidTerminate");
      await elapse(10_000);
    }
    expect(loads()).toBe(3);
    expect(root().state).toBe("failed");
  }));

describe("once the loads are spent", () => {
  const spent = async () => {
    await elapseRow(1);
    expect(rootStates).not.toContain("failed");
    expect(sessionErrors).toEqual([]);
    await elapse(1);
    expect(loads()).toBe(3);
    expect(root().state).toBe("failed");
    expect(root().lastError?.message).toBe(
      "SPAWN D couldn't start its connection on this device. Try again, or close and reopen the app.",
    );
    expect(sessionErrors.map((error) => error.code)).toContain("worker_not_ready");
    await elapseRow();
    expect(loads()).toBe(3);
  };

  test("the host's Retry loads the document again", () =>
    mounted(async () => {
      await spent();
      await act(async () => {
        root().close();
        void root()
          .open()
          .catch(() => {});
        await drain();
      });
      expect(loads()).toBe(4);
      await connects();
    }));

  test("a tool opened or tried again on the host loads the document again and gets its channel", () =>
    mounted(async (screen) => {
      await spent();
      const states: string[] = [];
      const errors: TransportError[] = [];
      await screen.rerender(
        <SignedInApp
          tool={
            <HostTransportSurface
              {...host}
              onTransport={() => {}}
              onStateChange={(state) => states.push(state)}
              onError={(error) => errors.push(error)}
            />
          }
        />,
      );
      await act(drain);
      expect(loads()).toBe(4);
      expect(root().state).toBe("signalling");
      expect(errors).toEqual([]);
      await emit(hostWorker(), "onLoad");
      await hostAnswers();
      const opened = hostWorker().sent.find(({ type }) => type === "host-consumer-open") as
        | { consumerId?: string }
        | undefined;
      expect(opened?.consumerId).toBeTruthy();
      expect(states.at(-1)).toBe("connecting");
    }));

  test("the host card says so, and its Retry clears that and loads the document again", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const screen = await render(
      <QueryClientProvider client={client}>
        <DaemonConnections accountId={ACCOUNT} />
      </QueryClientProvider>,
    );
    const store = () => useConnectionStore.getState();
    try {
      await elapse(0);
      expect(loads()).toBe(1);
      await elapseRow();
      expect(store().hostProblems[host.hostId]).toBe(WORKER_NOT_READY_MESSAGE);
      await act(async () => {
        store().hostRetries[host.hostId]?.();
        await drain();
      });
      expect(loads()).toBe(4);
      expect(store().hostProblems[host.hostId]).toBeUndefined();
      expect(store().hostTransports[host.hostId]).toBe("signalling");
      await emit(hostWorker(), "onLoad");
      await hostAnswers();
      expect(store().hostTransports[host.hostId]).toBe("ready");
    } finally {
      await screen.unmount();
      client.clear();
    }
  });

  test("returning to the app loads the document again", () =>
    mounted(async () => {
      await spent();
      await appState("background");
      await appState("active");
      expect(loads()).toBe(4);
      await loadTerminals();
      await connects();
    }));

  test("a last load that finishes after all still connects", () =>
    mounted(async () => {
      await spent();
      await connects();
      expect(loads()).toBe(3);
    }));
});

test("events of a replaced web view change nothing", () =>
  mounted(async () => {
    const old = hostWorker();
    await elapse(52_000);
    const current = hostWorker();
    expect(current).not.toBe(old);
    await emit(old, "onLoad");
    expect(current.sent).toEqual([]);
    await connects();
    // Removing a web view natively reports its process lost.
    await emit(old, "onContentProcessDidTerminate");
    await emit(old, "onError");
    await act(async () => {
      mockEmit(old, { type: "state", state: "reconnecting" });
      await drain();
    });
    await elapseRow();
    expect(root().state).toBe("ready");
    expect(hostWorker()).toBe(current);
  }));

test("a terminal's own document lost to its process is replaced, and the terminal reconnects", () =>
  mounted(async () => {
    await connects();
    const [old] = live().filter((worker) => worker.props.accessibilityLabel === "Terminal");
    if (!old) throw new Error("No terminal.");
    await emit(old, "onContentProcessDidTerminate");
    await elapse(2_000);
    expect(old.mounted).toBe(false);
    await emit(old, "onContentProcessDidTerminate");
    const replacement = mockWorkers.at(-1);
    if (!replacement) throw new Error("No replacement.");
    await emit(replacement, "onLoad");
    expect(sessions.get("a")?.state).toBe("ready");
    expect(sessions.get("b")?.state).toBe("ready");
    expect(loads()).toBe(1);
    expect(sessionErrors).toEqual([]);
  }));

test("a terminal's own document that cannot be loaded says so in plain words", () =>
  mounted(async () => {
    await connects();
    const [old] = live().filter((worker) => worker.props.accessibilityLabel === "Terminal");
    if (!old) throw new Error("No terminal.");
    await emit(old, "onContentProcessDidTerminate");
    await elapseRow();
    expect(sessionErrors).toEqual([
      {
        code: "terminal_not_ready",
        message:
          "SPAWN D couldn't show this terminal on this device. Try again, or close and reopen the app.",
        retryable: true,
      },
    ]);
    expect(root().state).toBe("ready");
  }));

test("a load that finishes at the deadline is accepted, not started over", () =>
  mounted(async () => {
    await elapse(50_000);
    await connects();
    await elapseRow();
    expect(loads()).toBe(1);
    expect(root().state).toBe("ready");
  }));

test("a renderer Android killed is replaced, and everything reconnects", () =>
  mounted(async () => {
    await connects();
    await emit(hostWorker(), "onRenderProcessGone");
    await elapse(2_000);
    expect(loads()).toBe(2);
    await connects();
    expect(sessionErrors).toEqual([]);
  }));

test("a process lost while the app is inactive, whose loads all fail, says so and can be tried again", () =>
  mounted(async (screen) => {
    await connects();
    await appState("inactive");
    await emit(hostWorker(), "onContentProcessDidTerminate");
    await appState("active");
    await elapse(2_000);
    await emit(hostWorker(), "onError");
    await elapse(8_000);
    await emit(hostWorker(), "onError");
    expect(loads()).toBe(3);
    expect(root().state).toBe("failed");
    expect(root().lastError?.code).toBe("worker_not_ready");
    await screen.rerender(
      <SignedInApp tool={<HostTransportSurface {...host} onTransport={() => {}} />} />,
    );
    await act(drain);
    expect(loads()).toBe(4);
    await connects();
  }));

test("a terminal's own process lost while the app is inactive keeps connecting and reconnects", () =>
  mounted(async () => {
    await connects();
    const [old] = live().filter((worker) => worker.props.accessibilityLabel === "Terminal");
    if (!old) throw new Error("No terminal.");
    await appState("inactive");
    await emit(old, "onContentProcessDidTerminate");
    expect(sessions.get("a")?.state).toBe("connecting");
    await appState("active");
    await elapse(2_000);
    const replacement = mockWorkers.at(-1);
    if (!replacement) throw new Error("No replacement.");
    await emit(replacement, "onLoad");
    expect(sessions.get("a")?.state).toBe("ready");
    expect(sessionErrors).toEqual([]);
  }));

describe("a surface that owns no web view", () => {
  const surface = (key: string, onTransport: (transport: HostTransport) => void = () => {}) => (
    <HostTransportSurface
      key={key}
      {...host}
      openSignal={mockOpenSignal}
      onTransport={onTransport}
    />
  );
  const owner = (
    <HostTransportSurface
      key="owner"
      connectionOwner
      {...host}
      openSignal={mockOpenSignal}
      onTransport={(transport) => roots.push(transport)}
    />
  );
  const Surfaces = ({ children }: { children: React.ReactNode }) => children;
  const lookAway = async () => {
    await appState("background");
    await elapse(1_000);
    await appState("active");
  };

  test("does not reopen a connection that failed for another reason on a short trip away", async () => {
    const screen = await render(<Surfaces>{[owner, surface("tool")]}</Surfaces>);
    try {
      await emit(hostWorker(), "onLoad");
      await act(async () => {
        for (const listener of signals.at(-1)?.listeners ?? [])
          listener({ type: "rtc.config", protocol_version: 1 });
        await drain();
      });
      expect(root().state).toBe("failed");
      await lookAway();
      expect(root().state).toBe("failed");
      expect(root().lastError?.code).toBe("server_update_required");
      expect(loads()).toBe(1);
    } finally {
      await screen.unmount();
    }
  });

  test("connects with its first document when it takes over after a trip away", async () => {
    const screen = await render(<Surfaces>{[owner, surface("tool")]}</Surfaces>);
    try {
      await emit(hostWorker(), "onLoad");
      await hostAnswers();
      await lookAway();
      const old = hostWorker();
      await screen.rerender(<Surfaces>{[surface("tool")]}</Surfaces>);
      await act(drain);
      expect(hostWorker()).not.toBe(old);
      await emit(hostWorker(), "onLoad");
      expect(hostWorker().sent.map(({ type }) => type)).toEqual(["init", "connect"]);
      expect(loads()).toBe(2);
      await hostAnswers();
      // The outgoing owner's web view reports its process lost as it goes.
      await emit(old, "onContentProcessDidTerminate");
      expect(peekHostTransport(host)?.state).toBe("ready");
    } finally {
      await screen.unmount();
    }
  });

  test("starts one row, however many open at once on a spent connection", async () => {
    const screen = await render(<Surfaces>{[owner]}</Surfaces>);
    try {
      await elapseRow();
      expect(root().state).toBe("failed");
      await screen.rerender(
        <Surfaces>{[owner, surface("one"), surface("two"), surface("three")]}</Surfaces>,
      );
      await act(drain);
      expect(root().state).toBe("signalling");
      expect(loads()).toBe(4);
      await elapseRow();
      expect(loads()).toBe(6);
      expect(root().state).toBe("failed");
    } finally {
      await screen.unmount();
    }
  });
});
