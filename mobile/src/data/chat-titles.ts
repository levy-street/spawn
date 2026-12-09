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
 * re-appends as the conversation grows. The daemon locates the file
 * (`agent.transcripts`) and this phone reads only its tail (`fs.read.range`),
 * then only the bytes added since. A chat name is conversation content: it
 * goes from the host to this phone and never to the server (docs/TRUST.md),
 * so it is never written into a session's `name`, a tab's name or a workspace
 * layout. It is kept on this phone (`data/stores/chat-titles.ts`) so a launch
 * shows it at once; signing out clears it.
 *
 * The browser applies the same rules (web/src/lib/chat-titles.ts).
 */

const CLAUDE_KIND = "claude-code";
const RANGE_OP = "fs.read.range";
/** One backward step through a conversation file. */
const TAIL_CHUNK_BYTES = 512 * 1024;
/** Each step re-reads this much of the one after it, so a title line cut by
 *  a step's edge is still read whole. Title lines are a few hundred bytes. */
const CHUNK_OVERLAP_BYTES = 4 * 1024;
/** How far back a first look goes for a `/rename`. Claude Code repeats its
 *  title lines every few hundred kilobytes, so this is generous. */
const MAX_BACKWARD_BYTES = 4 * 1024 * 1024;
/** More new bytes than this since the last look, and the tail is read afresh. */
const MAX_APPEND_BYTES = 4 * 1024 * 1024;
const MAX_TITLE_CHARS = 120;
const REQUEST_TIMEOUT_MS = 8_000;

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
  // A title carrying terminal control bytes must not reach the screen as-is.
  let spaced = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    spaced += code < 0x20 || code === 0x7f ? " " : char;
  }
  const flat = spaced.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > MAX_TITLE_CHARS ? `${flat.slice(0, MAX_TITLE_CHARS - 1)}…` : flat;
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

/** Read back from the end of the file until a `/rename` turns up. */
async function scanFromEnd(
  client: TitleClient,
  path: string,
  size: number,
): Promise<{ scan: TitleScan; scannedTo: number }> {
  let scan: TitleScan = { custom: null, ai: null };
  let scannedTo = 0;
  let end = size;
  while (end > 0 && size - end < MAX_BACKWARD_BYTES) {
    const start = Math.max(0, end - TAIL_CHUNK_BYTES);
    const readEnd = Math.min(size, end + CHUNK_OVERLAP_BYTES);
    const bytes = await readBytes(client, path, start, readEnd - start);
    if (end === size) {
      const whole = endOfLastLine(bytes);
      scannedTo = whole === -1 ? start : start + whole;
    }
    scan = mergeTitleScans(scanChatTitleBytes(bytes), scan);
    if (scan.custom) break;
    end = start;
  }
  return { scan, scannedTo };
}

/**
 * Look up one window's chat name on its host. Resolves to the new record,
 * null when the window has no conversation to name, or undefined when the
 * host could not say — the caller then keeps what it had.
 */
export async function refreshChatTitle(
  client: TitleClient,
  session: Pick<Session, "id" | "cwd" | "agent_session_id">,
  previous: ChatTitleRecord | null,
  now: number = Date.now(),
): Promise<ChatTitleRecord | null | undefined> {
  const locate = client.agentTranscripts?.bind(client);
  if (!locate || !client.hasCapability(AGENT_TRANSCRIPTS_OP) || !client.hasCapability(RANGE_OP)) {
    return undefined;
  }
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
  const { scan, scannedTo } = await scanFromEnd(client, file.path, file.size);
  return { conversationId, path: file.path, scannedTo, ...scan, checkedAt: now };
}
