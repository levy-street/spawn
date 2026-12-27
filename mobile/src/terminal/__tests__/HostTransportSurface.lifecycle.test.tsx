import { act, render } from "@testing-library/react-native";
import type { ForwardedRef } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { retireRegisteredGenerations } from "@/data/realtime/lifecycle";
import { deviceIdentity, setDeviceIdentityAccount } from "@/lib/crypto/identity";
import { HostTransportSurface } from "@/terminal/HostTransportSurface";
import type { HostTransportOptions, WorkerEndpoint } from "@/terminal/transport/types";

function mockTransport() {
  return {
    state: "ready",
    on: jest.fn(() => () => undefined),
    prepare: jest.fn(),
    open: jest.fn(async () => undefined),
    close: jest.fn(),
    networkChanged: jest.fn(),
  };
}
const mockRoots: ReturnType<typeof mockTransport>[] = [];
const mockConsumers: ReturnType<typeof mockTransport>[] = [];
const mockBridges: WorkerEndpoint[] = [];
jest.mock("@/terminal/transport/host-transport", () => ({
  createHostTransport: (options: HostTransportOptions) => {
    const transport = mockTransport();
    mockRoots.push(transport);
    mockBridges.push(options.bridge);
    return transport;
  },
  createHostConsumerTransport: () => {
    const transport = mockTransport();
    mockConsumers.push(transport);
    return transport;
  },
}));

interface WorkerProps {
  onLoad(): void;
  onContentProcessDidTerminate(): void;
}
const mockWorkers: { props: WorkerProps; reload: jest.Mock }[] = [];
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
        const worker = ReactModule.useRef({ props, reload: jest.fn() });
        worker.current.props = props;
        ReactModule.useImperativeHandle(ref, () => ({
          postMessage: jest.fn(),
          reload: worker.current.reload,
        }));
        ReactModule.useEffect(() => {
          mockWorkers.push(worker.current);
        }, []);
        return ReactModule.createElement(Native.View, { testID: "host-worker" });
      },
    ),
  };
});

const account = "00000000-0000-4000-8000-000000000001";
const host = { hostId: "host", hostIdentityPublicKey: "host-key", onTransport: jest.fn() };
const listeners = new Set<(state: AppStateStatus) => void>();
let initialAppState: AppStateStatus;

beforeEach(() => {
  jest.useFakeTimers();
  mockRoots.length = 0;
  mockConsumers.length = 0;
  mockBridges.length = 0;
  mockWorkers.length = 0;
  initialAppState = AppState.currentState;
  AppState.currentState = "active";
  setDeviceIdentityAccount(account);
  jest.spyOn(AppState, "addEventListener").mockImplementation((_event, listener) => {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  });
});

