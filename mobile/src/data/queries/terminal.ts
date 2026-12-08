import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { type AgentRestartResult, restartSessionAgent } from "@/components/launcher/agent-restart";
import { pendingLaunches } from "@/components/launcher/pending-launch";
import { ApiError } from "@/data/api/client";
import { listAgents } from "@/data/api/endpoints/agents";
import { getHost } from "@/data/api/endpoints/hosts";
import {
  getSession,
  listSessions,
  markSessionSeen,
  patchSession,
  restartSession,
} from "@/data/api/endpoints/sessions";
import type { HostOut } from "@/data/api/schemas/hosts";
import type { SessionOut } from "@/data/api/schemas/sessions";
import { cachedListItem } from "@/data/cached-list-item";
import { restartConversationHooks } from "@/data/queries/conversation";
import { killSession, removeSessionPanes } from "@/data/queries/session-teardown";
import { qk } from "@/data/queryKeys";
import { isRestartConflict } from "@/data/selectors/lost-session-restart";
import type { SessionFlag } from "@/data/selectors/session";
import type { AgentDef } from "@/data/types/domain";

/** Definitions change when someone edits them in Settings, not per keystroke. */
const AGENTS_STALE_MS = 60_000;

/** The server's answers for a session or a host it does not have, or that is
 *  not this account's: `HTTPException(404, detail=...)` in
 *  `server/spawn_server/routes/sessions.py` and `routes/hosts.py`, which
 *  `api()` keeps as `ApiError.detail`. The browser's terminal reads the
 *  session's the same way (#199). */
const SESSION_NOT_FOUND = "session not found";
const HOST_NOT_FOUND = "host not found";

function answeredGone(error: unknown, detail: string): error is ApiError {
  return error instanceof ApiError && error.status === 404 && error.detail === detail;
}

/**
 * The server's own answer that what a lookup names does not exist, read from
 * its first failed attempt rather than after its retry, and kept until a
 * newer lookup succeeds. The query keeps its old data after an error, and a
 * later failure of any other kind (its retry meeting a restarting server, a
 * refetch on return to the app while offline) replaces the 404 it answered
 * with something that says nothing about it: that must not bring back what
 * the server said is gone (#200).
 */
function useAnsweredGone(
  id: string,
  query: { error: Error | null; failureReason: Error | null; dataUpdatedAt: number },
  detail: string,
): Error | null {
  const kept = useRef<{ id: string; error: Error; at: number } | null>(null);
  const answered = answeredGone(query.error, detail)
    ? query.error
    : answeredGone(query.failureReason, detail)
      ? query.failureReason
      : null;
  if (answered) kept.current = { id, error: answered, at: query.dataUpdatedAt };
  else if (kept.current && (kept.current.id !== id || query.dataUpdatedAt > kept.current.at))
    kept.current = null;
  return kept.current?.error ?? null;
}

export interface TerminalData {
  session: SessionOut | undefined;
  host: HostOut | undefined;
  /** Every agent definition, for naming what a restart of this window brings
   *  back. Empty until loaded; the screen never waits on it. */
  agents: readonly AgentDef[];
  isLoading: boolean;
  error: Error | null;
  /** The server's own answer that the session, or its host, does not exist,
   *  kept until a newer lookup of it succeeds (`useAnsweredGone`). Null for
   *  any other failure, which says nothing about either (#200). */
  gone: Error | null;
  refetch: () => Promise<void>;
}

