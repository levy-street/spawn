import { readFileSync } from "node:fs";
import type { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, waitFor } from "@testing-library/react-native";
import { AppState, StyleSheet, type ViewStyle } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import TerminalScreen from "@/app/terminal/[sessionId]";
import { ApiError } from "@/data/api/client";
import { listAgents } from "@/data/api/endpoints/agents";
import { getHost } from "@/data/api/endpoints/hosts";
import {
  deleteSession,
  getSession,
  listSessions,
  restartSession,
} from "@/data/api/endpoints/sessions";
import { qk } from "@/data/queryKeys";
import { resetLostSessionRestartsCache } from "@/data/stores/lost-session-restarts";
import type { Host, Session } from "@/data/types/domain";
import type { NativeToWorkerMessage, WorkerBridge } from "@/terminal/transport/bridge";
import { CONNECT_TIMEOUT_MS, type HostTransportOptions } from "@/terminal/transport/types";
import { sessionWorkerSource, spctFrame } from "@/terminal/worker/__tests__/worker-harness";
import { FIXTURE_IDS, makeHost, makeSession } from "../../../../tests/factories";
import { createTestQueryClient, renderWithProviders } from "../../../../tests/render";

let mockSessionId: string = FIXTURE_IDS.session;
jest.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
jest.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => ({ sessionId: mockSessionId }),
  useRouter: () => ({ back: jest.fn() }),
}));
jest.mock("@/components/ui/toast", () => ({ useToast: () => ({}) }));
jest.mock("@/data/api/endpoints/sessions", () => ({
  getSession: jest.fn(),
  listSessions: jest.fn(),
  deleteSession: jest.fn(),
  markSessionSeen: jest.fn(() => new Promise(() => {})),
  restartSession: jest.fn(),
}));
jest.mock("@/data/api/endpoints/hosts", () => ({ getHost: jest.fn() }));
jest.mock("@/data/api/endpoints/agents", () => ({ listAgents: jest.fn(async () => []) }));
jest.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: jest.fn(async () => {}),
  deactivateKeepAwake: jest.fn(async () => {}),
}));

const mockAttachments: { id: string; root: WorkerBridge; hostId: string; at: number }[] = [];
let mockFailHost: () => void;
const mockRootCommands: NativeToWorkerMessage[] = [];
jest.mock("@/terminal/transport/host-transport", () => ({
  createHostTransport: ({ bridge, hostId }: HostTransportOptions) => {
    const root = bridge as WorkerBridge;
    root.attach((raw) => {
      const frame: NativeToWorkerMessage = JSON.parse(raw);
      mockRootCommands.push(frame);
      if (frame.type === "pair-attach")
        mockAttachments.push({ id: frame.attachmentId, root, hostId, at: Date.now() });
    });
    const transport = {
      state: "ready",
      on(event: string, listener: () => void) {
        if (event === "state") {
          mockFailHost = () => {
            transport.state = "failed";
            listener();
          };
        }
        return () => {};
      },
      close: jest.fn(),
    };
    return transport;
  },
}));

// Run the WebView's message dispatcher, session worker and channel proxy together.
const workerScript = (name: string) =>
  readFileSync(require.resolve(`@/terminal/worker/worker-${name}.js`), "utf8");
