import { useQueryClient } from "@tanstack/react-query";
import { usePathname, useRouter } from "expo-router";
import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { readHostSkipped, subscribeHostSkipped } from "@/components/onboarding/onboarding-state";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Text } from "@/components/ui/text";
import { authToken } from "@/data/api/auth-token";
import { ApiError, subscribeUnauthenticated } from "@/data/api/client";
import { useAuthConfigQuery, useAuthHostsQuery, useMeQuery } from "@/data/queries/auth";
import { clearChatTitles } from "@/data/stores/chat-titles";
import { clearDeviceIdentityAccount, setDeviceIdentityAccount } from "@/lib/crypto/identity";
import { DaemonConnections } from "@/terminal/DaemonConnections";
import { spacing, useTheme } from "@/theme";

export const AUTH_GATE_DESTINATIONS = {
  login: "/login",
  verifyEmail: "/verify-email",
  onboarding: "/onboarding",
  tabs: "/workspaces",
} as const;

export type AuthGateDestination =
  (typeof AUTH_GATE_DESTINATIONS)[keyof typeof AUTH_GATE_DESTINATIONS];

export interface AuthGateDecisionInput {
  hasToken: boolean;
  emailVerified: boolean;
  verificationRequired: boolean;
  hostCount: number;
  hostSkipped: boolean;
}

export function resolveAuthGateDestination({
  hasToken,
  emailVerified,
  verificationRequired,
  hostCount,
  hostSkipped,
}: AuthGateDecisionInput): AuthGateDestination {
  if (!hasToken) return AUTH_GATE_DESTINATIONS.login;
  if (verificationRequired && !emailVerified) return AUTH_GATE_DESTINATIONS.verifyEmail;
  if (hostCount === 0 && !hostSkipped) return AUTH_GATE_DESTINATIONS.onboarding;
  return AUTH_GATE_DESTINATIONS.tabs;
}

export interface OnceRedirect {
  redirect(): void;
  reset(): void;
}

export interface OnboardingRedirectTracker {
  shouldRedirect(accountId: string, pathname: string): boolean;
  reset(): void;
}

/** Marks onboarding as introduced once per signed-in account for this launch. */
export function createOnboardingRedirectTracker(): OnboardingRedirectTracker {
  let introducedAccountId: string | null = null;
  return {
    shouldRedirect(accountId, pathname) {
      if (introducedAccountId === accountId) return false;
      introducedAccountId = accountId;
      return !(
        pathname === AUTH_GATE_DESTINATIONS.onboarding ||
        pathname.startsWith(`${AUTH_GATE_DESTINATIONS.onboarding}/`)
      );
    },
    reset() {
      introducedAccountId = null;
    },
  };
}

export function createUnauthenticatedRedirect(
  replace: (destination: typeof AUTH_GATE_DESTINATIONS.login) => void,
): OnceRedirect {
  let redirected = false;
  return {
    redirect() {
      if (redirected) return;
      redirected = true;
      replace(AUTH_GATE_DESTINATIONS.login);
    },
    reset() {
      redirected = false;
    },
  };
}

type TokenState =
  | { status: "loading"; requestId: string }
  | { status: "ready"; token: string | null; requestId: string }
  | { status: "error"; error: unknown; requestId: string };

type HostSkipState =
  | { status: "loading"; requestId: string }
  | { status: "ready"; skipped: boolean; requestId: string };

type BootstrapState =
  | { status: "loading"; hasToken: boolean }
  | { status: "error"; kind: "account" | "config"; error: unknown; retry(): void }
  | {
      status: "ready";
      destination: AuthGateDestination;
      hasToken: false;
      accountId: null;
    }
  | {
      status: "ready";
      destination: AuthGateDestination;
      hasToken: true;
      accountId: string;
    };

export interface DeviceIdentityAccountBinding {
  reconcile(accountId: string | null): boolean;
  clear(): void;
}

export function createDeviceIdentityAccountBinding(
  dependencies: { setAccount(accountId: string): void; clearAccount(): void } = {
    setAccount: setDeviceIdentityAccount,
    clearAccount: clearDeviceIdentityAccount,
  },
): DeviceIdentityAccountBinding {
  let selectedAccountId: string | null = null;

  const clear = () => {
    if (selectedAccountId === null) return;
    dependencies.clearAccount();
    selectedAccountId = null;
  };

  return {
    reconcile(accountId) {
      if (accountId === selectedAccountId) return accountId !== null;
      clear();
      if (accountId === null) return false;
      dependencies.setAccount(accountId);
      selectedAccountId = accountId;
      return true;
    },
    clear,
  };
}

interface AuthenticatedAccountState {
  accountId: string | null;
  ready: boolean;
}

const AuthenticatedAccountContext = createContext<AuthenticatedAccountState>({
  accountId: null,
  ready: false,
});

export function useAuthenticatedAccount(): AuthenticatedAccountState {
  return useContext(AuthenticatedAccountContext);
}

