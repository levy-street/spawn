"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useInView } from "@/hooks/useInView";
import { ApiError, type Host, type Session, sessions } from "@/lib/api";
import {
  decideLostSessionRestart,
  type LostSessionRow,
  type LostSessionRun,
  lastLostSessionRestart,
  rememberLostSessionRestart,
} from "@/lib/lost-session-restart";

/**
 * Restarts a session its host has lost, once, while a person is looking at
 * it — the rule is `decideLostSessionRestart` (`lib/lost-session-restart.ts`);
 * this only gathers its inputs, fetches the row again before sending, and
 * calls the view's own `restart` (the window menu's Restart) with the start
 * of the run it means, which the server checks (`expected_started_at`). Pass
 * the returned callback as the `ref` of the element the terminal sits in:
 * being on screen in the tab in front is what "looking" means here.
 */
export function useLostSessionRestart({
  session,
  host,
  refusedRun,
  busy,
  restart,
}: {
  session: Session | undefined;
  host: Host | null;
  /** The run the terminal's host refused (`notRunningRun`), or null. */
  refusedRun: LostSessionRun | null;
  busy: boolean;
  /** The menu's Restart, naming the run it means. */
  restart: (expectedStartedAt: string) => void;
}): (node: HTMLElement | null) => void {
  const queryClient = useQueryClient();
  const [ref, visible] = useInView<HTMLElement>();
  // What holds when the re-check comes back, which can be later than this
  // render: the person can have looked away, or a restart begun meanwhile.
  const latest = useRef({ host, refusedRun, visible, busy, restart });
  latest.current = { host, refusedRun, visible, busy, restart };
  useEffect(
    () => () => {
      latest.current = { ...latest.current, visible: false };
    },
    [],
  );
  // One try per run (session, host, start time) per mounted view, whatever
  // the re-check answers or however it fails.
  const triedRef = useRef<string | null>(null);

  const sessionId = session?.id;
  const status = session?.status;
  const hostId = session?.host_id;
  const startedAt = session?.started_at;
  const knownHostId = host?.id;
  const hostStatus = host?.status;
  const reliableSince = host?.reliable_exit_reports_since ?? null;
  const refusedHostId = refusedRun?.hostId;
  const refusedStartedAt = refusedRun?.startedAt;
  useEffect(() => {
    if (!sessionId || !status || !hostId || !startedAt) return;
    const row: LostSessionRow = { status, host_id: hostId, started_at: startedAt };
    const now = Date.now();
    const first = decideLostSessionRestart({
      session: row,
      host:
        knownHostId && hostStatus
          ? { id: knownHostId, status: hostStatus, reliable_exit_reports_since: reliableSince }
          : null,
      refusedRun:
        refusedHostId && refusedStartedAt
          ? { hostId: refusedHostId, startedAt: refusedStartedAt }
          : null,
      visible,
      busy,
      lastAutoRestartAt: lastLostSessionRestart(sessionId, now),
      now,
    });
    if (first.restart || first.reason !== "needs-recheck") return;
    const run = `${sessionId} ${hostId} ${startedAt}`;
    if (triedRef.current === run) return;
    triedRef.current = run;
    void queryClient
      .fetchQuery({
        queryKey: ["session", sessionId],
        queryFn: () => sessions.get(sessionId),
        staleTime: 0,
      })
      .then(
        (fresh): Session | null => {
          queryClient.setQueryData<Session[]>(["sessions"], (list) =>
            list?.map((item) => (item.id === fresh.id ? fresh : item)),
          );
          return fresh;
        },
        // Gone is an answer; any other failure is no re-check, and nothing
        // happens by itself.
        (error: unknown) => (error instanceof ApiError && error.status === 404 ? null : undefined),
      )
      .then((fresh) => {
        if (!fresh) return;
        const at = Date.now();
        const current = latest.current;
        const verdict = decideLostSessionRestart({
          session: row,
          host: current.host,
          refusedRun: current.refusedRun,
          visible: current.visible,
          busy: current.busy,
          lastAutoRestartAt: lastLostSessionRestart(sessionId, at),
          now: at,
          recheck: fresh,
        });
        if (!verdict.restart) return;
        // Set before sending, so a restart that fails is not tried again
        // inside the interval either.
        rememberLostSessionRestart(sessionId, at);
        current.restart(fresh.started_at);
      });
  }, [
    queryClient,
    sessionId,
    status,
    hostId,
    startedAt,
    knownHostId,
    hostStatus,
    reliableSince,
    refusedHostId,
    refusedStartedAt,
    visible,
    busy,
  ]);

  return ref;
}
