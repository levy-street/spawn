/**
 * Which "Update installed" notices a person has dismissed in this tab.
 *
 * The notice is read off the agent's own status bar (`agent-notice.ts`) and
 * carries no version: one update cannot be told from the next. So a dismissal
 * cannot mean "until a newer update"; it means "not again for this run of the
 * agent in this window". A run is the session id plus its `started_at`: a
 * restart gives the session a new `started_at`, so after a restart and a later
 * update the notice can appear again. Dismissing never touches the session,
 * the agent or the detection; it only stops the chip being drawn.
 *
 * Kept in `sessionStorage`, so it survives a reload of the tab. It is not
 * shared between tabs or devices: another tab, or the phone, still shows the
 * notice until it is dismissed there. The list is capped at
 * `MAX_DISMISSALS` runs, oldest dropped first, so it cannot grow without
 * bound. Where storage is refused, the page's memory stands in for it.
 */

import { serverTime } from "./lost-session-restart";

export const AGENT_UPDATE_DISMISSALS_KEY = "spawn.agentUpdateDismissed.v1";
export const MAX_DISMISSALS = 50;

/**
 * The run a notice belongs to: one session, one start. The start is the
 * instant, not its spelling: the server returns the same time with and
 * without a zone (`serverTime`). An unreadable time keys by its text.
 */
export function agentUpdateRunKey(sessionId: string, startedAt: string): string {
  const instant = serverTime(startedAt);
  return `${sessionId} ${Number.isNaN(instant) ? startedAt : instant}`;
}

let memory: string[] = [];
let version = 0;
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** What is stored, together with what this page has kept in memory: a write
 *  the storage refused still counts for this page. */
function read(): string[] {
  const store = storage();
  if (!store) return memory;
  let stored: string[] = [];
  try {
    const raw = store.getItem(AGENT_UPDATE_DISMISSALS_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    if (Array.isArray(parsed)) stored = parsed.filter((item) => typeof item === "string");
  } catch {
    // Refused or unreadable: memory alone.
  }
  return [...stored.filter((item) => !memory.includes(item)), ...memory];
}

function write(runs: string[]): void {
  memory = runs;
  try {
    storage()?.setItem(AGENT_UPDATE_DISMISSALS_KEY, JSON.stringify(runs));
  } catch {
    // Refused or full: the page's memory keeps it for this page's life.
  }
}

export function isAgentUpdateDismissed(runKey: string): boolean {
  return read().includes(runKey);
}

export function dismissAgentUpdate(runKey: string): void {
  const runs = read().filter((item) => item !== runKey);
  runs.push(runKey);
  write(runs.slice(-MAX_DISMISSALS));
  version += 1;
  for (const listener of listeners) listener();
}

/** For `useSyncExternalStore`: every chip in the tab hears a dismissal. */
export function subscribeAgentUpdateDismissals(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function agentUpdateDismissalsVersion(): number {
  return version;
}

/** Tests only: forget the page's memory of dismissals. */
export function resetAgentUpdateDismissalsForTests(): void {
  memory = [];
  version += 1;
}
