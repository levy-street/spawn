import { fireEvent, render, screen } from "@testing-library/react-native";

import { TerminalNotice } from "@/components/terminal-ui/terminal-notice";
import { ThemeProvider } from "@/theme";

describe("TerminalNotice", () => {
  test("a plain notice (the transfers one) renders as before: no Dismiss, not compact", async () => {
    await render(
      <ThemeProvider>
        <TerminalNotice message="Uploaded notes.txt" />
      </ThemeProvider>,
    );
    expect(screen.getByText("Uploaded notes.txt")).toBeOnTheScreen();
    expect(screen.getByTestId("terminal-notice")).toBeOnTheScreen();
    expect(screen.queryByTestId("terminal-notice-compact")).toBeNull();
    expect(screen.queryByLabelText("Dismiss")).toBeNull();
    expect(screen.queryByTestId("terminal-notice-action")).toBeNull();
  });

  test("nothing without a message", async () => {
    await render(
      <ThemeProvider>
        <TerminalNotice message={null} onDismiss={jest.fn()} />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("terminal-notice")).toBeNull();
    expect(screen.queryByTestId("terminal-notice-compact")).toBeNull();
  });

  test("with a dismiss, Dismiss calls it and not the action", async () => {
    const onDismiss = jest.fn();
    const onPress = jest.fn();
    await render(
      <ThemeProvider>
        <TerminalNotice
          accessibilityMessage="Claude Code installed an update."
          action={{ label: "Restart", accessibilityLabel: "Restart Claude Code", onPress }}
          compact
          message="Update installed"
          onDismiss={onDismiss}
        />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("terminal-notice-compact")).toBeOnTheScreen();
    fireEvent.press(screen.getByLabelText("Dismiss"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onPress).not.toHaveBeenCalled();
    fireEvent.press(screen.getByLabelText("Restart Claude Code"));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});