const mockLoadWorker = new Function(
  "globalThis",
  "window",
  "document",
  [
    workerScript("runtime"),
    sessionWorkerSource(),
    workerScript("pair"),
    workerScript("transport"),
    "return globalThis.spawnWorker.state;",
  ].join("\n"),
);
const mockReload = jest.fn<Promise<void>, []>();
jest.mock("react-native-webview", () => {
  const React = require("react") as typeof import("react");
  const { View } = require("react-native") as typeof import("react-native");
  return {
    __esModule: true,
    default: React.forwardRef(
      (
        props: {
          onLoad: () => void;
          onError?: (event: { nativeEvent: { description: string } }) => void;
          onMessage: (event: { nativeEvent: { data: string } }) => void;
        },
        ref,
      ) => {
        const latest = React.useRef(props);
        latest.current = props;
        React.useImperativeHandle(ref, () => {
          const window = new EventTarget();
          const document = { documentElement: { style: {} }, body: { style: {} } };
          const state = mockLoadWorker(
            {
              ReactNativeWebView: {
                postMessage(data: string) {
                  void Promise.resolve().then(() =>
                    latest.current.onMessage({ nativeEvent: { data } }),
                  );
                },
              },
            },
            window,
            document,
          );
          state.term = {
            options: {},
            buffer: { active: { baseY: 0, viewportY: 0 } },
            write: (_bytes: Uint8Array, done: () => void) => done(),
            scrollToBottom: () => {},
          };
          return {
            reload() {
              void mockReload().then(
                () => latest.current.onLoad(),
                (error: Error) =>
                  latest.current.onError?.({ nativeEvent: { description: error.message } }),
              );
            },
            postMessage(data: string) {
              window.dispatchEvent(new MessageEvent("message", { data }));
            },
          };
        }, []);
        return React.createElement(View, { ...props, testID: "worker" });
      },
    ),
  };
});

const frame = { version: 1, kind: "event", event: "attach_refused", reason: "session_not_running" };
const hint = "Choose Restart from the window menu to start it again.";
const initialState = AppState.currentState;
afterEach(() => {
  AppState.currentState = initialState;
  jest.useRealTimers();
});

function terminalScreen() {
  return (
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 0, bottom: 0, left: 0, right: 0 },
      }}
    >
      <TerminalScreen />
    </SafeAreaProvider>
  );
}

async function openTerminal(
  options: { queryClient?: QueryClient; host?: Partial<Host>; session?: Partial<Session> } = {},
) {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockAttachments.length = mockRootCommands.length = 0;
  mockSessionId = FIXTURE_IDS.session;
  AppState.currentState = "active";
  const session = makeSession(options.session);
  jest.mocked(getSession).mockResolvedValue(session);
  jest.mocked(getHost).mockImplementation(async (id) => makeHost({ id, ...options.host }));
  const element = terminalScreen;
  const screen = await renderWithProviders(
    element(),
    options.queryClient ? { queryClient: options.queryClient } : {},
  );
  await waitFor(() => expect(mockAttachments).toHaveLength(1));
  await fireEvent(screen.getByTestId("worker"), "load");
  const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
  await advance(240);
  const notice = () =>
    screen.queryByText(`This session is no longer running on ${makeHost().name}.`);
  const pair = (
    event: string,
    channel = "ctl",
    data?: unknown,
    index = mockAttachments.length - 1,
  ) =>
    act(() => {
      const attachment = mockAttachments[index];
      if (!attachment) throw new Error("Missing attachment");
      attachment.root.receive(
        JSON.stringify({
          v: 1,
          type: "pair-event",
          attachmentId: attachment.id,
          channel,
          event,
          ...(data === undefined
            ? {}
            : {
                data:
                  data instanceof Uint8Array
                    ? Buffer.from(data).toString("base64")
                    : JSON.stringify(data),
                binary: data instanceof Uint8Array,
                sequence: 1,
              }),
        }),
      );
    });
  return { screen, session, element, advance, notice, pair };
}

// A control send at the host bridge carries the text written by the worker's channel.
function controlFrame(command: NativeToWorkerMessage) {
  if (command.type !== "pair-command" || command.channel !== "ctl" || command.event !== "send")
    return null;
  expect(command.binary).toBe(false);
  return JSON.parse(command.data ?? "") as { request_id: string; operation: string };
}

