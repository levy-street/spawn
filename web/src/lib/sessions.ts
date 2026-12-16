import {
  agentDisplayName,
  commandBasename,
  SHELL_COMMANDS,
  stripExecutableSuffix,
} from "@/lib/agent-identity";
import type { Agent, Session, Workspace } from "@/lib/api";
import { chatTitleFor } from "@/lib/chat-titles";
import { isFilesWidget, readingOrder } from "@/lib/grid";
import {
  copyTabName,
  type LayoutV3,
  nextTabName,
  tabOfSession,
  type WorkspaceTab,
} from "@/lib/tabs";

/**
 * Pure derivation helpers for sessions: display titles, activity labels and
 * tones, attention states, and the shell matcher the shortcut bar keys off.
 */

/** Status-dot tone; maps 1:1 to the `--tone-*` design tokens. */
export type SessionActivityTone = "active" | "waiting" | "idle" | "offline";

/**
 * Display title: the explicit name when there is one, else the name of the
 * chat running in it (`lib/chat-titles.ts`), else the folder the session sits
 * in and what is running there — "spawn · Claude Code" — which is what tells
 * two panes apart at a glance. The host lives in the header's tooltip
 * instead; it rarely differs between panes.
 */
/**
 * The name someone gave this window, if any. Servers before 2026-10 named
 * every window "<host> - <folder>" themselves; that is shown beside it already
 * (the where chip), so a name of exactly that shape counts as no name.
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

export function sessionTitle(session: Session): string {
  const name = sessionOwnName(session) ?? chatTitleFor(session);
  if (name) return name;
  const folder = session.cwd.trim() ? lastCwdDir(session.cwd) : null;
  const running = agentDisplayName(session.foreground_command);
  if (folder) return `${folder} · ${running}`;
  return `${session.id.slice(0, 8)} · ${running}`;
}

/**
 * A pane header's title: the window's own name, else its chat's, else what
 * runs in it. The where chip beside it already carries host and folder.
 */
export function paneTitle(session: Session): string {
  return (
    sessionOwnName(session) ?? chatTitleFor(session) ?? agentDisplayName(session.foreground_command)
  );
}

/** Names the strip gives a new tab ("Tab 3"): such a tab has not been named. */
export function isDefaultTabName(name: string): boolean {
  return /^Tab \d+$/.test(name.trim());
}

/**
 * The name a duplicate of `tab` is stored under: a named tab's copy is
 * "<name> copy", an unnamed tab's is the next "Tab N" (and so is drawn with
 * its first window's title, like the tab it copies).
 */
export function duplicateTabName(layout: LayoutV3, tab: Pick<WorkspaceTab, "name">): string {
  return isDefaultTabName(tab.name) ? nextTabName(layout) : copyTabName(layout, tab.name);
}

/**
 * What a tab's label says. A tab someone named keeps its name; one still
 * called "Tab N" takes its first window's title, and counts the rest — "Fix
 * the login flow + 2". Worked out where it is drawn and never saved, so a
 * chat's name never reaches the stored layout. The phone applies the same
 * rule (mobile/src/data/layout/tabs.ts).
 */
export function tabDisplayName(
  tab: Pick<WorkspaceTab, "name" | "layout">,
  sessionsById: ReadonlyMap<string, Session>,
): string {
  if (!isDefaultTabName(tab.name)) return tab.name;
  const windows = readingOrder(tab.layout.tiles.filter((tile) => !isFilesWidget(tile.widget)))
    .map((id) => sessionsById.get(id))
    .filter((session): session is Session => session !== undefined);
  const first = windows[0];
  if (!first) return tab.name;
  const title = sessionTitle(first);
  return windows.length > 1 ? `${title} + ${windows.length - 1}` : title;
}

/**
 * What a window's rename field starts with: the name someone gave it, never a
 * title worked out for it (a chat's name, or a server-made "<host> - <folder>"
 * name). The displayed title goes in as the placeholder instead, so a chat's
 * name reaches the server only if someone types it.
 */
export function windowRenameDraft(session: Pick<Session, "name" | "host_name">): string {
  return sessionOwnName(session) ?? "";
}

