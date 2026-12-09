import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { refreshChatTitle, runsClaudeCode, type TitleClient } from "@/data/chat-titles";
import { type ChatTitleStore, chatTitles } from "@/data/stores/chat-titles";
import { useConnectionStore } from "@/data/stores/connection";
import type { Session } from "@/data/types/domain";
import { useAppActive } from "@/lib/app-active";
import {
  type InspectedHost,
  openHostQuestionChannel,
} from "@/terminal/transport/inspect-conversation";

/** A window is looked at again no sooner than this after the last look… */
export const MIN_GAP_MS = 15_000;
/** …and no later than this while it runs Claude Code, which is how a
 *  `/rename` typed with nothing else changing is still noticed. */
export const MAX_GAP_MS = 60_000;

export interface LookedAt {
  signature: string;
  at: number;
}

/** What about a window counts as "something happened in it". */
export function chatTitleSignature(session: Session): string {
  return [
    session.status,
    session.activity_state,
    session.last_activity_at,
    session.agent_session_id,
    session.foreground_command,
  ].join("|");
}

/**
 * The windows running Claude Code that are due a look, by host: never looked
 * at this run, changed since the last look, or not looked at for
 * `MAX_GAP_MS` — and never sooner than `MIN_GAP_MS` after the last look.
 */
export function dueChatTitleWindows(
  sessions: Iterable<Session>,
  looked: ReadonlyMap<string, LookedAt>,
  now: number,
): Map<string, Session[]> {
  const due = new Map<string, Session[]>();
  for (const session of sessions) {
    if (!runsClaudeCode(session)) continue;
    const seen = looked.get(session.id);
    const since = seen ? now - seen.at : Number.POSITIVE_INFINITY;
    const changed = !seen || seen.signature !== chatTitleSignature(session);
    if (since < MIN_GAP_MS || (!changed && since < MAX_GAP_MS)) continue;
    const list = due.get(session.host_id) ?? [];
    list.push(session);
    due.set(session.host_id, list);
  }
  return due;
}

function looksLikeSession(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record["id"] === "string" && typeof record["host_id"] === "string";
}

/**
 * The windows this app already holds, from whichever session queries it has
 * fetched for the screens it shows. The refresher asks the server nothing of
 * its own: the windows worth naming are the ones on screen.
 */
export function knownSessions(queryClient: QueryClient): Session[] {
  const byId = new Map<string, Session>();
  for (const query of queryClient.getQueryCache().getAll()) {
    const [root] = query.queryKey;
    const data: unknown = query.state.data;
    if (root === "sessions" && Array.isArray(data)) {
      for (const item of data) if (looksLikeSession(item)) byId.set(item.id, item);
    } else if (root === "session" && looksLikeSession(data)) {
      byId.set(data.id, data);
    }
  }
  return [...byId.values()];
}

/**
 * Ask one host about its windows on one channel, then let it go. One
 * window's answer failing leaves its last name in place. A sign-out while
 * this runs (`store.generation` moving on) keeps anything learnt after it out
 * of the store.
 */
export async function askHostForChatTitles(
  open: () => Promise<{ transport: TitleClient; close(): void } | null>,
  windows: readonly Session[],
  store: ChatTitleStore = chatTitles,
): Promise<void> {
  const generation = store.generation;
  const channel = await open().catch(() => null);
  if (!channel) return;
  try {
    for (const session of windows) {
      if (store.generation !== generation) return;
      try {
        const next = await refreshChatTitle(channel.transport, session, store.get(session.id));
        if (next !== undefined && store.generation === generation) store.set(session.id, next);
      } catch {
        // The next round tries again.
      }
    }
  } finally {
    channel.close();
  }
}

/**
 * Keep the chat names of every window running Claude Code current, from the
 * hosts they run on. Mounted once, with the app's host connections
 * (`DaemonConnections`). Each host is asked on one short-lived consumer
 * channel of its retained connection, opened for a round of questions and
 * closed after it; a host without a ready connection is skipped until it has
 * one, and nothing is asked while the app is in the background. The names go
 * only into this phone's store, never to the server.
 */
export function useChatTitleSync(hosts: ReadonlyMap<string, string>): void {
  const queryClient = useQueryClient();
  const active = useAppActive();
  const hostTransports = useConnectionStore((state) => state.hostTransports);
  const hostKeys = useRef(hosts);
  hostKeys.current = hosts;
  const looked = useRef(new Map<string, LookedAt>());
  const busyHosts = useRef(new Set<string>());
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setTick((n) => n + 1), MIN_GAP_MS);
    return () => clearInterval(timer);
  }, [active]);

  // A session list arriving is a reason to look sooner than the clock says.
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.action.type !== "success") return;
        const [root] = event.query.queryKey;
        if (root === "sessions" || root === "session") setTick((n) => n + 1);
      }),
    [queryClient],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` is the clock that re-runs this.
  useEffect(() => {
    if (!active) return;
    const now = Date.now();
    const due = dueChatTitleWindows(knownSessions(queryClient), looked.current, now);
    for (const [hostId, windows] of due) {
      const publicKey = hostKeys.current.get(hostId);
      if (!publicKey || busyHosts.current.has(hostId) || hostTransports[hostId] !== "ready") {
        continue;
      }
      for (const session of windows) {
        looked.current.set(session.id, { signature: chatTitleSignature(session), at: now });
      }
      const host: InspectedHost = { hostId, hostIdentityPublicKey: publicKey };
      busyHosts.current.add(hostId);
      void askHostForChatTitles(() => openHostQuestionChannel(host), windows).finally(() =>
        busyHosts.current.delete(hostId),
      );
    }
  }, [active, hostTransports, queryClient, tick]);
}
