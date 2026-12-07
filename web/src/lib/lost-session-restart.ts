/**
 * A window whose host says it does not run the session, while the server's
 * row says it runs, shows "This session is no longer running on <host>". On a
 * host whose daemon reports every exit it sees (`reliable_exit_reports_since`)
 * a session started since then is most likely lost, not ended, so the window
 * restarts it by itself: once, in front of a person, through the same restart
 * as the window menu's. `daemon/CLAUDE.md` ("Session exits") lists the rare
 * cases where the shell was in fact ended; the bounds here contain them.
 *
 * Everything decided is decided here, in one pure function; the hook
 * (`hooks/useLostSessionRestart.ts`) only gathers its inputs and acts on the
 * answer. The phone has the same rule (`mobile/src/data/selectors/`).
 */

import { ApiError } from "@/lib/api";

/** The switch: false turns the whole behaviour off. */
export const LOST_SESSION_RESTARTS = true;
/** One automatic restart per session per device inside this. */
export const LOST_SESSION_RESTART_INTERVAL_MS = 10 * 60_000;
/** A run younger than this is never restarted by itself (`just-started`). */
export const LOST_SESSION_RESTART_MIN_AGE_MS = 15_000;
/** What this device remembers of its automatic restarts lasts this long. */
export const LOST_SESSION_RESTART_MEMORY_MS = 24 * 60 * 60_000;
/** Local storage key: `{ [sessionId]: epoch ms of this device's last one }`. */
export const LOST_SESSION_RESTARTS_KEY = "spawn.lostSessionRestarts";
/** The server's answer to a restart that named a run the window is no longer
 *  on (`expected_started_at`): another device restarted or moved it first. */
export const RESTART_CONFLICT = "restart_conflict";

export type LostSessionRow = { status: string; started_at: string; host_id: string };
/** One run of a session: the host it ran on and when it started. */
export type LostSessionRun = { hostId: string; startedAt: string };
export type LostSessionHost = {
  id: string;
  status: string;
  reliable_exit_reports_since?: string | null;
};

export type LostSessionRestartInput = {
  /** The switch; `LOST_SESSION_RESTARTS` unless a test says otherwise. */
  enabled?: boolean;
  /** The session's row as this window has it. */
  session: LostSessionRow | null | undefined;
  /** The host's `/api/hosts` payload. */
  host: LostSessionHost | null | undefined;
  /** The run the host answered `session_not_running` for, as the terminal
   *  attached it; null when it has not. It counts only for the row's run. */
  refusedRun: LostSessionRun | null;
  /** The page is in front and this session's terminal is on screen. */
  visible: boolean;
  /** A restart or a close of this session is already in hand. */
  busy: boolean;
  /** When this device last restarted this session by itself, or null. */
  lastAutoRestartAt: number | null;
  now: number;
  /** The row fetched again just before sending; absent until then, null when
   *  the server no longer has it. */
  recheck?: LostSessionRow | null;
};

export type LostSessionRestartDecline =
  | "off"
  | "busy"
  | "no-session"
  | "not-running"
  | "host-unknown"
  | "host-offline"
  | "host-runs-it"
  | "refusal-of-another-run"
  | "exits-unreliable"
  | "started-before-reliable"
  | "just-started"
  | "not-visible"
  | "restarted-recently"
  | "needs-recheck"
  | "changed";

export type LostSessionRestartVerdict =
  | { restart: true }
  | { restart: false; reason: LostSessionRestartDecline };

/**
 * A server time as epoch ms. The server writes UTC, with or without the zone
 * (a SQLite row comes back without one); a time without one is read as UTC,
 * never as this device's local time.
 */
export function serverTime(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const zoned = /(Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : `${value}Z`;
  return Date.parse(zoned);
}

/** The same instant, however the server spelt it; never two unreadable times. */
function sameInstant(a: string, b: string): boolean {
  const at = serverTime(a);
  return !Number.isNaN(at) && at === serverTime(b);
}

/** Whether `error` is the server's `restart_conflict`: a clean decline. */
export function isRestartConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.detail === RESTART_CONFLICT;
}

function decline(reason: LostSessionRestartDecline): LostSessionRestartVerdict {
  return { restart: false, reason };
}

/**
 * Restart, or the reason not. Restart only with a re-check in hand: without
 * one, a session that qualifies answers `needs-recheck`, and the caller
 * fetches the row and asks again.
 */
