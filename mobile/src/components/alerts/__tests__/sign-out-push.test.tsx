import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react-native";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { AlertPresenter } from "@/components/alerts/alert-presenter";
import { authToken } from "@/data/api/auth-token";
import { setBaseUrl } from "@/data/api/config";
import { logOut } from "@/data/api/endpoints/auth";
import { requestPushRegistration, resetPushRegistration } from "@/lib/push";

// Signing out, through the real endpoint, token store and push code: only the
// network and the system's own push calls are stood in for.

jest.mock("expo-router", () => ({
  usePathname: () => "/workspaces",
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("expo-constants", () => ({
  __esModule: true,
  default: { expoConfig: { extra: { eas: { projectId: "project-abc" } } }, easConfig: null },
}));
jest.mock("expo-notifications", () => ({
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(),
  setNotificationChannelAsync: jest.fn(),
  AndroidImportance: { HIGH: 4 },
}));
jest.mock("@/components/ui/toast", () => ({ useToast: () => ({}) }));
jest.mock("@/lib/auth-gate", () => ({
  useAuthenticatedAccount: () => ({ accountId: "account-1", ready: true }),
}));
jest.mock("@/data/queries/settings", () => ({ useMeSettingsQuery: () => ({}) }));
jest.mock("@/data/queries/pairing", () => ({ useRegisteredPhone: () => ({}) }));
jest.mock("@/lib/notifications", () => ({
  configureLocalNotifications: jest.fn(),
  consumeLastLocalNotificationResponse: jest.fn(() => null),
  consumeLastApprovalNotificationResponse: jest.fn(() => null),
  hydrateNotificationPreferences: jest.fn(async () => ({ system: true })),
  subscribeToLocalNotificationResponses: jest.fn(() => jest.fn()),
}));

const PUSH_TOKEN = "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]";
const DEVICE = {
  id: "d-1",
  platform: "ios",
  label: null,
  created_at: "2026-08-24T00:00:00Z",
  last_seen_at: "2026-08-24T00:00:00Z",
};
const stored = new Map<string, string>();
/** Whose alerts the server sends to this phone, by origin. */
const alertsFor = new Map<string, string>();
/** Runs while the server has a request and has not acted on it. */
let arriving: (call: string) => Promise<void> | void;
let calls: string[];
let origin: string;
let sequence = 0;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

/** Tokens are "<account>" or "<account>:<renewal>". */
async function server(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const method = init.method ?? "GET";
  const account = (new Headers(init.headers).get("Authorization") ?? "").slice(7).split(":")[0];
  const call = `${method} ${url.pathname.split("/").slice(0, 4).join("/")}`;
  calls.push(call);
  await arriving(call);
  let cookie: string | null = null;
  if (call === "POST /api/notifications/devices") alertsFor.set(url.origin, account ?? "");
  if (call === "DELETE /api/notifications/devices") {
    if (alertsFor.get(url.origin) === account) alertsFor.delete(url.origin);
    cookie = `spawn_session=${account}:renewed; Path=/`;
  }
  const status = method === "POST" && call.endsWith("devices") ? 200 : 204;
  return {
    ok: true,
    status,
    statusText: "",
    headers: { get: (name: string) => (name.toLowerCase() === "set-cookie" ? cookie : null) },
    json: async () => DEVICE,
  } as unknown as Response;
}

/** Long enough for anything already started to reach the server. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
const registrations = () => calls.filter((call) => call.startsWith("POST /api/notif")).length;

async function signedIn() {
  await authToken.set("first");
  const view = await render(
    <QueryClientProvider client={new QueryClient()}>
      <AlertPresenter />
    </QueryClientProvider>,
  );
  return view;
}

beforeEach(async () => {
  jest.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => stored.get(key) ?? null);
  jest.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    stored.set(key, value);
  });
  jest.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    stored.delete(key);
  });
  stored.clear();
  alertsFor.clear();
  calls = [];
  arriving = () => undefined;
  jest.mocked(Notifications.getPermissionsAsync).mockResolvedValue({ status: "granted" } as never);
  jest
    .mocked(Notifications.getExpoPushTokenAsync)
    .mockReset()
    .mockResolvedValue({ data: PUSH_TOKEN } as never);
  globalThis.fetch = server as typeof fetch;
  resetPushRegistration();
  origin = `https://sign-out-${++sequence}.spawn.test`;
  await setBaseUrl(origin);
});

test("a session renewed while signing out does not register the phone again", async () => {
  const view = await signedIn();
  await waitFor(() => expect(alertsFor.get(origin)).toBe("first"));
  // Time for a registration the renewal started to get through first.
  arriving = (call) => (call === "POST /api/auth/logout" ? settle() : undefined);
  await act(() => logOut());
  await settle();
  expect(calls).toEqual([
    "POST /api/notifications/devices",
    "DELETE /api/notifications/devices",
    "POST /api/auth/logout",
  ]);
  expect(alertsFor.size).toBe(0);

  await act(() => authToken.set("second"));
  await waitFor(() => expect(alertsFor.get(origin)).toBe("second"));
  await view.unmount();
});

test("a registration still waiting for its push token is dropped, even past a new sign-in", async () => {
  const issued = deferred<unknown>();
  jest.mocked(Notifications.getExpoPushTokenAsync).mockReturnValueOnce(issued.promise as never);
  const view = await signedIn();
  await waitFor(() => expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledTimes(1));
  arriving = async (call) => {
    if (call !== "POST /api/auth/logout") return;
    issued.resolve({ data: PUSH_TOKEN });
    await settle();
  };
  await act(() => logOut());
  await settle();
  expect(registrations()).toBe(0);
  await view.unmount();

  const late = deferred<unknown>();
  jest.mocked(Notifications.getExpoPushTokenAsync).mockReturnValueOnce(late.promise as never);
  const again = await signedIn();
  await waitFor(() => expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledTimes(2));
  await act(() => logOut());
  await again.unmount();
  await authToken.set("second");
  late.resolve({ data: PUSH_TOKEN });
  await settle();
  expect(registrations()).toBe(0);
});

test.each(["answered", "lost"])(
  "a registration the server already has, its answer %s, is removed after it lands",
  async (answer) => {
    const landing = deferred();
    arriving = async (call) => {
      if (call !== "POST /api/notifications/devices") return;
      await landing.promise;
      if (answer === "lost") {
        alertsFor.set(origin, "first");
        throw new Error("connection lost");
      }
    };
    const view = await signedIn();
    await waitFor(() => expect(registrations()).toBe(1));
    const leaving = logOut();
    await settle();
    expect(calls).toHaveLength(1);
    landing.resolve();
    await act(() => leaving);
    await settle();
    expect(registrations()).toBe(1);
    expect(alertsFor.size).toBe(0);
    await view.unmount();
  },
);

test("a sign-in made while signing out keeps its own registration", async () => {
  const view = await signedIn();
  await waitFor(() => expect(alertsFor.get(origin)).toBe("first"));
  arriving = async (call) => {
    if (call === "POST /api/auth/logout") {
      await authToken.set("second");
      await settle();
    }
  };
  await act(() => logOut());
  await settle();
  await expect(authToken.get()).resolves.toBe("second");
  expect(alertsFor.get(origin)).toBe("second");
  await view.unmount();
});

test("a sign-out that fails leaves alerts on for whoever is still signed in", async () => {
  const view = await signedIn();
  await waitFor(() => expect(alertsFor.get(origin)).toBe("first"));
  // The server is switched under it, so this sign-in is never cleared.
  arriving = async (call) => {
    if (call !== "POST /api/auth/logout") return;
    await setBaseUrl(`${origin}:8443`);
    throw new Error("offline");
  };
  await act(async () => {
    await expect(logOut()).rejects.toMatchObject({ code: "network_error" });
  });
  await settle();
  expect(alertsFor.size).toBe(0);

  await setBaseUrl(origin);
  await expect(authToken.get()).resolves.toBe("first:renewed");
  await act(async () => requestPushRegistration());
  await waitFor(() => expect(alertsFor.get(origin)).toBe("first"));
  await view.unmount();
});

test("a sign-in made while a registration is landing is not unregistered", async () => {
  const landing = deferred();
  arriving = (call) =>
    call === "POST /api/notifications/devices" && calls.length === 1 ? landing.promise : undefined;
  const view = await signedIn();
  await waitFor(() => expect(registrations()).toBe(1));
  const leaving = logOut();
  await settle();
  landing.resolve();
  await act(() => authToken.set("second"));
  await act(() => leaving);
  await settle();
  expect(calls).not.toContain("DELETE /api/notifications/devices");
  expect(alertsFor.get(origin)).toBe("second");
  await view.unmount();
});

test("a sign-out that could not clear the session registers the phone again", async () => {
  const view = await signedIn();
  await waitFor(() => expect(alertsFor.get(origin)).toBe("first"));
  const clearing = jest.spyOn(authToken, "clearIfCurrent").mockRejectedValueOnce(new Error("busy"));
  await act(async () => {
    await expect(logOut()).rejects.toThrow("busy");
  });
  await waitFor(() => expect(alertsFor.get(origin)).toBe("first"));
  expect(registrations()).toBe(2);
  clearing.mockRestore();
  await view.unmount();
});
