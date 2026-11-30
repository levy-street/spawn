"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { DaemonConnectionsProvider } from "@/components/hosts/DaemonConnectionsProvider";
import { ReleaseWatcher } from "@/components/release/ReleaseWatcher";
import { LiveTerminalProvider } from "@/components/terminal/LiveTerminalProvider";
import { askInFlight } from "@/lib/in-flight";
import { useViewportInset } from "@/lib/viewport";
import { SOCKET_UNAUTHORIZED_EVENT } from "@/lib/ws";

/**
 * Top-level providers that need to live inside the client tree.
 * Splits out the QueryClient creation to avoid sharing it between SSR
 * requests (we render mostly as a SPA anyway).
 */
export function AppProviders({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 10_000,
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      }),
  );

  // Track keyboard / visualViewport for the modifier bar + terminal sizing.
  useViewportInset();

  // Register the service worker once, on the client.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production") return;
    const onLoad = () => {
      navigator.serviceWorker.register("/sw.js").catch((err) => {
        console.warn("sw register failed", err);
      });
    };
    if (document.readyState === "complete") onLoad();
    else window.addEventListener("load", onLoad, { once: true });
    return () => window.removeEventListener("load", onLoad);
  }, []);

  // A change sent to the server and not yet answered would be lost to a
  // reload of the page: it counts as in flight (`lib/in-flight.ts`).
  useEffect(() => askInFlight(() => client.isMutating() > 0), [client]);

  useEffect(() => {
    const onUnauthorized = () => {
      void client.invalidateQueries({ queryKey: ["me"] });
    };
    window.addEventListener(SOCKET_UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(SOCKET_UNAUTHORIZED_EVENT, onUnauthorized);
  }, [client]);

  return (
    <QueryClientProvider client={client}>
      <ReleaseWatcher />
      <DaemonConnectionsProvider>
        <LiveTerminalProvider>{children}</LiveTerminalProvider>
      </DaemonConnectionsProvider>
    </QueryClientProvider>
  );
}
