import { identifyAgent } from "@/data/selectors/agent";
import type { Session } from "@/data/types/domain";
import {
  CONVERSATION_CAPABILITY,
  type ConversationInspection,
} from "@/terminal/transport/conversation-codec";
import { canonicalConversationId } from "@/terminal/transport/conversation-id";
import { AGENT_TRANSCRIPTS_OP, collectHostStream } from "@/terminal/transport/host-ctl-codec";
import type {
  AgentTranscriptQuery,
  AgentTranscriptReport,
  HostRangeFile,
  HostRequestOptions,
} from "@/terminal/transport/types";

/**
 * A window's chat name: what Claude Code calls the conversation running in it
 * — the name given with `/rename`, else the title Claude Code wrote for it.
 *
 * Both live in Claude Code's own record of the conversation on the host
 * (`custom-title` and `ai-title` lines in its `.jsonl`), which Claude Code
 * re-appends at the end of every turn. The daemon locates the file
 * (`agent.transcripts`) and this phone reads only its tail (`fs.read.range`),
 * then only the bytes added since. A chat name is conversation content: it
 * goes from the host to this phone and never to the server (docs/TRUST.md),
 * so it is never written into a session's `name`, a tab's name or a workspace
 * layout. It is kept on this phone under the signed-in account
 * (`data/stores/chat-titles.ts`) so a launch shows it at once; signing out,
 * or the server signing this phone out, clears it.
 *
 * The browser applies the same rules (web/src/lib/chat-titles.ts).
 */

const CLAUDE_KIND = "claude-code";
const RANGE_OP = "fs.read.range";
/**
 * All a first look reads: the end of the file. Claude Code re-appends its
 * title lines (the `custom-title` beside the `ai-title` once a chat has been
 * renamed) at the end of every turn, so a file at rest ends within a few tens
 * of kilobytes of one. A first look that lands in a long turn may find none;
 * the window keeps its usual title until the turn ends and the appended lines
 * are read.
 */
export const TAIL_CHUNK_BYTES = 512 * 1024;
/** More new bytes than this since the last look, and the tail is read afresh. */
const MAX_APPEND_BYTES = 4 * 1024 * 1024;
const MAX_TITLE_CHARS = 120;
const REQUEST_TIMEOUT_MS = 8_000;

/** A window is looked at again no sooner than this after the last look… */
export const MIN_GAP_MS = 15_000;
/** …and no later than this while it runs Claude Code, which is how a
 *  `/rename` typed with nothing else changing is still noticed. */
export const MAX_GAP_MS = 60_000;
/** The longest a host that keeps failing is left alone. */
export const MAX_HOST_REST_MS = 5 * 60_000;

/** What this phone last learnt about one window's conversation. */
export interface ChatTitleRecord {
  conversationId: string;
  path: string;
  /** Bytes of the file already read: the end of its last whole line. */
  scannedTo: number;
  /** The `/rename` name. */
  custom: string | null;
  /** The title Claude Code wrote. */
  ai: string | null;
  checkedAt: number;
}

export interface TitleScan {
  custom: string | null;
  ai: string | null;
}

/** The name a record shows: the `/rename` name, else the written title. */
export function shownChatTitle(record: TitleScan | null | undefined): string | null {
  return record ? (record.custom ?? record.ai) : null;
}

/** One line, trimmed and bounded, or null when nothing is left. */
export function cleanChatTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Control characters (C0 and C1: an escape sequence in a title) and format
  // characters (bidirectional overrides, zero-width marks) read as spaces.
  const spaced = value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
  const flat = spaced.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  // Cut by code point, so a character outside the BMP is never split.
  const chars = Array.from(flat);
  return chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS - 1).join("")}…` : flat;
}

/**
 * The last `/rename` name and the last written title in a stretch of a
 * conversation file. Lines that are cut or not JSON are skipped: a stretch
 * read from the middle of a file starts partway through one.
 */
export function scanChatTitles(text: string): TitleScan {
  let custom: string | null = null;
  let ai: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object") continue;
    const { type, customTitle, aiTitle } = record as Record<string, unknown>;
    if (type === "custom-title") custom = cleanChatTitle(customTitle) ?? custom;
    else if (type === "ai-title") ai = cleanChatTitle(aiTitle) ?? ai;
  }
  return { custom, ai };
}

/** `-title"`, the tail both title lines' `type` values share. */
const TITLE_MARKER = [0x2d, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x22] as const;
const NEWLINE = 0x0a;