export function useTerminalData(sessionId: string): TerminalData {
  const queryClient = useQueryClient();
  const sessionQuery = useQuery({
    queryKey: qk.session(sessionId),
    queryFn: () => getSession(sessionId),
    enabled: sessionId.length > 0,
    ...cachedListItem<SessionOut>(queryClient, qk.sessions(), sessionId),
  });
  const hostId = sessionQuery.data?.host_id ?? "";
  // Nothing polls this row while the terminal is open, but the session list is
  // polled wherever windows are listed. When the list has heard of a move the
  // row has not — its data frame lost to a dropped alert socket — the row is
  // refetched rather than trusted for ever. Only refetched: a list response
  // that left the server before the move can land after it, and must never
  // send the terminal back to the host the window left.
  const listQuery = useQuery({
    queryKey: qk.sessions(),
    queryFn: () => listSessions(),
    enabled: false,
  });
  const listedHostId = listQuery.data?.find((item) => item.id === sessionId)?.host_id ?? null;
  const listIsNewer = listQuery.dataUpdatedAt > sessionQuery.dataUpdatedAt;
  useEffect(() => {
    if (!listIsNewer || listedHostId === null || hostId === "" || listedHostId === hostId) return;
    void queryClient.invalidateQueries({ queryKey: qk.session(sessionId), exact: true });
  }, [hostId, listIsNewer, listedHostId, queryClient, sessionId]);
  const hostQuery = useQuery({
    queryKey: qk.host(hostId),
    queryFn: () => getHost(hostId),
    enabled: hostId.length > 0,
    // A window moved to a host this screen has not loaded keeps the host it
    // had until the new one arrives. Dropping to the loading state would
    // unmount the terminal, and its remount would count as an opening — taking
    // the display on a device that only followed the move.
    placeholderData: keepPreviousData,
    ...cachedListItem<HostOut>(queryClient, qk.hosts(), hostId),
  });

  const agentsQuery = useQuery({
    queryKey: qk.agents(),
    queryFn: listAgents,
    staleTime: AGENTS_STALE_MS,
  });
  const sessionGone = useAnsweredGone(sessionId, sessionQuery, SESSION_NOT_FOUND);
  // Deleting a host deletes its sessions, but says so only for the host: the
  // session row is not refetched, the host row is.
  const hostGone = useAnsweredGone(hostId, hostQuery, HOST_NOT_FOUND);

  return {
    session: sessionQuery.data,
    host: hostQuery.data,
    agents: agentsQuery.data ?? [],
    isLoading: sessionQuery.isLoading || (hostId.length > 0 && hostQuery.isLoading),
    error:
      sessionQuery.error instanceof Error
        ? sessionQuery.error
        : hostQuery.error instanceof Error
          ? hostQuery.error
          : null,
    gone: sessionGone ?? hostGone,
    refetch: async () => {
      const sessionResult = await sessionQuery.refetch();
      if (sessionResult.data?.host_id) await hostQuery.refetch();
    },
  };
}

export function useRenameTerminalSession(sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => patchSession(sessionId, { name }),
    onSuccess: (session) => {
      queryClient.setQueryData(qk.session(sessionId), session);
      void queryClient.invalidateQueries({ queryKey: qk.sessions() });
    },
  });
}

/** The owner's mark from the orb on a window. Marking it fine also marks it
 *  seen, so the server's answer carries a fresh `attention_seen_at`. */
export function useSetSessionFlag(sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (flag: SessionFlag | null) => patchSession(sessionId, { flag }),
    onSuccess: (session) => {
      queryClient.setQueryData(qk.session(sessionId), session);
      queryClient.setQueryData<SessionOut[]>(qk.sessions(), (list) =>
        list?.map((item) => (item.id === session.id ? session : item)),
      );
    },
  });
}

/**
 * The session's row read from the server again, never from the cache, for a
 * decision that must not act on a stale one: the restart a terminal makes by
 * itself (`components/terminal-ui/lost-session-restart.ts`). Null when the
 * server answers that it does not have the session; any other failure
 * rejects.
 */
/**
 * Tell the server the owner has this window in front of them, so its
 * attention badge clears here and on every other device. Asked when the
 * terminal comes on screen and again when it leaves: nothing polls the row
 * while it is open, so a window that went quiet while you watched it is only
 * known to have been seen by saying so on the way out.
 */
