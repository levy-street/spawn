import { fireEvent, waitFor } from "@testing-library/react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { LinkedSignIns } from "@/components/settings/linked-sign-ins";
import { ApiError } from "@/data/api/client";
import { listLinkedSignIns, removeLinkedSignIn } from "@/data/api/endpoints/auth";
import type { LinkedSignIn } from "@/data/api/schemas/auth";
import { renderWithProviders } from "../../../../tests/render";

const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("@/components/ui/toast", () => ({ useToast: () => mockToast }));
jest.mock("@/data/api/endpoints/auth", () => ({
  listLinkedSignIns: jest.fn(),
  removeLinkedSignIn: jest.fn(),
}));

const GOOGLE: LinkedSignIn = {
  id: "identity-1",
  provider: "google",
  name: "Google",
  email: "someone@example.org",
  created_at: "2026-01-02T12:00:00Z",
  last_login_at: "2026-02-03T12:00:00Z",
};
const day = (value: string) => new Date(value).toLocaleDateString();

function show() {
  return renderWithProviders(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
      }}
    >
      <LinkedSignIns accountId="account-1" accountEmail="owner@example.com" />
    </SafeAreaProvider>,
  );
}

async function pressRemove(screen: Awaited<ReturnType<typeof show>>) {
  await fireEvent.press(
    await screen.findByRole("button", { name: "Remove Google someone@example.org" }),
  );
  expect(removeLinkedSignIn).not.toHaveBeenCalled();
  expect(screen.getByText(/This one stays signed in\./)).toBeOnTheScreen();
  await fireEvent.press(screen.getByRole("button", { name: "Remove" }));
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(removeLinkedSignIn).mockReset();
  jest.mocked(listLinkedSignIns).mockReset().mockResolvedValue([GOOGLE]);
});

test("lists each one and removes it after a confirmation", async () => {
  const screen = await show();
  expect(
    await screen.findByText(
      `someone@example.org\nadded ${day(GOOGLE.created_at)} · last used ${day(GOOGLE.last_login_at ?? "")}`,
    ),
  ).toBeOnTheScreen();

  jest.mocked(removeLinkedSignIn).mockResolvedValue({ access_token: "fresh" });
  jest.mocked(listLinkedSignIns).mockResolvedValue([]);
  await pressRemove(screen);
  await screen.findByText("No linked sign-ins.");
  expect(removeLinkedSignIn).toHaveBeenCalledWith("identity-1", undefined);
  expect(mockToast.success).toHaveBeenCalledWith("Google sign-in removed.", {
    detail: "Other devices were signed out.",
  });
});

test("says that one on the account's own address can come back", async () => {
  const own =
    /It uses this account's own email address.*signing in with Google can link it again\./;
  const other = await show();
  await fireEvent.press(
    await other.findByRole("button", { name: "Remove Google someone@example.org" }),
  );
  expect(other.getByText(/This one stays signed in\./)).toBeOnTheScreen();
  expect(other.queryByText(own)).toBeNull();
  await other.unmount();

  jest.mocked(listLinkedSignIns).mockResolvedValue([{ ...GOOGLE, email: "Owner@Example.com" }]);
  const screen = await show();
  await fireEvent.press(
    await screen.findByRole("button", { name: "Remove Google Owner@Example.com" }),
  );
  expect(screen.getByText(own)).toBeOnTheScreen();
});

test("asks for the password only when the server needs it", async () => {
  const screen = await show();
  jest
    .mocked(removeLinkedSignIn)
    .mockRejectedValueOnce(new ApiError(403, "password_required", "Why it is needed."))
    .mockRejectedValueOnce(new ApiError(403, "password_incorrect", "That password is not correct."))
    .mockResolvedValueOnce({ access_token: "fresh" });
  await screen.findByText("Google");
  expect(screen.queryByTestId("linked-sign-in-password")).toBeNull();
  await pressRemove(screen);

  await screen.findByText("Why it is needed.");
  const field = screen.getByLabelText("Account password");
  const submit = screen.getByRole("button", { name: "Remove Google sign-in" });
  expect(submit).toBeDisabled();
  await fireEvent.changeText(field, "wrong");
  await fireEvent.press(submit);
  await screen.findByText("That password is not correct.");
  await fireEvent.changeText(field, "right");
  await fireEvent.press(submit);
  await waitFor(() => expect(screen.queryByTestId("linked-sign-in-password")).toBeNull());
  expect(removeLinkedSignIn).toHaveBeenLastCalledWith("identity-1", "right");
});

test("says when it cannot load, when the server is older, and when one is already gone", async () => {
  jest
    .mocked(listLinkedSignIns)
    .mockRejectedValueOnce(new ApiError(500, "http_500", "broken"))
    .mockRejectedValueOnce(new ApiError(404, "http_404", "Not Found"));
  const screen = await show();
  await screen.findByText("Could not load linked sign-ins.");
  await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("Not available on this server yet.");
  await screen.unmount();

  const again = await show();
  jest
    .mocked(removeLinkedSignIn)
    .mockRejectedValueOnce(new ApiError(404, "http_404", "This sign-in is not linked."));
  await pressRemove(again);
  await waitFor(() =>
    expect(mockToast.error).toHaveBeenCalledWith("Could not remove this sign-in", {
      detail: "This sign-in is not linked.",
    }),
  );
  await waitFor(() => expect(listLinkedSignIns).toHaveBeenCalledTimes(4));
});
