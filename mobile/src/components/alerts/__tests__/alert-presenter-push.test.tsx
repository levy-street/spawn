import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react-native";
import { AlertPresenter } from "@/components/alerts/alert-presenter";
import { authToken } from "@/data/api/auth-token";
import { registerForPushNotifications } from "@/lib/push";

jest.mock("expo-router", () => ({
  usePathname: () => "/workspaces",
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/components/ui/toast", () => ({ useToast: () => ({}) }));
jest.mock("@/lib/auth-gate", () => ({
  useAuthenticatedAccount: () => ({ accountId: "account-1", ready: true }),
}));
jest.mock("@/data/queries/settings", () => ({ useMeSettingsQuery: () => ({}) }));
jest.mock("@/data/queries/pairing", () => ({
  useRegisteredPhone: () => ({ data: { id: "device-1" } }),
}));
jest.mock("@/lib/notifications", () => ({
  configureLocalNotifications: jest.fn(),
  consumeLastLocalNotificationResponse: jest.fn(() => null),
  consumeLastApprovalNotificationResponse: jest.fn(() => null),
  hydrateNotificationPreferences: jest.fn(async () => ({ system: true })),
  subscribeToLocalNotificationResponses: jest.fn(() => jest.fn()),
}));
jest.mock("@/lib/push", () => ({
  registerForPushNotifications: jest.fn(),
  subscribePushRegistrationRequests: jest.fn(() => jest.fn()),
}));

test("a new session registers this phone again, without asking for permission", async () => {
  const view = await render(
    <QueryClientProvider client={new QueryClient()}>
      <AlertPresenter />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(registerForPushNotifications).toHaveBeenCalledTimes(1));

  await act(() => authToken.set("the-session-after-signing-out-everywhere"));
  await waitFor(() => expect(registerForPushNotifications).toHaveBeenCalledTimes(2));
  expect(registerForPushNotifications).toHaveBeenLastCalledWith({
    ask: false,
    browserDeviceId: "device-1",
  });

  await view.unmount();
  await authToken.set("another");
  expect(registerForPushNotifications).toHaveBeenCalledTimes(2);
});