/**
 * What submitting a window's rename field asks the server for: the new name,
 * null to clear the name, or undefined to send nothing — the field still
 * holds the name it started with, or the name already stored.
 */
export function windowRenameRequest(
  session: Pick<Session, "name" | "host_name">,
  draft: string,
): string | null | undefined {
  const next = draft.trim() || null;
  if (next === session.name || next === sessionOwnName(session)) return undefined;
  return next;
}

/**
 * What a tab's rename field starts with: its stored name, or nothing when it
 * has none of its own ("Tab N", which is drawn as its window's title). The
 * label goes in as the placeholder.
 */
export function tabRenameDraft(tab: Pick<WorkspaceTab, "name">): string {
  return isDefaultTabName(tab.name) ? "" : tab.name;
}

/** The longest tab name the strip stores. */
export const MAX_TAB_NAME_CHARS = 64;

/**
 * The name to store from a tab's rename field, or undefined to store
 * nothing: an empty field keeps the tab's name, and so does the stored name.
 */
export function tabRenameRequest(
  tab: Pick<WorkspaceTab, "name">,
  draft: string,
): string | undefined {
  const name = draft.trim().slice(0, MAX_TAB_NAME_CHARS);
  if (!name || name === tab.name) return undefined;
  return name;
}

/** Full context for a title's tooltip: host, path, and what is running. */
export function sessionTitleDetail(session: Session): string {
  const host = session.host_name?.trim();
  const cwd = session.cwd.trim() || "unknown folder";
  const running = agentDisplayName(session.foreground_command);
  return `${host ? `${host} · ` : ""}${cwd} · ${running}`;
}

function lastCwdDir(cwd: string): string {
  const trimmed = cwd.trim();
  const normalized = trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalized) return trimmed || "/";
  return normalized.split("/").at(-1) || normalized;
}

export function sessionStatusLabel(session: Session): string {
  return session.status.toUpperCase();
}

export function sessionActivityLabel(session: Session): string {
  return session.activity_label || sessionStatusLabel(session);
}

export function sessionActivityDetail(session: Session): string {
  const label = sessionActivityLabel(session);
  const age = relativeTime(session.last_activity_at);
  return age ? `${label} · ${age}` : label;
}

