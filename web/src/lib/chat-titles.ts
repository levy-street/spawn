import { resolveAgentIcon } from "@/lib/agent-identity";
import type { Session } from "@/lib/api";
import { CONVERSATION_CAPABILITY, canonicalConversationId } from "@/lib/conversation";
import { AGENT_TRANSCRIPTS_OP, type HostControlClient } from "@/lib/hostControl";

/**
 * A window's chat name: what Claude Code calls the conversation running in it
 * — the name given with `/rename`, else the title Claude Code wrote for it.
 *
 * Both live in Claude Code's own record of the conversation on the host
 * (`custom-title` and `ai-title` lines in its `.jsonl`), which Claude Code
 * re-appends as the conversation grows. The daemon locates the file
 * (`agent.transcripts`) and this device reads only its tail
 * (`fs.read.range`), then only the bytes added since. A chat name is
 * conversation content: it goes from the host to this device and never to the
 * server (docs/TRUST.md), so it is never written into a session's `name` or a
 * workspace layout. It is kept in this browser's storage so a reload shows it
 * at once; signing out clears it.
 *
 * The phone applies the same rules (mobile/src/data/chat-titles.ts).
 */

export const CHAT_TITLES_STORAGE_KEY = "spawn.chatTitles.v1";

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
const MAX_RECORDS = 200;
const REQUEST_TIMEOUT_MS = 8_000;

/** What this device last learnt about one window's conversation. */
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

/** One line, trimmed and bounded, or null when nothing is left. */
export function cleanChatTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Control bytes (an escape sequence in a title) read as spaces.
  const visible = Array.from(value, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : char;
  }).join("");
  const flat = visible.replace(/\s+/g, " ").trim();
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

/** Two scans of one file, `later` read from further along it. */
export function mergeTitleScans(earlier: TitleScan, later: TitleScan): TitleScan {
  return { custom: later.custom ?? earlier.custom, ai: later.ai ?? earlier.ai };
}

/** The offset just past the last newline in `bytes`, or -1 without one. */
export function endOfLastLine(bytes: Uint8Array): number {
  const at = bytes.lastIndexOf(0x0a);
  return at === -1 ? -1 : at + 1;
}

/** True when the window is running Claude Code right now. */
export function runsClaudeCode(session: Pick<Session, "foreground_command">): boolean {
  return (
    Boolean(session.foreground_command) &&
    resolveAgentIcon(null, session.foreground_command).icon === "claude-code"
  );
}

// ─── The store ──────────────────────────────────────────────────────────────

type Listener = () => void;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is ChatTitleRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.conversationId === "string" &&
    typeof r.path === "string" &&
    typeof r.scannedTo === "number" &&
    typeof r.checkedAt === "number" &&
    (r.custom === null || typeof r.custom === "string") &&
    (r.ai === null || typeof r.ai === "string")
  );
}

/** Chat names by session id, kept in this browser. */
export class ChatTitleStore {
  private records = new Map<string, ChatTitleRecord>();
  private loaded = false;
  private version = 0;
  private listeners = new Set<Listener>();

  constructor(private readonly backing: () => Storage | null = storage) {}

  private load(): void {
    if (this.loaded) return;
    const store = this.backing();
    if (!store) return;
    this.loaded = true;
    try {
      const parsed: unknown = JSON.parse(store.getItem(CHAT_TITLES_STORAGE_KEY) ?? "{}");
      if (parsed && typeof parsed === "object") {
        for (const [id, value] of Object.entries(parsed)) {
          if (isRecord(value)) this.records.set(id, value);
        }
      }
    } catch {
      // A corrupt entry is a cache miss, not an error.
    }
  }

  private save(): void {
    const store = this.backing();
    if (!store) return;
    // The most recently checked windows are the ones worth keeping.
    const kept = [...this.records.entries()]
      .sort((a, b) => b[1].checkedAt - a[1].checkedAt)
      .slice(0, MAX_RECORDS);
    this.records = new Map(kept);
    try {
      store.setItem(CHAT_TITLES_STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
    } catch {
      // Storage full or blocked: the names still show until the page closes.
    }
  }

  get(sessionId: string): ChatTitleRecord | null {
    this.load();
    return this.records.get(sessionId) ?? null;
  }

  set(sessionId: string, record: ChatTitleRecord | null): void {
    this.load();
    const before = this.records.get(sessionId) ?? null;
    if (record) this.records.set(sessionId, record);
    else this.records.delete(sessionId);
    this.save();
    const shown = (r: ChatTitleRecord | null) => (r ? (r.custom ?? r.ai) : null);
    if (shown(before) !== shown(record)) this.bump();
  }

  /** Forget every name: signing out. */
  clear(): void {
    this.records.clear();
    this.loaded = true;
    try {
      this.backing()?.removeItem(CHAT_TITLES_STORAGE_KEY);
    } catch {
      // Nothing to clear.
    }
    this.bump();
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private bump(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

export const chatTitles = new ChatTitleStore();

/** The chat name to show for a window, or null when there is none to show. */
export function chatTitleFor(
  session: Pick<Session, "id" | "foreground_command">,
  store: ChatTitleStore = chatTitles,
): string | null {
  if (!runsClaudeCode(session)) return null;
  const record = store.get(session.id);
  return record ? (record.custom ?? record.ai) : null;
}

// ─── Asking the host ────────────────────────────────────────────────────────

/** The part of a host-control client a refresh uses. */
export type TitleClient = Pick<
  HostControlClient,
  "hasCapability" | "inspectConversation" | "agentTranscripts" | "readRange"
>;

async function readBytes(
  client: TitleClient,
  path: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  const range = await client.readRange(path, offset, length, { timeoutMs: REQUEST_TIMEOUT_MS });
  const reader = range.stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

const decoder = new TextDecoder();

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
    scan = mergeTitleScans(scanChatTitles(decoder.decode(bytes)), scan);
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
  if (!client.hasCapability(AGENT_TRANSCRIPTS_OP) || !client.hasCapability(RANGE_OP)) {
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

  const report = await client.agentTranscripts(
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
    const scan = mergeTitleScans(
      previous,
      scanChatTitles(decoder.decode(bytes.subarray(0, whole))),
    );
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
