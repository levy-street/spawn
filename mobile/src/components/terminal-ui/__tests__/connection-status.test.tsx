import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { StyleSheet, type ViewStyle } from "react-native";

import { ConnectionStateOverlay } from "@/components/terminal-ui/connection-status";
import { useConnectionStore } from "@/data/stores/connection";
import { ThemeProvider } from "@/theme";

function bannerStyle(testID: string): ViewStyle {
  return StyleSheet.flatten(screen.getByTestId(testID).props["style"]) as ViewStyle;
}

describe("the connection banner over a terminal that has been ready", () => {
  test("reads as a bar across the foot, not a floating card", async () => {
    await render(
      <ThemeProvider>
        <ConnectionStateOverlay hasEverBeenReady onRetry={jest.fn()} state="connecting" />
      </ThemeProvider>,
    );

    const style = bannerStyle("connection-state-connecting");
    expect(style.borderRadius).toBeUndefined();
    expect(style.borderWidth).toBeUndefined();
    expect(style.borderTopWidth).toBe(1);
    expect(style.left).toBe(0);
    expect(style.right).toBe(0);
    expect(style.bottom).toBe(0);
  });

  test("a slow first attachment shows its status after the grace period", async () => {
    jest.useFakeTimers();
    const view = await render(
      <ThemeProvider>
        <ConnectionStateOverlay hasEverBeenReady={false} onRetry={jest.fn()} state="connecting" />
      </ThemeProvider>,
    );

    expect(screen.queryByTestId("connection-state-connecting")).toBeNull();
    await act(() => jest.advanceTimersByTime(240));
    const style = bannerStyle("connection-state-connecting");
    expect(style.borderTopWidth).toBe(0);
    expect(style.position).toBe("absolute");
    await view.unmount();
    jest.useRealTimers();
  });

  test("a first attachment that finishes promptly never flashes a connecting screen", async () => {
    jest.useFakeTimers();
    const view = await render(
      <ThemeProvider>
        <ConnectionStateOverlay hasEverBeenReady={false} onRetry={jest.fn()} state="connecting" />
      </ThemeProvider>,
    );
    await act(() => jest.advanceTimersByTime(120));
    await view.rerender(
      <ThemeProvider>
        <ConnectionStateOverlay hasEverBeenReady onRetry={jest.fn()} state="ready" />
      </ThemeProvider>,
    );
    await act(() => jest.advanceTimersByTime(500));
    expect(screen.queryByTestId("connection-state-connecting")).toBeNull();
    await view.unmount();
    jest.useRealTimers();
  });

  test("a slower first render on a ready host shows a compact opening status", async () => {
    jest.useFakeTimers();
    const view = await render(
      <ThemeProvider>
        <ConnectionStateOverlay
          sharedConnectionReady
          hasEverBeenReady={false}
          onRetry={jest.fn()}
          state="connecting"
        />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("connection-state-connecting")).toBeNull();
    await act(() => jest.advanceTimersByTime(500));
    expect(screen.getByText("Opening terminal")).toBeOnTheScreen();
    const style = bannerStyle("connection-state-connecting");
    expect(style.borderTopWidth).toBe(1);
    expect(style.bottom).toBe(0);
    expect(style.top).toBeUndefined();
    await view.unmount();
    jest.useRealTimers();
  });
});

