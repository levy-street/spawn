/**
 * Which "Update installed" notices a person has dismissed on this phone.
 *
 * The notice is read off the agent's own status bar by the terminal's worker
 * and carries no version: one update cannot be told from the next. So a
 * dismissal cannot mean "until a newer update"; it means "not again for this
 * run of the agent in this window". A run is the session id plus its
 * `started_at`: a restart gives the session a new `started_at`, so after a
 * restart and a later update the notice can appear again. Dismissing never
 * touches the session, the agent or the detection; it only stops the notice
 * being drawn.
 *
 * Kept in memory for the app's life and nowhere else: closing the app and
 * opening it again brings the notice back once, to be dismissed again. The
 * browser keeps the same rule per tab (`web/src/lib/agent-update-dismissals.ts`).
 */

import { serverTime } from "@/data/selectors/lost-session-restart";

const dismissed = new Set<string>();

/**
 * The run a notice belongs to: one session, one start. The start is the
 * instant, not its spelling: the server returns the same time with and
 * without a zone (`serverTime`). An unreadable time keys by its text.
 */
export function agentUpdateRunKey(sessionId: string, startedAt: string): string {
  const instant = serverTime(startedAt);
  return `${sessionId} ${Number.isNaN(instant) ? startedAt : instant}`;
}

export function isAgentUpdateDismissed(runKey: string): boolean {
  return dismissed.has(runKey);
}

export function dismissAgentUpdate(runKey: string): void {
  dismissed.add(runKey);
}

/** Tests only: what a fresh start of the app remembers. */
export function resetAgentUpdateDismissals(): void {
  dismissed.clear();
}
