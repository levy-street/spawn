import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import {
  type ChatTitleRecord,
  canReadChatTitles,
  type HostRest,
  type HostRoundOutcome,
  hostRestAfter,
  MAX_GAP_MS,
  MIN_GAP_MS,
  refreshChatTitle,
  runsClaudeCode,
  type TitleClient,
} from "@/data/chat-titles";
import { type ChatTitleStore, chatTitles } from "@/data/stores/chat-titles";
import { useConnectionStore } from "@/data/stores/connection";
import type { Session } from "@/data/types/domain";
import { useAppActive } from "@/lib/app-active";
import {
  currentHostConnection,
  type InspectedHost,
  openHostQuestionChannel,
} from "@/terminal/transport/inspect-conversation";

export { MAX_GAP_MS, MIN_GAP_MS };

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
 * window's answer failing leaves its last name in place. Answers are stored
 * once, at the end of the round, and only if no sign-out happened meanwhile
 * (`store.generation` moving on). `open` resolves to null when no channel
 * opens.
 */
export async function askHostForChatTitles(
  open: () => Promise<{ transport: TitleClient; close(): void } | null>,
  windows: readonly Session[],
  store: ChatTitleStore = chatTitles,
): Promise<HostRoundOutcome> {
  const generation = store.generation;
  const channel = await open().catch(() => null);
  if (!channel) return "failed";
  try {
    if (!canReadChatTitles(channel.transport)) return "unsupported";
    const answers: Array<[string, ChatTitleRecord | null]> = [];
    let failures = 0;
    for (const session of windows) {
      if (store.generation !== generation) return "dropped";
      try {
        const next = await refreshChatTitle(channel.transport, session, store.get(session.id));
        if (next !== undefined) answers.push([session.id, next]);
      } catch {
        failures += 1;
      }
    }
    if (!store.setMany(answers, generation)) return "dropped";
    return windows.length > 0 && failures === windows.length ? "failed" : "answered";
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
 * one, and nothing is asked while the app is in the background. A host that
 * fails waits twice as long each time, up to five minutes; a host whose
 * daemon cannot name chats is not asked again on the same connection. The
 * names go only into this phone's store, kept for `accountId`, never to the
 * server.
 */
export function useChatTitleSync(hosts: ReadonlyMap<string, string>, accountId: string): void {
  const queryClient = useQueryClient();
  const active = useAppActive();
  const hostTransports = useConnectionStore((state) => state.hostTransports);
  const hostKeys = useRef(hosts);
  hostKeys.current = hosts;
  const looked = useRef(new Map<string, LookedAt>());
  const busyHosts = useRef(new Set<string>());
  const rests = useRef(new Map<string, HostRest>());
  const unsupported = useRef(new WeakSet<object>());
  const [tick, setTick] = useState(0);

  // The names on this phone are this account's; a different one starts empty.
  useEffect(() => {
    chatTitles.setAccount(accountId);
  }, [accountId]);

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
    if (!active || chatTitles.accountId !== accountId) return;
    const now = Date.now();
    const due = dueChatTitleWindows(knownSessions(queryClient), looked.current, now);
    for (const [hostId, windows] of due) {
      const publicKey = hostKeys.current.get(hostId);
      if (!publicKey || busyHosts.current.has(hostId) || hostTransports[hostId] !== "ready") {
        continue;
      }
      const host: InspectedHost = { hostId, hostIdentityPublicKey: publicKey };
      const known = currentHostConnection(host);
      if (known && unsupported.current.has(known)) continue;
      const rest = rests.current.get(hostId);
      if (rest && rest.until > now) continue;
      for (const session of windows) {
        looked.current.set(session.id, { signature: chatTitleSignature(session), at: now });
      }
      busyHosts.current.add(hostId);
      let connection: object | null = null;
      const open = async () => {
        const channel = await openHostQuestionChannel(host);
        connection = channel?.connection ?? null;
        return channel;
      };
      void askHostForChatTitles(open, windows)
        .then((outcome) => {
          if (outcome === "unsupported" && connection) unsupported.current.add(connection);
          const next = hostRestAfter(outcome, rests.current.get(hostId), Date.now());
          if (next) rests.current.set(hostId, next);
          else rests.current.delete(hostId);
        })
        .finally(() => busyHosts.current.delete(hostId));
    }
  }, [accountId, active, hostTransports, queryClient, tick]);
}