describe("a terminal blocked on this device's approval", () => {
  // The refusal's code does not survive: once the transport has failed, the
  // next open throws plainly, and that uncoded message is the newest error the
  // banner sees. Reading only that dropped the ceremony and left "Connection
  // failed" in front of someone whose approval was already in flight.
  const STALE = {
    code: "transport_open",
    message: "Terminal transport is in a failed state.",
    retryable: true,
  };

  test("keeps the ceremony and says what is actually being waited on", async () => {
    await render(
      <ThemeProvider>
        <ConnectionStateOverlay
          awaitingApproval
          error={STALE}
          hasEverBeenReady={false}
          onDeviceTrust={jest.fn()}
          onRetry={jest.fn()}
          state="failed"
        />
      </ThemeProvider>,
    );

    expect(screen.getByText("Waiting for approval")).toBeOnTheScreen();
    expect(screen.getByText(/reconnects on its own/i)).toBeOnTheScreen();
    expect(screen.getByText("Approve this device")).toBeOnTheScreen();
    expect(screen.queryByText("Connection failed")).toBeNull();
  });

  test("a host with no room is not a host that has not approved this device", async () => {
    const noRoom = "This host has no room for another connection right now. SPAWN D keeps trying.";
    await render(
      <ThemeProvider>
        <ConnectionStateOverlay
          error={{ code: "host_no_room", message: noRoom, retryable: true }}
          hasEverBeenReady={false}
          onDeviceTrust={jest.fn()}
          onRetry={jest.fn()}
          state="reconnecting"
        />
      </ThemeProvider>,
    );

    expect(screen.getByText(noRoom)).toBeOnTheScreen();
    expect(screen.queryByText("Waiting for approval")).toBeNull();
    expect(screen.queryByText("Approve this device")).toBeNull();
  });

  test("an ordinary failure is still an ordinary failure", async () => {
    await render(
      <ThemeProvider>
        <ConnectionStateOverlay
          error={STALE}
          hasEverBeenReady={false}
          onDeviceTrust={jest.fn()}
          onRetry={jest.fn()}
          state="failed"
        />
      </ThemeProvider>,
    );

    expect(screen.getByText("Connection failed")).toBeOnTheScreen();
    expect(screen.getByText(STALE.message)).toBeOnTheScreen();
    expect(screen.queryByText("Approve this device")).toBeNull();
  });
});

describe("a terminal that has drawn nothing, on a host SPAWN D cannot open terminals on", () => {
  const HOST = "00112233-4455-6677-8899-aabbccddeeff";
  const CANNOT_OPEN = {
    code: "cannot_open_terminals",
    message: "SPAWN D can't open terminals on this host right now. It keeps trying.",
    retryable: true,
  };

  test("offers the host connection's own Retry, the one on the host's card", async () => {
    const retry = jest.fn();
    useConnectionStore.getState().setHostRetry(HOST, retry);
    let view: Awaited<ReturnType<typeof render>> | undefined;
    try {
      view = await render(
        <ThemeProvider>
          <ConnectionStateOverlay
            error={CANNOT_OPEN}
            hasEverBeenReady={false}
            hostId={HOST}
            onRetry={jest.fn()}
            sharedConnectionUnavailable
            state="reconnecting"
          />
        </ThemeProvider>,
      );
      expect(screen.getByText(CANNOT_OPEN.message)).toBeOnTheScreen();
      await fireEvent.press(screen.getByRole("button", { name: "Retry connection" }));
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      // Unmounted first: putting the store back is then no update to anything.
      await view?.unmount();
      useConnectionStore.getState().setHostRetry(HOST, null);
    }
  });

  test("offers no more than before for any other notice, or once the terminal has drawn", async () => {
    useConnectionStore.getState().setHostRetry(HOST, jest.fn());
    let view: Awaited<ReturnType<typeof render>> | undefined;
    try {
      view = await render(
        <ThemeProvider>
          <ConnectionStateOverlay
            error={{ code: "connection_lost", message: "Lost.", retryable: true }}
            hasEverBeenReady={false}
            hostId={HOST}
            onRetry={jest.fn()}
            sharedConnectionUnavailable
            state="reconnecting"
          />
        </ThemeProvider>,
      );
      expect(screen.queryByText("Retry")).toBeNull();
      await view.rerender(
        <ThemeProvider>
          <ConnectionStateOverlay
            error={CANNOT_OPEN}
            hasEverBeenReady
            hostId={HOST}
            onRetry={jest.fn()}
            sharedConnectionUnavailable
            state="reconnecting"
          />
        </ThemeProvider>,
      );
      expect(screen.getByText("Connection paused")).toBeOnTheScreen();
      expect(screen.queryByText("Retry")).toBeNull();
    } finally {
      await view?.unmount();
      useConnectionStore.getState().setHostRetry(HOST, null);
    }
  });
});