test("typed and plain closes produce identical attempts, teardown, requests and control", async () => {
  async function trace(typed: boolean) {
    const { screen, advance, notice, pair } = await openTerminal();
    const start = Date.now();
    // Each failed attempt waits twice as long as the last (#184).
    const waits = [500, 1_000, 2_000];
    for (const [attempt, channel] of ["pty", "ctl", "pty"].entries()) {
      await pair("open", channel);
      if (typed) await pair("data", channel, frame);
      await advance(25);
      await pair("close", channel);
      expect(Boolean(notice())).toBe(typed);
      expect(Boolean(screen.queryByText(hint))).toBe(typed);
      await advance(waits[attempt] ?? 0);
    }
    await pair("open", "pty");
    await pair("open", "ctl");
    await pair("data", "ctl", {
      version: 1,
      kind: "event",
      event: "ready",
      upload_capability: "test",
      agent_generation: 1,
      upload_max_bytes: 20 * 1024 * 1024,
      upload_chunk_bytes: 48 * 1024,
    });
    const sent = () => mockRootCommands.map(controlFrame);
    const history = sent().find((request) => request?.operation === "history");
    if (!history) throw new Error("Missing history request");
    await pair("data", "ctl", {
      version: 1,
      kind: "response",
      operation: "history",
      request_id: history.request_id,
      ok: true,
      plain: false,
      pty_offset: 0,
      total_bytes: 1,
      chunks: 1,
    });
    expect(sent().some((request) => request?.operation === "take_control")).toBe(false);
    await pair("data", "ctl", spctFrame(history.request_id, 0, true, Uint8Array.of(32)));
    expect(notice()).toBeNull();
    expect(screen.queryByText(hint)).toBeNull();
    const attempts = mockAttachments.map((a, i) => (i === 0 ? 0 : a.at - start));
    expect(attempts).toEqual([0, 525, 1550, 3575]);
    const commands = mockRootCommands.flatMap((f) => {
      if (f.type === "pair-attach") return ["attach"];
      // Receive credits acknowledge incoming frames inside the local bridge.
      if (f.type === "pair-command" && f.event === "received") return [];
      const control = controlFrame(f);
      if (control) {
        const { request_id: _id, ...request } = control;
        return [JSON.stringify(request)];
      }
      if (f.type === "pair-command") return [[f.channel, f.event, f.data].join(" ")];
      return [f.type];
    });
    expect(sent().filter((request) => request?.operation === "take_control")).toEqual([
      {
        version: 1,
        kind: "request",
        request_id: expect.any(String),
        operation: "take_control",
        cols: 80,
        rows: 24,
      },
    ]);
    const requests = [
      getSession,
      getHost,
      listSessions,
      listAgents,
      deleteSession,
      restartSession,
    ].map((fn) => [...jest.mocked(fn).mock.calls]);
    await screen.unmount();
    return { attempts, commands, requests };
  }
  const plain = await trace(false);
  expect(await trace(true)).toEqual(plain);
});

test("a host failure between attempts replaces the restart notice", async () => {
  const { screen, advance, notice, pair } = await openTerminal();
  await pair("open", "ctl");
  await pair("data", "ctl", frame);
  await pair("close");
  expect(notice()).toBeOnTheScreen();
  expect(screen.getByText(hint)).toBeOnTheScreen();
  await act(mockFailHost);
  expect(screen.getByText("Connection failed")).toBeOnTheScreen();
  await advance(501);
  expect(mockAttachments).toHaveLength(1);
  expect(notice()).toBeNull();
  expect(screen.queryByText(hint)).toBeNull();
});

test("a terminated WebView clears the restart notice even when its reload fails", async () => {
  const { screen, session, advance, notice, pair } = await openTerminal();
  const worker = screen.getByTestId("worker");
  await pair("open", "ctl");
  await pair("data", "ctl", frame);
  await pair("close");
  expect(notice()).toBeOnTheScreen();
  expect(screen.getByText(hint)).toBeOnTheScreen();

  const reload = Promise.withResolvers<void>();
  mockReload.mockReturnValueOnce(reload.promise);
  await fireEvent(worker, "contentProcessDidTerminate");
  expect(mockReload).toHaveBeenCalledTimes(1);
  expect(notice()).toBeNull();
  expect(screen.queryByText(hint)).toBeNull();
  await advance(500);
  await act(() => reload.reject(new Error("Reload failed")));
  expect(mockAttachments).toHaveLength(1);
  expect(screen.queryClient.getQueryData(qk.session(session.id))).toBe(session);
  expect(screen.getByTestId("connection-state-closed")).toBeOnTheScreen();
  expect(notice()).toBeNull();
  expect(screen.queryByText(hint)).toBeNull();
});

