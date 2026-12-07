import { useEffect, useRef } from "react";

import type { HostOut } from "@/data/api/schemas/hosts";
import type { SessionOut } from "@/data/api/schemas/sessions";
import {
  decideLostSessionRestart,
  type LostSessionRow,
  type LostSessionRun,
} from "@/data/selectors/lost-session-restart";
import {
  lastLostSessionRestart,
  rememberLostSessionRestart,
} from "@/data/stores/lost-session-restarts";
import { useAppActive } from "@/lib/app-active";

/**
 * Restarts a session its host has lost, once, while a person is looking at
 * it — the rule is `decideLostSessionRestart`
 * (`data/selectors/lost-session-restart.ts`); this only gathers its inputs,
 * fetches the row again before sending (`recheck`, the route's
 * `useSessionRecheck`), and calls the screen's own `restart` (the menu's
 * Restart) with the start of the run it means, which the server checks
 * (`expected_started_at`). Looking means the app in the foreground on this
 * terminal's screen.
 */
export function useLostSessionRestart({
  session,
  host,
  refusedRun,
  focused,
  busy,
  recheck,
  restart,
}: {
  session: SessionOut;
  host: HostOut;
  /** The run the host refused, as the terminal attached it, or null. */
  refusedRun: LostSessionRun | null;
  /** This terminal's screen is the one in front. */
  focused: boolean;
  busy: boolean;
  /** The row from the server again; null when it no longer has it. */
  recheck: () => Promise<SessionOut | null>;
  /** The menu's Restart, naming the run it means. */
  restart: (expectedStartedAt: string) => void;
}): void {
  const visible = useAppActive() && focused;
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
  // One try per run (session, host, start time) per mounted screen, whatever
  // the re-check answers or however it fails.
  const triedRef = useRef<string | null>(null);

  const { id: sessionId, status, host_id: hostId, started_at: startedAt } = session;
  const { id: knownHostId, status: hostStatus } = host;
  const reliableSince = host.reliable_exit_reports_since ?? null;
  const refusedHostId = refusedRun?.hostId;
  const refusedStartedAt = refusedRun?.startedAt;
  useEffect(() => {
    const row: LostSessionRow = { status, host_id: hostId, started_at: startedAt };
    const run = `${sessionId} ${hostId} ${startedAt}`;
    void (async () => {
      const first = decideLostSessionRestart({
        session: row,
        host: { id: knownHostId, status: hostStatus, reliable_exit_reports_since: reliableSince },
        refusedRun:
          refusedHostId && refusedStartedAt
            ? { hostId: refusedHostId, startedAt: refusedStartedAt }
            : null,
        visible,
        busy,
        lastAutoRestartAt: await lastLostSessionRestart(sessionId, Date.now()),
        now: Date.now(),
      });
      if (first.restart || first.reason !== "needs-recheck") return;
      if (triedRef.current === run) return;
      triedRef.current = run;
      let fresh: SessionOut | null;
      try {
        fresh = await recheck();
      } catch {
        // No re-check, and nothing happens by itself.
        return;
      }
      const lastAutoRestartAt = await lastLostSessionRestart(sessionId, Date.now());
      const now = Date.now();
      const current = latest.current;
      const verdict = decideLostSessionRestart({
        session: row,
        host: current.host,
        refusedRun: current.refusedRun,
        visible: current.visible,
        busy: current.busy,
        lastAutoRestartAt,
        now,
        recheck: fresh,
      });
      if (!verdict.restart || !fresh) return;
      // Set before sending, so a restart that fails is not tried again inside
      // the interval either.
      rememberLostSessionRestart(sessionId, now);
      current.restart(fresh.started_at);
    })();
  }, [
    recheck,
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
}
