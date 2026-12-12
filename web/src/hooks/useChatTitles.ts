"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useDaemonConnections } from "@/components/hosts/DaemonConnectionsProvider";
import { type Session, sessions as sessionsApi } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import {
  askHostForChatTitles,
  chatTitles,
  type HostRest,
  hostRestAfter,
  MAX_GAP_MS,
  MIN_GAP_MS,
  runsClaudeCode,
} from "@/lib/chat-titles";
import type { DaemonConnection } from "@/lib/daemon-connection";
import { HostControlClient } from "@/lib/hostControl";

const CONNECT_TIMEOUT_MS = 4_000;

/**
 * Re-render when a chat name arrives. Any component that draws a window or
 * tab title through `sessionTitle`, `paneTitle` or `tabDisplayName` calls
 * this, since those read `lib/chat-titles.ts`'s store directly.
 */
export function useChatTitlesVersion(): number {
  return useSyncExternalStore(chatTitles.subscribe, chatTitles.getVersion, () => 0);
}

/** What about a window counts as "something happened in it". */
function signature(session: Session): string {
  return [
    session.status,
    session.activity_state,
    session.last_activity_at,
    session.agent_session_id,
    session.foreground_command,
  ].join("|");
}

function pageShown(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

/**
 * Keep the chat names of every window running Claude Code current, from the
 * hosts they run on. Mounted once, by the app shell. Each host is asked on
 * one short-lived control channel of the device's shared connection, opened
 * for a round of questions and closed after it; a host without a ready
 * connection is skipped until it has one.
 *
 * It rests: nothing is asked while the page is hidden; a host that fails
 * waits twice as long each time, up to five minutes; a host whose daemon
 * cannot name chats is not asked again on the same connection. The names
 * belong to the signed-in account (`chatTitles.setAccount`) and nothing is
 * asked before it is known.
 */
export function useChatTitleSync(): void {
  const sessionsQ = useQuery({ queryKey: ["sessions"], queryFn: () => sessionsApi.list() });
  const connections = useDaemonConnections();
  const { user } = useAuth();
  const accountId = user?.id ?? null;
  const looked = useRef(new Map<string, { signature: string; at: number }>());
  const busyHosts = useRef(new Set<string>());
  const rests = useRef(new Map<string, HostRest>());
  const unsupported = useRef(new WeakSet<DaemonConnection>());
  const [tick, setTick] = useState(0);
  const [shown, setShown] = useState(pageShown);

  // The names on this page are this account's; a different one starts empty.
  useEffect(() => {
    if (accountId) chatTitles.setAccount(accountId);
  }, [accountId]);

  // Another tab signing out clears this tab's names too.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      chatTitles.noticeStorageChange(event.key, event.newValue);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    const onVisibility = () => setShown(pageShown());
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!shown) return;
    const timer = setInterval(() => setTick((n) => n + 1), MIN_GAP_MS);
    return () => clearInterval(timer);
  }, [shown]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` is the clock that re-runs this, and `shown` coming back runs it at once.
  useEffect(() => {
    if (!shown || !accountId || chatTitles.accountId !== accountId) return;
    const now = Date.now();
    const due = new Map<string, Session[]>();
    for (const session of sessionsQ.data ?? []) {
      if (!runsClaudeCode(session)) continue;
      const seen = looked.current.get(session.id);
      const sig = signature(session);
      const since = seen ? now - seen.at : Number.POSITIVE_INFINITY;
      const changed = !seen || seen.signature !== sig;
      if (since < MIN_GAP_MS || (!changed && since < MAX_GAP_MS)) continue;
      const list = due.get(session.host_id) ?? [];
      list.push(session);
      due.set(session.host_id, list);
    }
    for (const [hostId, windows] of due) {
      const connection = connections.get(hostId) ?? null;
      if (busyHosts.current.has(hostId) || connection?.getSnapshot().state !== "ready") continue;
      if (unsupported.current.has(connection)) continue;
      const rest = rests.current.get(hostId);
      if (rest && rest.until > now) continue;
      for (const session of windows) {
        looked.current.set(session.id, { signature: signature(session), at: now });
      }
      busyHosts.current.add(hostId);
      void askHostForChatTitles(() => openChannel(hostId, connection), windows)
        .then((outcome) => {
          if (outcome === "unsupported") unsupported.current.add(connection);
          const next = hostRestAfter(outcome, rests.current.get(hostId), Date.now());
          if (next) rests.current.set(hostId, next);
          else rests.current.delete(hostId);
        })
        .finally(() => busyHosts.current.delete(hostId));
    }
  }, [sessionsQ.data, connections, tick, shown, accountId]);
}

async function openChannel(
  hostId: string,
  connection: DaemonConnection,
): Promise<{ client: HostControlClient; close(): void }> {
  const client = new HostControlClient(hostId, { sharedConnection: connection });
  try {
    await client.waitUntilReady(CONNECT_TIMEOUT_MS);
  } catch (error) {
    client.close();
    throw error;
  }
  return { client, close: () => client.close() };
}