test("refusals from the previous host stay hidden while the new host is loading", async () => {
  const { screen, session, advance, notice, pair } = await openTerminal();
  jest.mocked(getHost).mockImplementationOnce(() => new Promise(() => {}));
  await act(() =>
    screen.queryClient.setQueryData(qk.session(session.id), {
      ...session,
      host_id: FIXTURE_IDS.workspace,
    }),
  );
  await waitFor(() => expect(getHost).toHaveBeenCalledWith(FIXTURE_IDS.workspace));
  // Close the pre-move pair. Both retries below start after the row has moved;
  // each waits twice as long as the last (#184).
  await pair("close");
  for (const [attempt, wait] of [
    [2, 500],
    [3, 1_000],
  ] as const) {
    await advance(wait);
    expect(mockAttachments).toHaveLength(attempt);
    expect(mockAttachments.at(-1)?.hostId).toBe(session.host_id);
    await pair("open", "ctl");
    await pair("data", "ctl", frame);
    await pair("close");
    expect(notice()).toBeNull();
    expect(screen.queryByText(hint)).toBeNull();
  }
});

test("only the current pair's exact refusal explains a running row", async () => {
  const { screen, session, advance, notice, pair, element } = await openTerminal();
  const row = async (change: Partial<typeof session>) => {
    await act(() =>
      screen.queryClient.setQueryData(qk.session(session.id), { ...session, ...change }),
    );
    await advance(1);
  };
  for (const change of [
    { version: "1" },
    { kind: "response" },
    { event: "different" },
    { reason: "unknown" },
  ]) {
    await pair("data", "ctl", { ...frame, ...change });
    expect(notice()).toBeNull();
  }
  await pair("data", "pty", frame);
  expect(notice()).toBeOnTheScreen();
  await row({ status: "starting" });
  expect(screen.getByText("Opening terminal")).toBeOnTheScreen();
  expect(notice()).toBeNull();
  await row({ status: "running" });
  expect(notice()).toBeOnTheScreen();
  await pair("close");
  await advance(500);
  await pair("data", "ctl", { ...frame, reason: "unknown" });
  await pair("close");
  expect(notice()).toBeNull();
  // Each failed attempt waits twice as long as the last, to ten seconds (#184).
  await advance(1_000);
  await pair("data", "ctl", frame, 0);
  expect(notice()).toBeNull();
  await pair("data", "ctl", frame);
  await pair("close");
  await advance(2_000 + CONNECT_TIMEOUT_MS);
  expect(notice()).toBeNull();
  await advance(4_000);
  await pair("data", "ctl", frame);
  await pair("close");
  await advance(8_000);
  // A failed write to the host bridge ends the new attempt through retryAttachment.
  const attachment = mockAttachments.at(-1);
  if (!attachment) throw new Error("Missing attachment");
  jest.spyOn(attachment.root, "send").mockImplementationOnce(() => {
    throw new Error("closed");
  });
  await fireEvent(screen.getByTestId("worker"), "message", {
    nativeEvent: {
      data: JSON.stringify({
        v: 1,
        type: "pair-command",
        channel: "ctl",
        event: "send",
        attachmentId: attachment.id,
      }),
    },
  });
  expect(notice()).toBeNull();
  await advance(10_000);
  await pair("data", "ctl", frame);
  await row({ started_at: new Date(0).toISOString() });
  await pair("data", "pty", frame);
  expect(notice()).toBeNull();
  await pair("close");
  // A new run starts the wait over.
  await advance(500);
  await advance(240);
  await pair("data", "ctl", frame);
  expect(notice()).toBeOnTheScreen();
  await row({ host_id: FIXTURE_IDS.workspace });
  expect(notice()).toBeNull();
  await waitFor(() => expect(jest.mocked(getHost)).toHaveBeenCalledWith(FIXTURE_IDS.workspace));
  await advance(241);
  await pair("data", "ctl", frame);
  expect(notice()).toBeOnTheScreen();
  mockSessionId = FIXTURE_IDS.agent;
  jest.mocked(getSession).mockResolvedValue({ ...session, id: mockSessionId });
  await screen.rerender(element());
  await waitFor(() => expect(screen.getByTestId("worker")).toBeOnTheScreen());
  expect(notice()).toBeNull();
});