function markerAt(bytes: Uint8Array, at: number): boolean {
  for (let index = 0; index < TITLE_MARKER.length; index += 1) {
    if (bytes[at + index] !== TITLE_MARKER[index]) return false;
  }
  return true;
}

/**
 * `scanChatTitles` over raw bytes, decoding only the lines that could be
 * title lines. A tail step is half a megabyte of conversation, and the
 * phone has no reason to turn all of it into a string.
 */
export function scanChatTitleBytes(bytes: Uint8Array): TitleScan {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let from = 0;
  for (;;) {
    const at = bytes.indexOf(TITLE_MARKER[0], from);
    if (at === -1 || at + TITLE_MARKER.length > bytes.length) break;
    if (!markerAt(bytes, at)) {
      from = at + 1;
      continue;
    }
    const start = bytes.lastIndexOf(NEWLINE, at) + 1;
    const newline = bytes.indexOf(NEWLINE, at);
    const end = newline === -1 ? bytes.length : newline;
    lines.push(decoder.decode(bytes.subarray(start, end)));
    from = end + 1;
  }
  return scanChatTitles(lines.join("\n"));
}

/** Two scans of one file, `later` read from further along it. */
export function mergeTitleScans(earlier: TitleScan, later: TitleScan): TitleScan {
  return { custom: later.custom ?? earlier.custom, ai: later.ai ?? earlier.ai };
}

/** The offset just past the last newline in `bytes`, or -1 without one. */
export function endOfLastLine(bytes: Uint8Array): number {
  const at = bytes.lastIndexOf(NEWLINE);
  return at === -1 ? -1 : at + 1;
}

/** True when the window is running Claude Code right now. */
export function runsClaudeCode(session: Pick<Session, "foreground_command">): boolean {
  return (
    Boolean(session.foreground_command) &&
    identifyAgent(session.foreground_command, []).kind === CLAUDE_KIND
  );
}

// ─── Asking the host ────────────────────────────────────────────────────────

/** The part of a host channel a refresh uses (`StreamingHostTransport`). */
export interface TitleClient {
  hasCapability(operation: string): boolean;
  inspectConversation(
    sessionId: string,
    options?: HostRequestOptions,
  ): Promise<ConversationInspection>;
  agentTranscripts?(
    query: AgentTranscriptQuery,
    options?: HostRequestOptions,
  ): Promise<AgentTranscriptReport>;
  readRange(
    path: string,
    offset: number,
    length: number,
    options?: HostRequestOptions,
  ): Promise<HostRangeFile>;
}

async function readBytes(
  client: TitleClient,
  path: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  const range = await client.readRange(path, offset, length, { timeoutMs: REQUEST_TIMEOUT_MS });
  return collectHostStream(range.stream);
}

/** Whether a host's daemon can name chats at all. */
export function canReadChatTitles(client: TitleClient): boolean {
  return (
    typeof client.agentTranscripts === "function" &&
    client.hasCapability(AGENT_TRANSCRIPTS_OP) &&
    client.hasCapability(RANGE_OP)
  );
}

/** Read the last `TAIL_CHUNK_BYTES` of the file, and nothing before them. */
async function scanTail(
  client: TitleClient,
  path: string,
  size: number,
): Promise<{ scan: TitleScan; scannedTo: number }> {
  const start = Math.max(0, size - TAIL_CHUNK_BYTES);
  const bytes = await readBytes(client, path, start, size - start);
  const whole = endOfLastLine(bytes);
  if (whole === -1) return { scan: { custom: null, ai: null }, scannedTo: start };
  return { scan: scanChatTitleBytes(bytes.subarray(0, whole)), scannedTo: start + whole };
}

