"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useDaemonConnections } from "@/components/hosts/DaemonConnectionsProvider";
import { type Session, sessions as sessionsApi } from "@/lib/api";
import { chatTitles, refreshChatTitle, runsClaudeCode } from "@/lib/chat-titles";
import type { DaemonConnection } from "@/lib/daemon-connection";
import { HostControlClient } from "@/lib/hostControl";

/** A window is looked at again no sooner than this after the last look… */
const MIN_GAP_MS = 15_000;
/** …and no later than this while it runs Claude Code, which is how a
 *  `/rename` typed with nothing else changing is still noticed. */
const MAX_GAP_MS = 60_000;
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

/**
 * Keep the chat names of every window running Claude Code current, from the
 * hosts they run on. Mounted once, by the app shell. Each host is asked on
 * one short-lived control channel of the device's shared connection, opened
 * for a round of questions and closed after it; a host without a ready
 * connection is skipped until it has one.
 */
export function useChatTitleSync(): void {
  const sessionsQ = useQuery({ queryKey: ["sessions"], queryFn: () => sessionsApi.list() });
  const connections = useDaemonConnections();
  const looked = useRef(new Map<string, { signature: string; at: number }>());
  const busyHosts = useRef(new Set<string>());
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), MIN_GAP_MS);
    return () => clearInterval(timer);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` is the clock that re-runs this.
  useEffect(() => {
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
      for (const session of windows) {
        looked.current.set(session.id, { signature: signature(session), at: now });
      }
      busyHosts.current.add(hostId);
      void askHost(hostId, connection, windows).finally(() => busyHosts.current.delete(hostId));
    }
  }, [sessionsQ.data, connections, tick]);
}

async function askHost(
  hostId: string,
  connection: DaemonConnection,
  windows: Session[],
): Promise<void> {
  const client = new HostControlClient(hostId, { sharedConnection: connection });
  try {
    await client.waitUntilReady(CONNECT_TIMEOUT_MS);
    for (const session of windows) {
      try {
        const next = await refreshChatTitle(client, session, chatTitles.get(session.id));
        if (next !== undefined) chatTitles.set(session.id, next);
      } catch {
        // One window's answer failing leaves its last name in place.
      }
    }
  } catch {
    // No channel this round; the next tick tries again.
  } finally {
    client.close();
  }
}
