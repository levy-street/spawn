import { act, render } from "@testing-library/react-native";
import { type ForwardedRef, useSyncExternalStore } from "react";
import { AppState, type AppStateStatus } from "react-native";
import {
  activeDeviceIdentityAccount,
  clearDeviceIdentityAccount,
  setDeviceIdentityAccount,
  subscribeDeviceIdentityAccount,
} from "@/lib/crypto/identity";
import { HostTransportSurface } from "@/terminal/HostTransportSurface";
import { TerminalSurface } from "@/terminal/TerminalSurface";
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
let mockRandom = 0;
jest.mock("@/lib/crypto/bootstrap", () => ({
  randomBytes: (length: number) => new Uint8Array(length).fill(++mockRandom),
}));

type Message = { type: string; mode?: string; attachmentId?: string };
interface WorkerProps {
  accessibilityLabel?: string;
  onLoad(): void;
  onMessage(event: { nativeEvent: { data: string } }): void;
  onContentProcessDidTerminate(): void;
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
const host = { hostId: "11111111-2222-4333-8444-555555555555", hostIdentityPublicKey: "host-key" };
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
const openSignal = () => {
  const signal = new Signal();
  signals.push(signal);
  return signal;
};

let roots: HostTransport[] = [];
const sessions = new Map<string, SessionTransport>();
const sessionErrors: TransportError[] = [];

/** As the app mounts them: the host's connection and the terminals exist only
 *  while the account that owns them is the device identity's. A replaced
 *  signing key keeps them mounted; each surface starts over on its own. */
function SignedInApp({ keepMounted = false }: { keepMounted?: boolean }) {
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
        openSignal={openSignal}
        onTransport={(transport) => roots.push(transport)}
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
    </>
  );
}

let initialAppState: AppStateStatus;
beforeEach(() => {
  jest.useFakeTimers();
  mockWorkers.length = 0;
  signals.length = 0;
  roots = [];
  sessions.clear();
  sessionErrors.length = 0;
  initialAppState = AppState.currentState;
  AppState.currentState = "active";
  setDeviceIdentityAccount(ACCOUNT);
  jest.spyOn(AppState, "addEventListener").mockImplementation(() => ({ remove: () => {} }));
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

test("a host document that never loads ends in the bridge's own words after a minute, not at the first keepalive", async () => {
  const screen = await render(<SignedInApp />);
  try {
    // The newest host surface asked for its connection 500 ms before this returns.
    await changeIdentity("account switches");
    await elapse(25_000);
    signals.at(-1)?.keepalive();
    await elapse(25_000);
    signals.at(-1)?.keepalive();
    // A minute after that, less a tick.
    await elapse(60_000 - 50_500 - 1);
    expect(root().state).toBe("signalling");
    expect(sessionErrors).toEqual([]);
    await elapse(1);
    expect(root().state).toBe("failed");
    expect(root().lastError?.message).toBe("Terminal worker document is not ready.");
    expect(sessionErrors.map((error) => error.message)).toContain(
      "Terminal worker document is not ready.",
    );
  } finally {
    await screen.unmount();
  }
});

test("a host document lost to its content process, whose reload never loads, ends in the bridge's own words after a minute", async () => {
  const screen = await render(<SignedInApp />);
  try {
    await loadDocuments();
    await hostAnswers();
    expect(root().state).toBe("ready");
    const [worker] = hostWorkers();
    if (!worker) throw new Error("No host worker.");
    // The web view's reload (mocked) never produces a load event.
    await act(async () => {
      worker.props.onContentProcessDidTerminate();
      await drain();
    });
    expect(root().state).toBe("signalling");
    await elapse(60_000 - 1);
    expect(root().state).toBe("signalling");
    await elapse(1);
    expect(root().state).toBe("failed");
    expect(root().lastError?.message).toBe("Terminal worker document is not ready.");
  } finally {
    await screen.unmount();
  }
});