export function sessionActivityTone(session: Session): SessionActivityTone {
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

export function relativeTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (seconds < 5) return "now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/**
 * Attention states a multi-pane workspace should surface at a glance: a window
 * that stopped, or went quiet waiting on you, *since you last saw it*. A
 * finished chat you have already read is not news, so it wears no badge until
 * it does something new. "Seen" is the server's `attention_seen_at`, shared by
 * every device; the phone applies the same rule (mobile selectors/session.ts).
 */
export function sessionNeedsAttention(session: Session): "waiting" | "dead" | null {
  const level = sessionAttentionState(session);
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
 * Which on-screen windows to tell the server you have seen, recording each ask
 * in `asked` (window id to the state it was asked for).
 *
 * One ask per state of a window: its status, when it ended and when it last
 * printed. The seen stamp itself is not part of that state, so an answer
 * never earns another ask. A stamp that fails to clear the badge here (a
 * server clock that stepped back, or an offset-less SQLite time read across a
 * daylight-saving change) waits for the window to do something new instead
 * of asking again on every answer. A refetch that changes nothing asks
 * nothing.
 */
export function sessionsToMarkSeen(
  onScreen: readonly (Session | undefined)[],
  asked: Map<string, string>,
): Session[] {
  const due: Session[] = [];
  for (const session of onScreen) {
    if (!session || sessionNeedsAttention(session) === null) continue;
    const key = [session.status, session.exited_at, session.last_output_at].join("|");
    if (asked.get(session.id) === key) continue;
    asked.set(session.id, key);
    due.push(session);
  }
  return due;
}

/**
 * The owner's own mark on a window, set from the orb on it: it is fine, it
 * needs attention, it is urgent. Separate from the automatic attention above,
 * which says what the window did; this says what the owner thinks of it. The
 * phone keeps the same list and words (mobile selectors/session.ts).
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
 * The most pressing mark among some windows, for the tab and the sidebar to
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

/** What the window is doing, seen or not: stopped, or quiet waiting on you. */
export function sessionAttentionState(session: Session): "waiting" | "dead" | null {
  if (session.status === "exited" || session.status === "killed") return "dead";
  if (session.activity_state === "waiting") return "waiting";
  return null;
}

/**
 * True when a reported foreground command is a shell. The daemon reports the
 * process basename only; login shells prefix argv[0] with "-" (e.g. "-zsh"),
 * which the kernel-derived name can carry through, and Windows carries the
 * executable extension ("pwsh.exe").
 */
export function isShellCommand(command: string | null | undefined): boolean {
  if (!command) return false;
  const name = command.startsWith("-") ? command.slice(1) : command;
  return SHELL_COMMANDS.has(stripExecutableSuffix(name.toLowerCase()));
}

/**
 * Whether the session currently shows a shell prompt: the shell itself is in
 * the foreground, or the worker predates foreground reporting (null).
 */
export function sessionAtShell(session: Session): boolean {
  return session.foreground_command === null || isShellCommand(session.foreground_command);
}

/**
 * Where opening a session should land: the workspace tab holding it, focused
 * on it — or the standalone session page, which exists even for a session no
 * workspace references. Same rule the alert toasts navigate by.
 */
export function sessionHref(
  sessionId: string,
  workspaces: readonly Pick<Workspace, "id" | "layout">[],
): string {
  for (const workspace of workspaces) {
    const tab = tabOfSession(workspace.layout, sessionId);
    if (tab) return `/w/${workspace.id}?tab=${tab.id}&focus=${sessionId}`;
  }
  return `/sessions/${sessionId}`;
}

/**
 * Which installed agent a session is running, matched on the daemon-reported
 * foreground process: its basename against the first real word of an agent's
 * command (env assignments skipped, path stripped). Null for a shell prompt,
 * or for a foreground process no agent claims — the caller then treats the
 * session as a plain shell.
 *
 * Both sides are compared with the Windows executable extension stripped: a
 * Windows host reports "claude.exe" for the agent the registry spells
 * "claude", and an exact match would call that pane a plain shell — which is
 * how duplicating a Claude Code pane on Windows used to produce an empty one.
 */
export function runningAgent<T extends Pick<Agent, "command">>(
  session: Pick<Session, "foreground_command"> | undefined,
  agents: readonly T[],
): T | null {
  const reported = session?.foreground_command?.trim();
  if (!reported || isShellCommand(reported)) return null;
  // Login shells prefix argv[0] with "-"; the same can reach any basename.
  const name = stripExecutableSuffix(
    (reported.startsWith("-") ? reported.slice(1) : reported).toLowerCase(),
  );
  return (
    agents.find(
      (agent) => stripExecutableSuffix(commandBasename(agent.command).toLowerCase()) === name,
    ) ?? null
  );
}

/**
 * What kind of window this is: the agent it was opened as, else whatever its
 * foreground process says is running in it.
 *
 * The recorded type comes first because it is the durable answer. The
 * foreground is a snapshot of one process: it says "shell" for a window whose
 * agent has been quit or is between runs, and it names the interpreter rather
 * than the tool for any CLI that ships as a script — a Hermes window reports
 * "python3", which matches no agent's command and used to duplicate as a bare
 * shell. A window opened by hand — someone typed `claude` at the prompt
 * themselves — has nothing recorded, and the foreground is then the only
 * answer there is, so it is still asked.
 */
export function sessionAgent<T extends Pick<Agent, "id" | "command">>(
  session: Pick<Session, "foreground_command" | "agent_id"> | undefined,
  agents: readonly T[],
): T | null {
  const recorded = session?.agent_id;
  const known = recorded ? agents.find((agent) => agent.id === recorded) : undefined;
  // A recorded id no agent claims — a custom definition deleted since — is a
  // type nothing can launch any more, so the live process answers instead.
  return known ?? runningAgent(session, agents);
}
