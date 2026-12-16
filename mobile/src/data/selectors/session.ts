import { identifyAgent } from "@/data/selectors/agent";
import { chatTitleFor } from "@/data/stores/chat-titles";
import type {
  ActivityPresentation,
  ActivityTone,
  AgentDef,
  Attention,
  DisplayStatus,
  Host,
  Session,
  TransportPresentation,
  TransportState,
} from "@/data/types/domain";

const ACTIVE_OUTPUT_MS = 3_000;
const WAITING_OUTPUT_MS = 8_000;

function timestamp(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function latestActivityAt(session: Session): string | null {
  const values = [
    session.last_output_at,
    session.last_input_at,
    session.exited_at,
    session.started_at,
  ].filter((value): value is string => value !== null);
  return values.sort((a, b) => (timestamp(b) ?? 0) - (timestamp(a) ?? 0))[0] ?? null;
}

export function deriveActivity(session: Session, now = Date.now()): ActivityPresentation {
  const terminal = (state: string, label: string): ActivityPresentation => ({
    state,
    label,
    last_activity_at: latestActivityAt(session),
  });
  if (session.status === "starting") return terminal("starting", "Starting");
  if (session.status === "exited") return terminal("exited", "Exited");
  if (session.status === "killed") return terminal("killed", "Killed");
  if (session.status !== "running") {
    const label = session.status
      .replaceAll("_", " ")
      .replace(/\b\w/g, (letter) => letter.toUpperCase());
    return terminal(session.status, label);
  }

  const outputAt = timestamp(session.last_output_at);
  const inputAt = timestamp(session.last_input_at);
  if (outputAt === null) {
    const startedAt = timestamp(session.started_at) ?? now;
    return now - startedAt >= WAITING_OUTPUT_MS
      ? terminal("quiet", "Quiet")
      : terminal("starting", "Starting");
  }
  if (now - outputAt <= ACTIVE_OUTPUT_MS) return terminal("active", "Active");
  if (inputAt !== null && inputAt > outputAt) return terminal("input_sent", "Input sent");
  if (now - outputAt >= WAITING_OUTPUT_MS) return terminal("waiting", "Awaiting input");
  return terminal("quiet", "Quiet");
}

export function activityTone(session: Session): ActivityTone {
  switch (session.activity_state) {
    case "active":
      return "active";
    case "waiting":
    case "input_sent":
    case "starting":
      return "waiting";
    case "quiet":
      return "idle";
    default:
      return session.status === "running" ? "idle" : "offline";
  }
}

export function sessionAttention(session: Session): Attention {
  if (session.status === "exited" || session.status === "killed") return "dead";
  if (session.activity_state === "waiting") return "waiting";
  return null;
}

/**
 * What badges count: a window that stopped, or went quiet waiting on you,
 * *since you last saw it*. A finished chat already read is not news, so it
 * wears no badge until it does something new. "Seen" is the server's
 * `attention_seen_at`, shared by every device; the browser applies the same
 * rule (web/src/lib/sessions.ts `sessionNeedsAttention`).
 */
export function sessionUnseenAttention(session: Session): Attention {
  const level = sessionAttention(session);
  if (level === null) return null;
  const seen = session.attention_seen_at ? Date.parse(session.attention_seen_at) : Number.NaN;
  if (!Number.isFinite(seen)) return level;
  const since = Date.parse(
    (level === "dead" ? (session.exited_at ?? session.started_at) : session.last_output_at) ?? "",
  );
  // No moment to compare means nothing proves it was seen; keep the badge.
  if (!Number.isFinite(since)) return level;
  return since > seen ? level : null;
}

/**
 * The owner's own mark on a window, set from the orb on it: it is fine, it
 * needs attention, it is urgent. Separate from the automatic attention above,
 * which says what the window did; this says what the owner thinks of it. The
 * browser keeps the same list and words (web/src/lib/sessions.ts).
 */
export type SessionFlag = "fine" | "attention" | "urgent";

/** Mildest first, which is also the order the orb's menu offers them. */
export const SESSION_FLAGS: readonly SessionFlag[] = ["fine", "attention", "urgent"];

export const SESSION_FLAG_LABEL: Record<SessionFlag, string> = {
  fine: "Fine",
  attention: "Needs attention",
  urgent: "Urgent",
};

/** What a window's orb says about the mark on it, in a sentence. */
export const SESSION_FLAG_MARKED_LABEL: Record<SessionFlag, string> = {
  fine: "Marked fine",
  attention: "Marked as needing attention",
  urgent: "Marked urgent",
};

/**
 * The most pressing mark among some windows, for a tab or a workspace to
 * carry. Only the marks that ask for something travel: a window marked fine
 * is the absence of news, so it never lights its tab.
 */
export function worstFlag(
  sessions: Iterable<Pick<Session, "flag"> | undefined>,
): Exclude<SessionFlag, "fine"> | null {
  let worst: Exclude<SessionFlag, "fine"> | null = null;
  for (const session of sessions) {
    if (session?.flag === "urgent") return "urgent";
    if (session?.flag === "attention") worst = "attention";
  }
  return worst;
}

/** What a tab or workspace says about the worst mark behind it. */
export function flagSummaryLabel(flag: Exclude<SessionFlag, "fine">): string {
  return flag === "urgent"
    ? "A window is marked urgent"
    : "A window is marked as needing attention";
}

export function attentionRank(session: Session): number {
  const attention = sessionAttention(session);
  return attention === "dead" ? 2 : attention === "waiting" ? 1 : 0;
}

function transportPresentation(transport: TransportState): TransportPresentation {
  if (transport === "ready") return "connected";
  if (transport === "closed" || transport === "failed") return "offline";
  return "connecting";
}

export function displayStatus(
  session: Session,
  host: Host | null,
  transport: TransportState,
): DisplayStatus {
  return {
    process: session.status,
    activity: session.activity_state,
    host: host === null ? "unknown" : host.status === "online" ? "online" : "offline",
    transport,
    transportPresentation: transportPresentation(transport),
    attention: sessionAttention(session),
    label: session.activity_label || session.status.toUpperCase(),
    tone: activityTone(session),
    pulse: session.activity_state === "active",
  };
}

function basename(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  return normalized.split(/[\\/]/).pop() ?? "";
}

/**
 * The name someone gave this window, if any. Servers before 2026-10 named
 * every window "<host> - <folder>" themselves; host and folder are shown
 * beside it already, so a name of exactly that shape counts as no name. The
 * browser applies the same rule (web/src/lib/sessions.ts).
 */
export function sessionOwnName(session: Pick<Session, "name" | "host_name">): string | null {
  const name = session.name?.trim();
  if (!name) return null;
  const host = session.host_name?.trim();
  if (host && name.startsWith(`${host} - `) && !/[\\/]/.test(name.slice(host.length + 3))) {
    return null;
  }
  return name;
}

/**
 * Display title: the name someone gave the window, else the name of the chat
 * running in it (`data/chat-titles.ts`, read from the host and never sent to
 * the server), else the folder it sits in and what is running there —
 * "spawn · Claude Code". The browser applies the same order
 * (web/src/lib/sessions.ts).
 */
export function sessionTitle(session: Session, agents: readonly AgentDef[] = []): string {
  const explicit = sessionOwnName(session) ?? chatTitleFor(session);
  if (explicit) return explicit;
  const identity = identifyAgent(session.foreground_command, agents);
  const directory = basename(session.cwd);
  return `${directory || session.id.slice(0, 8)} · ${identity.displayName}`;
}

/**
 * The full-screen terminal's title: the window's own name, else its chat's,
 * else the title the terminal last set (OSC), else "Terminal".
 */
export function terminalScreenTitle(
  session: Pick<Session, "id" | "name" | "host_name" | "foreground_command">,
  lastKnownTitle: string | null,
): string {
  return sessionOwnName(session) ?? chatTitleFor(session) ?? lastKnownTitle ?? "Terminal";
}

/**
 * What a window's rename field starts with: the name someone gave it, never a
 * title worked out for it (a chat's name, or a server-made "<host> - <folder>"
 * name). The displayed title goes in as the placeholder, so a chat's name
 * reaches the server only if someone types it. The browser does the same
 * (web/src/lib/sessions.ts).
 */
export function windowRenameDraft(session: Pick<Session, "name" | "host_name">): string {
  return sessionOwnName(session) ?? "";
}

/**
 * The name the terminal screen's rename field saves, or null to save
 * nothing: an empty field is no name there, and neither is the name the
 * field started with.
 */
export function terminalRenameValue(draft: string, startedWith: string): string | null {
  const name = draft.trim();
  return name.length === 0 || name === startedWith.trim() ? null : name;
}

export function sessionTitleDetail(session: Session): string {
  return session.cwd;
}

export function relativeTime(value: string | null, now = Date.now()): string | null {
  const then = timestamp(value);
  if (then === null) return null;
  const seconds = Math.max(0, Math.floor((now - then) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function terminalHasNewOutput(
  overlayMounted: boolean,
  atLiveEdge: boolean,
  outputArrivedSinceLeavingLiveEdge: boolean,
): boolean {
  return overlayMounted && !atLiveEdge && outputArrivedSinceLeavingLiveEdge;
}

/** Alerts are transient; spawn has no durable unread entity. */
export function durableUnreadCount(): 0 {
  return 0;
}