export function decideLostSessionRestart({
  enabled = LOST_SESSION_RESTARTS,
  session,
  host,
  refusedRun,
  visible,
  busy,
  lastAutoRestartAt,
  now,
  recheck,
}: LostSessionRestartInput): LostSessionRestartVerdict {
  if (!enabled) return decline("off");
  if (busy) return decline("busy");
  if (!session) return decline("no-session");
  // Exited and killed show "Shell exited"; starting is a restart under way.
  if (session.status !== "running") return decline("not-running");
  if (!host || host.id !== session.host_id) return decline("host-unknown");
  if (host.status !== "online") return decline("host-offline");
  if (!refusedRun) return decline("host-runs-it");
  // A refusal of an earlier run (or one on another host) says nothing about
  // the run this row names.
  if (
    refusedRun.hostId !== session.host_id ||
    !sameInstant(refusedRun.startedAt, session.started_at)
  ) {
    return decline("refusal-of-another-run");
  }
  const since = serverTime(host.reliable_exit_reports_since);
  if (Number.isNaN(since)) return decline("exits-unreliable");
  // Started under an older daemon, which may have lost its exit.
  const started = serverTime(session.started_at);
  if (Number.isNaN(started) || started < since) return decline("started-before-reliable");
  // A run that has only just started may not have reached its host yet: a
  // terminal can attach while the row still says starting and be refused for
  // the new run, then see the row turn running. Restarting then would end
  // the run just launched, so a run younger than this is left alone. There
  // is no timer: one really lost this young shows the notice and its Restart
  // and is not restarted by itself (a run that dies at once is not one to
  // relaunch blindly). Measured on this device's clock against the server's
  // start: a clock behind the server's waits longer; one ahead of it narrows
  // the wait. Skew is not corrected for.
  if (now - started < LOST_SESSION_RESTART_MIN_AGE_MS) return decline("just-started");
  if (!visible) return decline("not-visible");
  if (lastAutoRestartAt !== null && now - lastAutoRestartAt < LOST_SESSION_RESTART_INTERVAL_MS) {
    return decline("restarted-recently");
  }
  if (recheck === undefined) return decline("needs-recheck");
  // Starting, or a new start time: another device is already on it.
  if (
    recheck === null ||
    recheck.status !== "running" ||
    !sameInstant(recheck.started_at, session.started_at) ||
    recheck.host_id !== session.host_id
  ) {
    return decline("changed");
  }
  return { restart: true };
}

export type LostSessionRestarts = Record<string, number>;

/** The remembered restarts, without any older than a day. */
export function pruneLostSessionRestarts(
  restarts: LostSessionRestarts,
  now: number,
): LostSessionRestarts {
  const kept: LostSessionRestarts = {};
  for (const [id, at] of Object.entries(restarts)) {
    if (Number.isFinite(at) && Math.abs(now - at) < LOST_SESSION_RESTART_MEMORY_MS) kept[id] = at;
  }
  return kept;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readAll(storage: StorageLike | null, now: number): LostSessionRestarts {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(LOST_SESSION_RESTARTS_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const numbers: LostSessionRestarts = {};
    for (const [id, at] of Object.entries(parsed)) if (typeof at === "number") numbers[id] = at;
    return pruneLostSessionRestarts(numbers, now);
  } catch {
    return {};
  }
}

// Written and read alongside storage, so a page whose storage is refused (a
// private window) still keeps the ten minutes for as long as it is open.
const memory = new Map<string, number>();

/** Forgets what this page remembers outside storage (tests). */
export function resetLostSessionRestartMemory(): void {
  memory.clear();
}

/** When this device last restarted `sessionId` by itself, or null. */
export function lastLostSessionRestart(
  sessionId: string,
  now: number,
  storage: StorageLike | null = defaultStorage(),
): number | null {
  const remembered = pruneLostSessionRestarts(Object.fromEntries(memory), now)[sessionId];
  const stored = readAll(storage, now)[sessionId];
  const known = [remembered, stored].filter((at): at is number => at !== undefined);
  return known.length > 0 ? Math.max(...known) : null;
}

/** Remembers an automatic restart of `sessionId` at `now`, pruning old ones. */
export function rememberLostSessionRestart(
  sessionId: string,
  now: number,
  storage: StorageLike | null = defaultStorage(),
): void {
  memory.set(sessionId, now);
  try {
    const all = readAll(storage, now);
    all[sessionId] = now;
    storage?.setItem(LOST_SESSION_RESTARTS_KEY, JSON.stringify(all));
  } catch {
    // Storage refused (private window, quota): this page still remembers, in
    // `memory`, until it is closed or reloaded.
  }
}