/** Bring the current pair to ready, as the daemon does: both channels open,
 *  the ready event, and the first history answered. */
async function becomeReady(pair: Awaited<ReturnType<typeof openTerminal>>["pair"]) {
  await pair("open", "pty");
  await pair("open", "ctl");
  await pair("data", "ctl", {
    version: 1,
    kind: "event",
    event: "ready",
    upload_capability: "test",
    agent_generation: 1,
    upload_max_bytes: 20 * 1024 * 1024,
    upload_chunk_bytes: 48 * 1024,
  });
  const history = [...mockRootCommands]
    .reverse()
    .map(controlFrame)
    .find((request) => request?.operation === "history");
  if (!history) throw new Error("Missing history request");
  await pair("data", "ctl", {
    version: 1,
    kind: "response",
    operation: "history",
    request_id: history.request_id,
    ok: true,
    plain: false,
    pty_offset: 0,
    total_bytes: 1,
    chunks: 1,
  });
  await pair("data", "ctl", spctFrame(history.request_id, 0, true, Uint8Array.of(32)));
}

test("a terminal that has been ready says the host does not run its session, not 'Connection paused' (#190)", async () => {
  const { screen, advance, notice, pair } = await openTerminal();
  await becomeReady(pair);
  // Ready: no connection overlay of any kind.
  expect(screen.queryByTestId(/^connection-state-/)).toBeNull();
  // The session's process went with its host's last run: the channels close,
  // and the next attempt is answered with a refusal.
  await pair("close");
  await advance(500);
  expect(mockAttachments).toHaveLength(2);
  await pair("open", "ctl");
  await pair("data", "ctl", frame);
  await pair("close");
  expect(notice()).toBeOnTheScreen();
  expect(screen.getByText(hint)).toBeOnTheScreen();
  expect(screen.queryByText("Connection paused")).toBeNull();
  // The compact bar of a terminal that has drawn output, across its foot, not
  // a card over it: the output above stays on screen to copy.
  const bar = StyleSheet.flatten(
    screen.getByTestId("connection-state-reconnecting").props["style"],
  ) as ViewStyle;
  expect(bar.bottom).toBe(0);
  expect(bar.top).toBeUndefined();
  expect(screen.getByTestId("worker")).toBeOnTheScreen();
  await screen.unmount();
});

test("a session the server no longer has takes its terminal with it; nothing attaches again (#189)", async () => {
  const { screen, session, advance, notice, pair } = await openTerminal();
  try {
    await pair("open", "ctl");
    await pair("data", "ctl", frame);
    await pair("close");
    expect(notice()).toBeOnTheScreen();
    // Closed on another device: its data frame refetches the row, and the
    // server answers that the session does not exist.
    jest
      .mocked(getSession)
      .mockRejectedValue(new ApiError(404, "http_404", "session not found", "session not found"));
    await act(() => screen.queryClient.invalidateQueries({ queryKey: qk.session(session.id) }));
    await advance(1);
    expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
    expect(screen.queryByTestId("worker")).toBeNull();
    const attempts = mockAttachments.length;
    await advance(60 * 60_000);
    expect(mockAttachments).toHaveLength(attempts);
    await screen.unmount();
  } finally {
    jest.mocked(getSession).mockResolvedValue(session);
  }
});

/** The pair's channels closed by native since `from`: what a terminal
 *  closing its transport sends. */
const closesSince = (from: number) =>
  mockRootCommands
    .slice(from)
    .filter((command) => command.type === "pair-command" && command.event === "close");