/**
 * Look up one window's chat name on its host. Resolves to the new record,
 * null when the window has no conversation to name, or undefined when the
 * host could not say — the caller then keeps what it had. A record with no
 * name yet still says how far the file was read, so the next look reads only
 * what was appended after it.
 */
export async function refreshChatTitle(
  client: TitleClient,
  session: Pick<Session, "id" | "cwd" | "agent_session_id">,
  previous: ChatTitleRecord | null,
  now: number = Date.now(),
): Promise<ChatTitleRecord | null | undefined> {
  const locate = client.agentTranscripts?.bind(client);
  if (!locate || !canReadChatTitles(client)) return undefined;
  // The live conversation first: `/resume` or `/clear` moves a window to
  // another one without telling the server.
  let conversationId: string | null = null;
  if (client.hasCapability(CONVERSATION_CAPABILITY)) {
    try {
      const inspected = await client.inspectConversation(session.id, {
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      conversationId = canonicalConversationId(inspected.conversation_id);
    } catch {
      // Fall back to the conversation the server recorded.
    }
  }
  conversationId ??= canonicalConversationId(session.agent_session_id);
  // Without an id the folder's newest conversation is only a guess, and two
  // windows in one folder would both wear it.
  if (!conversationId) return null;

  const report = await locate(
    { agentKind: CLAUDE_KIND, conversationId, cwd: session.cwd },
    { timeoutMs: REQUEST_TIMEOUT_MS },
  );
  const file = report.transcripts.find(
    (item) =>
      item.role === "conversation" &&
      (item.conversation_id === conversationId || item.name === `${conversationId}.jsonl`),
  );
  if (!file) return null;

  const same =
    previous !== null &&
    previous.conversationId === conversationId &&
    previous.path === file.path &&
    file.size >= previous.scannedTo;
  if (same && file.size === previous.scannedTo) return { ...previous, checkedAt: now };
  if (same && file.size - previous.scannedTo <= MAX_APPEND_BYTES) {
    const bytes = await readBytes(
      client,
      file.path,
      previous.scannedTo,
      file.size - previous.scannedTo,
    );
    const whole = endOfLastLine(bytes);
    if (whole === -1) return { ...previous, checkedAt: now };
    const scan = mergeTitleScans(previous, scanChatTitleBytes(bytes.subarray(0, whole)));
    return {
      ...previous,
      ...scan,
      scannedTo: previous.scannedTo + whole,
      checkedAt: now,
    };
  }
  const { scan, scannedTo } = await scanTail(client, file.path, file.size);
  // Too much appended to read it all: the names already known for this
  // conversation stand unless the tail has newer ones.
  const merged = same ? mergeTitleScans(previous, scan) : scan;
  return { conversationId, path: file.path, scannedTo, ...merged, checkedAt: now };
}

/** How a round of questions to one host went. */
export type HostRoundOutcome =
  /** At least one window was answered (or there was nothing to answer). */
  | "answered"
  /** The channel did not open in time, or every window's question failed. */
  | "failed"
  /** The host's daemon cannot name chats: do not ask this connection again. */
  | "unsupported"
  /** A sign-out happened meanwhile: everything learnt was dropped. */
  | "dropped";

/** When a host may be asked again after a round, and how many rounds in a row failed. */
export interface HostRest {
  failures: number;
  until: number;
}

/**
 * The rest a host is owed after a round: none after an answer; after a
 * failure, twice the usual gap, doubling with each failure in a row up to
 * `MAX_HOST_REST_MS`. The browser rests its hosts the same way.
 */
export function hostRestAfter(
  outcome: HostRoundOutcome,
  previous: HostRest | undefined,
  now: number,
): HostRest | undefined {
  if (outcome === "dropped") return previous;
  if (outcome !== "failed") return undefined;
  const failures = (previous?.failures ?? 0) + 1;
  return { failures, until: now + Math.min(MIN_GAP_MS * 2 ** failures, MAX_HOST_REST_MS) };
}