test("shared host reconnect leaves copying available and keeps Retry at host level", async () => {
  await render(
    <ThemeProvider>
      <ConnectionStateOverlay
        hasEverBeenReady
        sharedConnectionUnavailable
        onRetry={jest.fn()}
        state="failed"
      />
    </ThemeProvider>,
  );
  expect(screen.getByText("Connection paused")).toBeOnTheScreen();
  expect(screen.getByText("Your terminal output is still available to copy.")).toBeOnTheScreen();
  expect(screen.queryByText("Retry")).toBeNull();
  expect(screen.getByTestId("connection-state-failed").props["pointerEvents"]).toBe("none");
});

describe("a terminal that has been ready, whose host does not run its session (#190)", () => {
  const NOTICE = "This session is no longer running on the host.";
  const HINT = "Choose Restart from the window menu to start it again.";

  function overlayWith(props: {
    notRunningNotice?: string;
    sharedConnectionUnavailable?: boolean;
  }) {
    return (
      <ThemeProvider>
        <ConnectionStateOverlay
          hasEverBeenReady
          onRetry={jest.fn()}
          sharedConnectionReady={!props.sharedConnectionUnavailable}
          state="reconnecting"
          {...props}
        />
      </ThemeProvider>
    );
  }

  test("says so in the bar at the foot, never 'Connection paused'", async () => {
    const view = await render(overlayWith({ notRunningNotice: NOTICE }));
    expect(screen.getByText(NOTICE)).toBeOnTheScreen();
    expect(screen.getByText(HINT)).toBeOnTheScreen();
    expect(screen.queryByText("Connection paused")).toBeNull();
    // A bar across the foot, not a card over the output: what was drawn
    // above it stays on screen to select and copy.
    const style = bannerStyle("connection-state-reconnecting");
    expect(style.bottom).toBe(0);
    expect(style.top).toBeUndefined();

    // Read while the host's connection is reported down, the notice still
    // wins, and touches pass through as they do under "Connection paused".
    await view.rerender(
      overlayWith({ notRunningNotice: NOTICE, sharedConnectionUnavailable: true }),
    );
    expect(screen.getByText(NOTICE)).toBeOnTheScreen();
    expect(screen.queryByText("Connection paused")).toBeNull();
    expect(screen.getByTestId("connection-state-reconnecting").props["pointerEvents"]).toBe("none");

    // Without that answer, a host connection that is down is "Connection paused" as before.
    await view.rerender(overlayWith({ sharedConnectionUnavailable: true }));
    expect(screen.getByText("Connection paused")).toBeOnTheScreen();
    expect(screen.getByText("Your terminal output is still available to copy.")).toBeOnTheScreen();
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(screen.getByTestId("connection-state-reconnecting").props["pointerEvents"]).toBe("none");
  });
});

describe("a terminal whose connection could not be started on this device", () => {
  const HOST = "00112233-4455-6677-8899-aabbccddeeff";
  const failure = (code: string) => ({ code, message: "Could not start.", retryable: false });

  test.each([
    ["worker_not_ready", "failed", "host"],
    ["terminal_not_ready", "closed", "terminal"],
  ] as const)(
    "%s offers the Retry that loads it again, also once it has drawn, and is not said meanwhile",
    async (code, state, owner) => {
      const retries = { host: jest.fn(), terminal: jest.fn() };
      useConnectionStore.getState().setHostRetry(HOST, retries.host);
      const overlay = (next: "failed" | "closed" | "reconnecting") => (
        <ThemeProvider>
          <ConnectionStateOverlay
            error={failure(code)}
            hasEverBeenReady
            hostId={HOST}
            onRetry={retries.terminal}
            sharedConnectionUnavailable
            state={next}
          />
        </ThemeProvider>
      );
      const view = await render(overlay(state));
      try {
        expect(screen.getByText("Could not start.")).toBeOnTheScreen();
        await fireEvent.press(screen.getByText("Retry"));
        expect(retries[owner]).toHaveBeenCalledTimes(1);
        await view.rerender(overlay("reconnecting"));
        expect(screen.queryByText("Could not start.")).toBeNull();
        expect(screen.queryByText("Retry")).toBeNull();
      } finally {
        await view.unmount();
        useConnectionStore.getState().setHostRetry(HOST, null);
      }
    },
  );
});