describe("a lookup that fails on a refetch (#200)", () => {
  // Only the server's own answer that the session does not exist says it is
  // gone; anything else says nothing about the session.
  test.each([
    ["a network error", new TypeError("Network request failed")],
    ["a 5xx", new ApiError(503, "http_503", "Service Unavailable")],
    ["a 404 from anything but the sessions route", new ApiError(404, "http_404", "Not Found")],
  ])("%s keeps the working terminal and its transport", async (_kind, failure) => {
    const { screen, session, advance, pair } = await openTerminal();
    try {
      await becomeReady(pair);
      const worker = screen.getByTestId("worker");
      const attachments = mockAttachments.length;
      const sent = mockRootCommands.length;
      // A host data frame, or a return to the app, refetches the row.
      jest.mocked(getSession).mockRejectedValue(failure);
      await act(() => screen.queryClient.invalidateQueries({ queryKey: qk.session(session.id) }));
      await advance(1);
      expect(screen.queryClient.getQueryState(qk.session(session.id))?.error).toBe(failure);
      expect(screen.queryByText("Terminal unavailable")).toBeNull();
      expect(screen.getByTestId("worker")).toBe(worker);
      expect(screen.queryByTestId(/^connection-state-/)).toBeNull();
      expect(closesSince(sent)).toEqual([]);
      // The next refetch that answers changes nothing either.
      jest.mocked(getSession).mockResolvedValue(session);
      await act(() => screen.queryClient.invalidateQueries({ queryKey: qk.session(session.id) }));
      await advance(1);
      expect(screen.getByTestId("worker")).toBe(worker);
      expect(mockAttachments).toHaveLength(attachments);
      expect(closesSince(sent)).toEqual([]);
      await screen.unmount();
    } finally {
      jest.mocked(getSession).mockResolvedValue(session);
    }
  });

  test.each([401, 403])("a %i on a refetch takes the terminal away, as before", async (status) => {
    const { screen, session, advance } = await openTerminal();
    try {
      jest
        .mocked(getSession)
        .mockRejectedValue(new ApiError(status, `http_${status}`, "Not allowed"));
      await act(() => screen.queryClient.invalidateQueries({ queryKey: qk.session(session.id) }));
      await advance(1);
      expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
      expect(screen.getByText("Not allowed")).toBeOnTheScreen();
      expect(screen.queryByTestId("worker")).toBeNull();
      await screen.unmount();
    } finally {
      jest.mocked(getSession).mockResolvedValue(session);
    }
  });

  test("with the app's one retry, the server's 404 takes the terminal at its first answer; another failure keeps it through the retry", async () => {
    const queryClient = createTestQueryClient({
      defaultOptions: { queries: { retry: 1, gcTime: Number.POSITIVE_INFINITY } },
    });
    const { screen, session, advance } = await openTerminal({ queryClient });
    // Not awaited: a refetch that retries settles only after its retry's wait.
    const refetch = () =>
      act(() => {
        void queryClient.invalidateQueries({ queryKey: qk.session(session.id) });
      });
    try {
      const worker = screen.getByTestId("worker");
      const lookups = jest.mocked(getSession).mock.calls.length;
      jest.mocked(getSession).mockRejectedValue(new TypeError("Network request failed"));
      await refetch();
      await advance(5_000);
      expect(jest.mocked(getSession).mock.calls.length).toBe(lookups + 2);
      expect(queryClient.getQueryState(qk.session(session.id))?.status).toBe("error");
      expect(screen.getByTestId("worker")).toBe(worker);

      jest
        .mocked(getSession)
        .mockRejectedValue(new ApiError(404, "http_404", "session not found", "session not found"));
      await refetch();
      await advance(1);
      // Its retry has not run yet; the answer is already in.
      expect(queryClient.getQueryState(qk.session(session.id))?.fetchStatus).toBe("fetching");
      expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
      expect(screen.getByText("session not found")).toBeOnTheScreen();
      expect(screen.queryByTestId("worker")).toBeNull();
      await screen.unmount();
    } finally {
      jest.mocked(getSession).mockResolvedValue(session);
      queryClient.clear();
    }
  });
});