export function useAuthBootstrap(refreshKey = "launch"): BootstrapState {
  const [tokenAttempt, setTokenAttempt] = useState(0);

  // Re-read whenever credentials change, so a successful login is picked up
  // immediately rather than waiting for some unrelated re-render.
  useEffect(() => authToken.subscribe(() => setTokenAttempt((attempt) => attempt + 1)), []);

  const requestId = `${refreshKey}:${tokenAttempt}`;
  const [tokenState, setTokenState] = useState<TokenState>({
    status: "loading",
    requestId,
  });
  const [hostSkipState, setHostSkipState] = useState<HostSkipState>({
    status: "loading",
    requestId,
  });

  useEffect(() => {
    let active = true;
    setTokenState({ status: "loading", requestId });
    authToken.get().then(
      (token) => {
        if (active) setTokenState({ status: "ready", token, requestId });
      },
      (error: unknown) => {
        if (active) setTokenState({ status: "error", error, requestId });
      },
    );
    return () => {
      active = false;
    };
  }, [requestId]);

  const tokenStateCurrent = tokenState.requestId === requestId;
  const hasToken = tokenStateCurrent && tokenState.status === "ready" && tokenState.token !== null;

  useEffect(() => {
    if (!hasToken) return;
    let active = true;
    let liveRevision = 0;
    setHostSkipState({ status: "loading", requestId });
    const unsubscribe = subscribeHostSkipped((skipped) => {
      if (!active) return;
      liveRevision += 1;
      setHostSkipState({ status: "ready", skipped, requestId });
    });
    readHostSkipped().then(
      (skipped) => {
        if (active && liveRevision === 0) {
          setHostSkipState({ status: "ready", skipped, requestId });
        }
      },
      () => {
        // If account-local preferences cannot be read, keep the safer first-run gate.
        if (active && liveRevision === 0) {
          setHostSkipState({ status: "ready", skipped: false, requestId });
        }
      },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [hasToken, requestId]);

  const configQuery = useAuthConfigQuery(hasToken);
  const meQuery = useMeQuery(hasToken);
  const hostsQuery = useAuthHostsQuery(hasToken && meQuery.data !== undefined);

  const retry = useCallback(() => {
    setTokenAttempt((attempt) => attempt + 1);
    if (hasToken) {
      void configQuery.refetch();
      void meQuery.refetch();
      if (meQuery.data !== undefined) void hostsQuery.refetch();
    }
  }, [configQuery, hasToken, hostsQuery, meQuery]);

  if (!tokenStateCurrent || tokenState.status === "loading") {
    return { status: "loading", hasToken: false };
  }
  if (tokenState.status === "error") {
    return { status: "error", kind: "account", error: tokenState.error, retry };
  }
  if (!hasToken) {
    return {
      status: "ready",
      hasToken: false,
      accountId: null,
      destination: AUTH_GATE_DESTINATIONS.login,
    };
  }

  const authenticatedError = meQuery.error ?? hostsQuery.error;
  if (authenticatedError instanceof ApiError && authenticatedError.status === 401) {
    return {
      status: "ready",
      hasToken: false,
      accountId: null,
      destination: AUTH_GATE_DESTINATIONS.login,
    };
  }
  if (configQuery.error !== null) {
    return { status: "error", kind: "config", error: configQuery.error, retry };
  }
  if (authenticatedError !== null) {
    return { status: "error", kind: "account", error: authenticatedError, retry };
  }
  if (
    configQuery.data === undefined ||
    meQuery.data === undefined ||
    hostsQuery.data === undefined ||
    hostSkipState.status !== "ready" ||
    hostSkipState.requestId !== requestId
  ) {
    return { status: "loading", hasToken: true };
  }

  return {
    status: "ready",
    hasToken: true,
    accountId: meQuery.data.user.id,
    destination: resolveAuthGateDestination({
      hasToken: true,
      emailVerified: meQuery.data.user.email_verified_at !== null,
      verificationRequired: configQuery.data.email_verification_required,
      hostCount: hostsQuery.data.length,
      hostSkipped: hostSkipState.skipped,
    }),
  };
}

const ALWAYS_PUBLIC_PATHS = new Set(["/reset-password", "/verify-email"]);
const SIGNED_OUT_PUBLIC_PATHS = new Set(["/login", "/login-email", "/signup", "/forgot-password"]);
const STANDALONE_PAIRING_PATHS = new Set([
  "/device",
  "/host",
  `${AUTH_GATE_DESTINATIONS.onboarding}/device`,
  `${AUTH_GATE_DESTINATIONS.onboarding}/host`,
]);

export function shouldRenderAuthPath(
  pathname: string,
  destination: AuthGateDestination,
  hasToken: boolean,
): boolean {
  if (ALWAYS_PUBLIC_PATHS.has(pathname)) return true;
  if (!hasToken && SIGNED_OUT_PUBLIC_PATHS.has(pathname)) return true;
  if (
    hasToken &&
    destination !== AUTH_GATE_DESTINATIONS.verifyEmail &&
    STANDALONE_PAIRING_PATHS.has(pathname)
  ) {
    return true;
  }
  if (destination === AUTH_GATE_DESTINATIONS.login) return pathname === destination;
  if (destination === AUTH_GATE_DESTINATIONS.verifyEmail) return pathname === destination;
  // Onboarding is an introduction, not an authorization boundary. Once a
  // signed-in account has been sent there, back/deep links and the setup-complete
  // screen remain usable until the person chooses where to go next.
  return pathname !== "/" && !SIGNED_OUT_PUBLIC_PATHS.has(pathname);
}

function GateLoading() {
  return (
    <View accessibilityLabel="Loading account" style={styles.centered}>
      <Spinner label="Loading account" />
    </View>
  );
}

function GateError({ kind, retry }: { kind: "account" | "config"; retry(): void }) {
  return (
    <View style={styles.centered}>
      <View style={styles.errorCopy}>
        <Text style={styles.centeredText} variant="title">
          {kind === "config" ? "Couldn’t load sign-in options" : "Couldn’t load your account"}
        </Text>
        <Text color="mutedForeground" style={styles.centeredText}>
          Check your connection, then try again.
        </Text>
      </View>
      <Button accessibilityLabel="Try again" onPress={retry}>
        Try again
      </Button>
    </View>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const theme = useTheme();
  const bootstrap = useAuthBootstrap();
  const accountBindingRef = useRef<DeviceIdentityAccountBinding | null>(null);
  if (accountBindingRef.current === null) {
    accountBindingRef.current = createDeviceIdentityAccountBinding();
  }
  const accountBinding = accountBindingRef.current;
  const accountId = bootstrap.status === "ready" && bootstrap.hasToken ? bootstrap.accountId : null;
  const accountReady = accountBinding.reconcile(accountId);
  const redirectRef = useRef<OnceRedirect | null>(null);
  if (redirectRef.current === null) {
    redirectRef.current = createUnauthenticatedRedirect((destination) => {
      queryClient.removeQueries();
      router.replace(destination);
    });
  }
  const onboardingRedirectRef = useRef<OnboardingRedirectTracker | null>(null);
  if (onboardingRedirectRef.current === null) {
    onboardingRedirectRef.current = createOnboardingRedirectTracker();
  }

  useEffect(() => authToken.subscribe(accountBinding.clear), [accountBinding]);
  useEffect(
    () =>
      subscribeUnauthenticated(() => {
        // Signed out by the server: the chat names go with the session, as
        // they do on every sign-out this phone makes itself.
        clearChatTitles();
        accountBinding.clear();
        redirectRef.current?.redirect();
      }),
    [accountBinding],
  );
  useEffect(() => () => accountBinding.clear(), [accountBinding]);
  useEffect(() => {
    if (bootstrap.status === "ready" && bootstrap.hasToken) {
      redirectRef.current?.reset();
    }
  }, [bootstrap]);

  const shouldRender =
    bootstrap.status === "ready" &&
    shouldRenderAuthPath(pathname, bootstrap.destination, bootstrap.hasToken);

  useEffect(() => {
    if (bootstrap.status !== "ready") return;
    if (!bootstrap.hasToken) {
      onboardingRedirectRef.current?.reset();
    } else if (bootstrap.destination === AUTH_GATE_DESTINATIONS.onboarding) {
      const firstIntroduction =
        onboardingRedirectRef.current?.shouldRedirect(bootstrap.accountId, pathname) ?? false;
      if (firstIntroduction || !shouldRender) router.replace(bootstrap.destination);
      return;
    }
    if (!shouldRender) router.replace(bootstrap.destination);
  }, [bootstrap, pathname, router, shouldRender]);

  // The navigator stays mounted in every state. Swapping it out for a loading
  // view unmounts the Stack, which resets Expo Router to "/" and re-triggers
  // the redirect that produced the loading state — an infinite boot loop.
  return (
    <AuthenticatedAccountContext.Provider value={{ accountId, ready: accountReady }}>
      <View style={styles.root}>
        {accountReady && accountId !== null && (
          <DaemonConnections key={accountId} accountId={accountId} />
        )}
        {children}
        {bootstrap.status === "error" ? (
          <View style={[styles.overlay, { backgroundColor: theme.colors.background }]}>
            <GateError kind={bootstrap.kind} retry={bootstrap.retry} />
          </View>
        ) : shouldRender ? null : (
          <View style={[styles.overlay, { backgroundColor: theme.colors.background }]}>
            <GateLoading />
          </View>
        )}
      </View>
    </AuthenticatedAccountContext.Provider>
  );
}

const styles = StyleSheet.create({
  overlay: {
    bottom: 0,
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  centered: {
    alignItems: "center",
    flex: 1,
    gap: spacing[5],
    justifyContent: "center",
    padding: spacing[6],
  },
  centeredText: {
    textAlign: "center",
  },
  errorCopy: {
    gap: spacing[2],
  },
  root: {
    flex: 1,
  },
});