export function useMarkSessionSeen(sessionId: string, onScreen: boolean): void {
  const queryClient = useQueryClient();
  const wasOnScreen = useRef(false);

  useEffect(() => {
    if (!sessionId || onScreen === wasOnScreen.current) return;
    wasOnScreen.current = onScreen;
    markSessionSeen(sessionId)
      .then((fresh) => {
        // Only the stamp: the rest of the answer may be older than a poll
        // that landed while it was in flight.
        const stamp = (item: SessionOut): SessionOut =>
          item.id === fresh.id ? { ...item, attention_seen_at: fresh.attention_seen_at } : item;
        queryClient.setQueryData<SessionOut[]>(qk.sessions(), (list) => list?.map(stamp));
        queryClient.setQueryData<SessionOut>(qk.session(sessionId), (item) =>
          item ? stamp(item) : item,
        );
      })
      .catch(() => {
        // Nothing to show: the badge simply stays until the next look.
      });
  }, [onScreen, queryClient, sessionId]);

  // Leaving the screen unmounts it as often as it blurs it.
  useEffect(
    () => () => {
      if (sessionId && wasOnScreen.current) void markSessionSeen(sessionId).catch(() => {});
    },
    [sessionId],
  );
}

export function useSessionRecheck(sessionId: string): () => Promise<SessionOut | null> {
  const queryClient = useQueryClient();
  return useCallback(
    () =>
      queryClient
        .fetchQuery({
          queryKey: qk.session(sessionId),
          queryFn: () => getSession(sessionId),
          staleTime: 0,
        })
        .catch((error: unknown) => {
          if (answeredGone(error, SESSION_NOT_FOUND)) return null;
          throw error;
        }),
    [queryClient, sessionId],
  );
}

/**
 * Restart the window as what it was opened as: the session is restarted and,
 * for an agent window, the agent's resume command is queued for the terminal
 * to type the moment the fresh shell connects (`agent-restart.ts`). A restart
 * the terminal makes by itself names the run it means (`expectedStartedAt`);
 * the menu's names none.
 */
export function useRestartTerminalSession(sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation<AgentRestartResult, Error, string | undefined>({
    mutationFn: async (expectedStartedAt) => {
      const session = await getSession(sessionId);
      const agents = await queryClient
        .ensureQueryData({ queryKey: qk.agents(), queryFn: listAgents })
        .catch(() => []);
      return restartSessionAgent({
        session,
        agents,
        restart: async (id) => {
          const saved = await restartSession(id, expectedStartedAt);
          queryClient.setQueryData(qk.session(id), saved);
          return saved;
        },
        pending: pendingLaunches,
        // The conversation the window is actually in, and whether it has a
        // record yet, from its host.
        ...restartConversationHooks(queryClient, session),
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.sessions() });
    },
    onError: (error) => {
      // Another device restarted or moved it first: the row is read again.
      if (isRestartConflict(error)) {
        void queryClient.invalidateQueries({ queryKey: qk.session(sessionId), exact: true });
      }
    },
  });
}

export interface KillTerminalSessionResult {
  /** True when the server had already dropped the session before we asked. */
  alreadyGone: boolean;
  /** Set when the session died but its pane could not be taken out of a layout. */
  paneError: Error | null;
}

export function useKillTerminalSession(sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation<KillTerminalSessionResult, Error, void>({
    // Everything happens in the mutation rather than in onSuccess: the terminal
    // closes as soon as the kill is confirmed, and an observer whose component
    // has gone never runs its callbacks — while the session list and the
    // layouts pointing at this pane have to be corrected either way.
    mutationFn: async () => {
      const { alreadyGone } = await killSession(sessionId);
      queryClient.removeQueries({ queryKey: qk.session(sessionId), exact: true });
      void queryClient.invalidateQueries({ queryKey: qk.sessions() });
      try {
        await removeSessionPanes(queryClient, sessionId);
        return { alreadyGone, paneError: null };
      } catch (error) {
        // Reported rather than thrown: the process is dead whatever the
        // workspace write did, and calling that a failed kill would be a lie.
        return {
          alreadyGone,
          paneError: error instanceof Error ? error : new Error(String(error)),
        };
      }
    },
  });
}