test("a first lookup that fails shows 'Terminal unavailable' with Retry, as before", async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockAttachments.length = mockRootCommands.length = 0;
  mockSessionId = FIXTURE_IDS.session;
  AppState.currentState = "active";
  const session = makeSession();
  jest.mocked(getSession).mockRejectedValue(new TypeError("Network request failed"));
  // Retry refetches the host query it has, still keyed to no host: the server
  // has no host without an id.
  jest.mocked(getHost).mockImplementation(async (id) => {
    if (!id) throw new ApiError(404, "http_404", "Not Found");
    return makeHost({ id });
  });
  try {
    const screen = await renderWithProviders(terminalScreen());
    await act(() => jest.advanceTimersByTimeAsync(1));
    expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
    expect(screen.getByText("Network request failed")).toBeOnTheScreen();
    expect(screen.queryByTestId("worker")).toBeNull();
    jest.mocked(getSession).mockResolvedValue(session);
    await fireEvent.press(screen.getByText("Retry"));
    await act(() => jest.advanceTimersByTimeAsync(1));
    expect(screen.getByTestId("worker")).toBeOnTheScreen();
    expect(screen.queryByText("Terminal unavailable")).toBeNull();
    await screen.unmount();
  } finally {
    jest.mocked(getSession).mockResolvedValue(session);
  }
});

describe("what the server says is gone stays gone until a newer lookup of it succeeds (#200)", () => {
  const SESSION_GONE = new ApiError(404, "http_404", "session not found", "session not found");
  const HOST_GONE = new ApiError(404, "http_404", "host not found", "host not found");
  const SERVER_RESTARTING = new ApiError(503, "http_503", "Service Unavailable");
  const OFFLINE = new TypeError("Network request failed");

  test("a session's 404, then a 503 and a network error: still unavailable, no further attach; then a lookup that succeeds allows the terminal again", async () => {
    const { screen, session, advance } = await openTerminal();
    const refetch = () =>
      act(() => screen.queryClient.invalidateQueries({ queryKey: qk.session(session.id) }));
    try {
      jest.mocked(getSession).mockRejectedValue(SESSION_GONE);
      await refetch();
      await advance(1);
      expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
      const attempts = mockAttachments.length;
      // On return to the app, or a network change, or Retry while the server
      // restarts or the phone is offline.
      for (const failure of [SERVER_RESTARTING, OFFLINE]) {
        jest.mocked(getSession).mockRejectedValue(failure);
        await refetch();
        await advance(1);
        expect(screen.queryClient.getQueryState(qk.session(session.id))?.error).toBe(failure);
        expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
        expect(screen.getByText("session not found")).toBeOnTheScreen();
        expect(screen.queryByTestId("worker")).toBeNull();
      }
      await advance(60_000);
      expect(mockAttachments).toHaveLength(attempts);

      jest.mocked(getSession).mockResolvedValue(session);
      await fireEvent.press(screen.getByText("Retry"));
      await advance(1);
      expect(screen.queryByText("Terminal unavailable")).toBeNull();
      expect(screen.getByTestId("worker")).toBeOnTheScreen();
      expect(mockAttachments.length).toBeGreaterThan(attempts);
      await screen.unmount();
    } finally {
      jest.mocked(getSession).mockResolvedValue(session);
    }
  });

  test("with the app's one retry, a 404 then a 503 on its retry stays unavailable, with no further attach", async () => {
    const queryClient = createTestQueryClient({
      defaultOptions: { queries: { retry: 1, gcTime: Number.POSITIVE_INFINITY } },
    });
    const { screen, session, advance } = await openTerminal({ queryClient });
    try {
      jest
        .mocked(getSession)
        .mockRejectedValueOnce(SESSION_GONE)
        .mockRejectedValue(SERVER_RESTARTING);
      await act(() => {
        void queryClient.invalidateQueries({ queryKey: qk.session(session.id) });
      });
      await advance(1);
      expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
      const attempts = mockAttachments.length;
      await advance(5_000);
      expect(queryClient.getQueryState(qk.session(session.id))?.error).toBe(SERVER_RESTARTING);
      expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
      expect(screen.queryByTestId("worker")).toBeNull();
      await advance(60_000);
      expect(mockAttachments).toHaveLength(attempts);
      await screen.unmount();
    } finally {
      jest.mocked(getSession).mockResolvedValue(session);
      queryClient.clear();
    }
  });

  test("a host's 404 takes its terminal, keeps it through a 503, and a lookup that succeeds allows it again", async () => {
    const { screen, session, advance } = await openTerminal();
    // A host's deletion says so only for the host: its row is refetched, the
    // session's is not.
    const hostsChanged = () =>
      act(() => screen.queryClient.invalidateQueries({ queryKey: ["host"] }));
    try {
      jest.mocked(getHost).mockRejectedValue(HOST_GONE);
      await hostsChanged();
      await advance(1);
      expect(screen.getByText("Terminal unavailable")).toBeOnTheScreen();
      expect(screen.getByText("host not found")).toBeOnTheScreen();
      expect(screen.queryByTestId("worker")).toBeNull();
      const attempts = mockAttachments.length;

      jest.mocked(getHost).mockRejectedValue(SERVER_RESTARTING);
      await hostsChanged();
      await advance(1);
      expect(screen.queryClient.getQueryState(qk.host(session.host_id))?.error).toBe(
        SERVER_RESTARTING,
      );
      expect(screen.getByText("host not found")).toBeOnTheScreen();
      await advance(60_000);
      expect(mockAttachments).toHaveLength(attempts);

      jest.mocked(getHost).mockImplementation(async (id) => makeHost({ id }));
      await fireEvent.press(screen.getByText("Retry"));
      await advance(1);
      expect(screen.queryByText("Terminal unavailable")).toBeNull();
      expect(screen.getByTestId("worker")).toBeOnTheScreen();
      await screen.unmount();
    } finally {
      jest.mocked(getHost).mockImplementation(async (id) => makeHost({ id }));
    }
  });
});