afterEach(() => {
  AppState.currentState = initialAppState;
  listeners.clear();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function appState(next: AppStateStatus) {
  await act(() => {
    AppState.currentState = next;
    for (const listener of listeners) listener(next);
  });
}

function root() {
  const transport = mockRoots.at(-1);
  if (!transport) throw new Error("No shared root transport.");
  return transport;
}

function worker() {
  const current = mockWorkers.at(-1);
  if (!current) throw new Error("No worker WebView.");
  return current;
}

// The real surface, registry, identity events and AppState wiring run together;
// WebView and transport effects are mocked, so these are not device evidence.
test("root readiness follows document load and is withdrawn after process loss", async () => {
  const screen = await render(<HostTransportSurface connectionOwner {...host} />);
  const bridge = mockBridges[0];
  if (!bridge?.whenReady) throw new Error("Missing document readiness gate.");
  const ready = jest.fn();
  const initial = bridge.whenReady().then(ready);
  await act(async () => {});
  expect(ready).not.toHaveBeenCalled();
  await act(() => worker().props.onLoad());
  await initial;
  expect(ready).toHaveBeenCalledTimes(1);
  await act(() => worker().props.onContentProcessDidTerminate());
  const replacement = bridge.whenReady().then(ready);
  await act(async () => {});
  expect(ready).toHaveBeenCalledTimes(1);
  await act(() => worker().props.onLoad());
  await replacement;
  expect(ready).toHaveBeenCalledTimes(2);
  await screen.unmount();
});

test("the app owner survives tool route changes and handles each network change once", async () => {
  const screen = await render(<HostTransportSurface connectionOwner {...host} />);
  const transport = root();
  await act(() => worker().props.onLoad());
  await screen.rerender(
    <>
      <HostTransportSurface connectionOwner {...host} />
      <HostTransportSurface {...host} />
      <HostTransportSurface {...host} />
    </>,
  );
  expect(mockRoots).toHaveLength(1);
  expect(screen.getAllByTestId("host-worker")).toHaveLength(1);
  expect(mockConsumers).toHaveLength(2);
  await act(() => retireRegisteredGenerations("interface-change"));
  expect(transport.networkChanged).toHaveBeenCalledTimes(1);
  await screen.rerender(<HostTransportSurface connectionOwner {...host} />);
  expect(mockConsumers.every((consumer) => consumer.close.mock.calls.length === 1)).toBe(true);
  expect(transport.close).not.toHaveBeenCalled();
  expect(transport.open).toHaveBeenCalledTimes(1);
  await screen.unmount();
  expect(transport.close).toHaveBeenCalledTimes(1);
});

test("inactive and short background transitions preserve the root; three seconds retires it", async () => {
  const screen = await render(<HostTransportSurface connectionOwner {...host} />);
  const transport = root();
  await act(() => worker().props.onLoad());
  await appState("inactive");
  await act(() => jest.advanceTimersByTime(3_000));
  expect(transport.close).not.toHaveBeenCalled();
  await appState("background");
  await act(() => jest.advanceTimersByTime(2_999));
  await appState("active");
  await act(() => jest.advanceTimersByTime(1));
  expect(transport.close).not.toHaveBeenCalled();
  expect(transport.open).toHaveBeenCalledTimes(1);
  await appState("background");
  await act(() => jest.advanceTimersByTime(3_000));
  expect(transport.close).toHaveBeenCalledTimes(1);
  await appState("active");
  expect(transport.open).toHaveBeenCalledTimes(2);
  expect(mockRoots).toHaveLength(1);
  await screen.unmount();
});

test.each([2_999, 3_000, 5_549])(
  "foreground checks %i ms elapsed while background timers were suspended",
  async (elapsed) => {
    const screen = await render(
      <>
        <HostTransportSurface connectionOwner {...host} />
        <HostTransportSurface {...host} />
        <HostTransportSurface {...host} />
      </>,
    );
    const transport = root();
    try {
      await act(() => worker().props.onLoad());
      const started = Date.now();
      await appState("background");
      // The native runtime can pause timers while wall time continues.
      jest.setSystemTime(started + 1_000);
      await appState("background");
      await appState("inactive");
      jest.setSystemTime(started + elapsed);
      expect(transport.close).not.toHaveBeenCalled();
      await appState("active");
      const retired = elapsed >= 3_000 ? 1 : 0;
      expect(transport.close).toHaveBeenCalledTimes(retired);
      expect(transport.open).toHaveBeenCalledTimes(1 + retired);
      if (retired) {
        expect(transport.close.mock.invocationCallOrder[0]).toBeLessThan(
          transport.open.mock.invocationCallOrder[1] ?? 0,
        );
      }
      await act(() => jest.advanceTimersByTime(3_000));
      await appState("active");
      expect(transport.close).toHaveBeenCalledTimes(retired);
      expect(transport.open).toHaveBeenCalledTimes(1 + retired);
      expect(mockRoots).toHaveLength(1);
      expect(screen.getAllByTestId("host-worker")).toHaveLength(1);
    } finally {
      await screen.unmount();
    }
  },
);

test("a cancelled callback from an earlier background cannot retire a new grace period", async () => {
  const timers = jest.spyOn(globalThis, "setTimeout");
  const screen = await render(<HostTransportSurface connectionOwner {...host} />);
  const transport = root();
  try {
    await act(() => worker().props.onLoad());
    await appState("background");
    const oldTimer = timers.mock.calls.findLast((call) => call[1] === 3_000)?.[0];
    if (typeof oldTimer !== "function") throw new Error("Missing retirement timer.");
    jest.setSystemTime(Date.now() + 1_000);
    await appState("active");
    await appState("background");
    jest.setSystemTime(Date.now() + 1_000);
    await act(() => oldTimer());
    expect(transport.close).not.toHaveBeenCalled();
    jest.setSystemTime(Date.now() + 2_000);
    await appState("active");
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(transport.open).toHaveBeenCalledTimes(2);
  } finally {
    await screen.unmount();
    timers.mockRestore();
  }
});

test("a worker loaded in the background waits for foreground, including after process loss", async () => {
  AppState.currentState = "background";
  const screen = await render(<HostTransportSurface connectionOwner {...host} />);
  const transport = root();
  await act(() => worker().props.onLoad());
  expect(transport.open).not.toHaveBeenCalled();
  expect(transport.close).toHaveBeenCalledTimes(1);
  await appState("active");
  expect(transport.open).toHaveBeenCalledTimes(1);
  await act(() => worker().props.onContentProcessDidTerminate());
  expect(transport.close).toHaveBeenCalledTimes(2);
  // Loaded again in a new WebView, never with `reload()`.
  await act(() => jest.advanceTimersByTime(2_000));
  expect(mockWorkers).toHaveLength(2);
  await appState("background");
  await act(() => worker().props.onLoad());
  expect(transport.open).toHaveBeenCalledTimes(1);
  await appState("active");
  expect(transport.open).toHaveBeenCalledTimes(2);
  await screen.unmount();
});

test("a document lost in the foreground is prepared again at once, as at mount, and opens when it loads", async () => {
  const screen = await render(<HostTransportSurface connectionOwner {...host} />);
  const transport = root();
  try {
    await act(() => worker().props.onLoad());
    expect(transport.prepare).toHaveBeenCalledTimes(1);
    await act(() => worker().props.onContentProcessDidTerminate());
    expect(transport.prepare).toHaveBeenCalledTimes(2);
    expect(transport.close.mock.invocationCallOrder[0]).toBeLessThan(
      transport.prepare.mock.invocationCallOrder[1] ?? 0,
    );
    expect(transport.open).toHaveBeenCalledTimes(1);
    await act(() => jest.advanceTimersByTime(2_000));
    expect(mockWorkers).toHaveLength(2);
    expect(mockWorkers.every(({ reload }) => reload.mock.calls.length === 0)).toBe(true);
    await act(() => worker().props.onLoad());
    expect(transport.open).toHaveBeenCalledTimes(2);
  } finally {
    await screen.unmount();
  }
});

test.each([1_000, 4_000])(
  "a document lost %i ms into the background is prepared on return, not while the app is away",
  async (lostAt) => {
    const screen = await render(<HostTransportSurface connectionOwner {...host} />);
    const transport = root();
    try {
      await act(() => worker().props.onLoad());
      await appState("background");
      await act(() => jest.advanceTimersByTime(lostAt));
      await act(() => worker().props.onContentProcessDidTerminate());
      await act(() => jest.advanceTimersByTime(5_000));
      expect(transport.prepare).toHaveBeenCalledTimes(1);
      await appState("active");
      expect(transport.prepare).toHaveBeenCalledTimes(2);
      // Not loaded yet: nothing to open until it is.
      expect(transport.open).toHaveBeenCalledTimes(1);
      await act(() => worker().props.onLoad());
      expect(transport.open).toHaveBeenCalledTimes(2);
      // The next background retires the reloaded connection as usual.
      const closes = transport.close.mock.calls.length;
      await appState("background");
      await act(() => jest.advanceTimersByTime(3_000));
      expect(transport.close).toHaveBeenCalledTimes(closes + 1);
    } finally {
      await screen.unmount();
    }
  },
);

test.each(["account", "signing-key"])(
  "%s replacement retires the worker and pending background timer",
  async (replacement) => {
    const screen = await render(<HostTransportSurface connectionOwner {...host} />);
    const retired = root();
    await act(() => worker().props.onLoad());
    await appState("background");
    await act(async () => {
      if (replacement === "account") {
        setDeviceIdentityAccount("00000000-0000-4000-8000-000000000002");
      } else {
        await deviceIdentity.reset();
        setDeviceIdentityAccount(account);
      }
    });
    expect(retired.close).toHaveBeenCalled();
    expect(root()).not.toBe(retired);
    const successor = root();
    const closeCount = retired.close.mock.calls.length;
    await act(() => worker().props.onLoad());
    // Loading behind the app cancels any early approval retry before readiness
    // is released. The old worker's timer must not close it again after resume.
    expect(successor.close).toHaveBeenCalledTimes(1);
    await appState("active");
    await act(() => jest.advanceTimersByTime(3_000));
    expect(retired.close).toHaveBeenCalledTimes(closeCount);
    expect(successor.close).toHaveBeenCalledTimes(1);
    expect(successor.open).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId("host-worker")).toHaveLength(1);
    await screen.unmount();
    expect(listeners.size).toBe(0);
  },
);