describe("a session its host has lost restarts by itself", () => {
  // The host's daemon has reported every exit since before the session started.
  const reliable = { reliable_exit_reports_since: "2026-08-21T00:00:00.000Z" };
  beforeEach(() => resetLostSessionRestartsCache());
  afterAll(() => resetLostSessionRestartsCache());

  test("a refusal on a reliable host: one re-check, then exactly one restart naming the run", async () => {
    const { screen, session, advance, notice, pair } = await openTerminal({ host: reliable });
    jest.mocked(restartSession).mockResolvedValue({
      ...session,
      status: "starting",
      started_at: "2026-08-22T00:05:00.000Z",
    });
    expect(getSession).toHaveBeenCalledTimes(1);
    await pair("open", "ctl");
    await pair("data", "ctl", frame);
    await waitFor(() => expect(restartSession).toHaveBeenCalledTimes(1));
    expect(restartSession).toHaveBeenCalledWith(session.id, session.started_at);
    // The opening read, the re-check, and the restart's own read.
    expect(getSession).toHaveBeenCalledTimes(3);
    await advance(1_000);
    expect(restartSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Session restarted.")).toBeOnTheScreen();
    expect(notice()).toBeNull();
  });

  test("a host that does not say since when its exits are reliable: nothing by itself", async () => {
    const { advance, notice, pair } = await openTerminal();
    await pair("open", "ctl");
    await pair("data", "ctl", frame);
    expect(notice()).toBeOnTheScreen();
    await advance(1_000);
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(restartSession).not.toHaveBeenCalled();
    expect(notice()).toBeOnTheScreen();
  });

  test("a refusal of an earlier run does not count for the run that replaced it", async () => {
    // Run 1 started before the host's reliable daemon: refused, and left alone.
    const { screen, session, advance, notice, pair } = await openTerminal({
      host: { reliable_exit_reports_since: "2026-08-22T00:01:00.000Z" },
    });
    await pair("open", "ctl");
    await pair("data", "ctl", frame);
    expect(notice()).toBeOnTheScreen();
    await advance(1_000);
    expect(restartSession).not.toHaveBeenCalled();
    // Another device restarted it: run 2 runs, and nothing has refused it.
    await act(() =>
      screen.queryClient.setQueryData(qk.session(session.id), {
        ...session,
        started_at: "2026-08-22T00:02:00.000Z",
      }),
    );
    await advance(1_000);
    expect(notice()).toBeNull();
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(restartSession).not.toHaveBeenCalled();
  });
});
