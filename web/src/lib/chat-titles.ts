import { resolveAgentIcon } from "@/lib/agent-identity";
import type { Session } from "@/lib/api";
import { SIGNED_IN_HINT_KEY } from "@/lib/auth-hint";
import { CONVERSATION_CAPABILITY, canonicalConversationId } from "@/lib/conversation";
import { AGENT_TRANSCRIPTS_OP, type HostControlClient } from "@/lib/hostControl";

/**
 * A window's chat name: what Claude Code calls the conversation running in it
 * — the name given with `/rename`, else the title Claude Code wrote for it.
 *
 * Both live in Claude Code's own record of the conversation on the host
 * (`custom-title` and `ai-title` lines in its `.jsonl`), which Claude Code
 * re-appends at the end of every turn. The daemon locates the file
 * (`agent.transcripts`) and this device reads only its tail
 * (`fs.read.range`), then only the bytes added since. A chat name is
 * conversation content: it goes from the host to this device and never to the
 * server (docs/TRUST.md), so it is never written into a session's `name` or a
 * workspace layout. It is kept in this browser's storage under the signed-in
 * account, so a reload shows it at once; signing out clears it, and so does
 * the server signing this browser out.
 *
 * The phone applies the same rules (mobile/src/data/chat-titles.ts).
 */

/** The names are stored per account, under this prefix and the account id.
 *  The bare key is where earlier builds kept them; it is removed. */
export const CHAT_TITLES_STORAGE_KEY = "spawn.chatTitles.v1";

export function chatTitlesStorageKey(accountId: string): string {
  return `${CHAT_TITLES_STORAGE_KEY}:${accountId}`;
}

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
const MAX_RECORDS = 200;
const REQUEST_TIMEOUT_MS = 8_000;

/** A window is looked at again no sooner than this after the last look… */
export const MIN_GAP_MS = 15_000;
/** …and no later than this while it runs Claude Code, which is how a
 *  `/rename` typed with nothing else changing is still noticed. */
export const MAX_GAP_MS = 60_000;
/** The longest a host that keeps failing is left alone. */
export const MAX_HOST_REST_MS = 5 * 60_000;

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
  // Control characters (C0 and C1: an escape sequence in a title) and format
  // characters (bidirectional overrides, zero-width marks) read as spaces.
  const visible = value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
  const flat = visible.replace(/\s+/g, " ").trim();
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

const shown = (r: TitleScan | null | undefined) => (r ? (r.custom ?? r.ai) : null);

/**
 * Chat names by session id, kept in this browser under the signed-in
 * account. Until it knows the account it holds and stores nothing. Signing
 * out, the server signing this browser out, or another tab doing either
 * (seen through the `storage` event) clears it and starts a new generation:
 * an answer asked for before that is dropped, so no tab can write a previous
 * account's names back.
 */
export class ChatTitleStore {
  private records = new Map<string, ChatTitleRecord>();
  private account: string | null = null;
  private loaded = false;
  private version = 0;
  private era = 0;
  private listeners = new Set<Listener>();

  constructor(private readonly backing: () => Storage | null = storage) {}

  /** The generation of the store: a sign-out or a change of account starts a new one. */
  get generation(): number {
    return this.era;
  }

  /** The account whose names this store holds, or null when it holds none. */
  get accountId(): string | null {
    return this.account;
  }

  /**
   * Hold this account's names. A different account starts empty, and every
   * other account's stored names (and the bare key earlier builds used) are
   * removed from this browser.
   */
  setAccount(accountId: string | null): void {
    if (accountId === this.account) return;
    this.era += 1;
    this.account = accountId;
    this.records = new Map();
    this.loaded = false;
    if (accountId) this.removeStoredExcept(chatTitlesStorageKey(accountId));
    this.bump();
  }

  private removeStoredExcept(keep: string | null): void {
    const store = this.backing();
    if (!store) return;
    try {
      const doomed: string[] = [];
      for (let index = 0; index < store.length; index += 1) {
        const key = store.key(index);
        if (
          key !== null &&
          key !== keep &&
          (key === CHAT_TITLES_STORAGE_KEY || key.startsWith(`${CHAT_TITLES_STORAGE_KEY}:`))
        ) {
          doomed.push(key);
        }
      }
      for (const key of doomed) store.removeItem(key);
    } catch {
      // Storage blocked: there is nothing it could have kept either.
    }
  }

  private load(): void {
    if (this.loaded || !this.account) return;
    const store = this.backing();
    if (!store) return;
    this.loaded = true;
    try {
      const parsed: unknown = JSON.parse(store.getItem(chatTitlesStorageKey(this.account)) ?? "{}");
      if (parsed && typeof parsed === "object") {
        for (const [id, value] of Object.entries(parsed)) {
          if (isRecord(value) && !this.records.has(id)) this.records.set(id, value);
        }
      }
    } catch {
      // A corrupt entry is a cache miss, not an error.
    }
  }

  private save(): void {
    if (!this.account) return;
    const store = this.backing();
    // The most recently checked windows are the ones worth keeping.
    const kept = [...this.records.entries()]
      .sort((a, b) => b[1].checkedAt - a[1].checkedAt)
      .slice(0, MAX_RECORDS);
    this.records = new Map(kept);
    if (!store) return;
    try {
      store.setItem(chatTitlesStorageKey(this.account), JSON.stringify(Object.fromEntries(kept)));
    } catch {
      // Storage full or blocked: the names still show until the page closes.
    }
  }

  get(sessionId: string): ChatTitleRecord | null {
    this.load();
    return this.records.get(sessionId) ?? null;
  }

  set(sessionId: string, record: ChatTitleRecord | null): void {
    this.setMany([[sessionId, record]]);
  }

  /**
   * Record a round's answers and store them once. With `generation`, answers
   * asked for in an earlier generation (before a sign-out) are dropped:
   * returns false then, and when no account is known.
   */
  setMany(
    entries: ReadonlyArray<readonly [string, ChatTitleRecord | null]>,
    generation: number = this.era,
  ): boolean {
    if (generation !== this.era || !this.account) return false;
    this.load();
    let changed = false;
    for (const [sessionId, record] of entries) {
      const before = this.records.get(sessionId) ?? null;
      if (record) this.records.set(sessionId, record);
      else this.records.delete(sessionId);
      changed ||= shown(before) !== shown(record);
    }
    if (entries.length > 0) this.save();
    if (changed) this.bump();
    return true;
  }

  /** Forget every name: signing out, here or by the server. */
  clear(): void {
    this.era += 1;
    this.records = new Map();
    this.loaded = false;
    this.account = null;
    this.removeStoredExcept(null);
    this.bump();
  }

  /**
   * Another tab of this browser changed storage. This account's names being
   * removed, or the signed-in hint going, means it signed out (or was signed
   * out): this tab forgets them too, and holds nothing until it learns the
   * account again.
   */
  noticeStorageChange(key: string | null, newValue: string | null): void {
    if (!this.account) return;
    const everything = key === null;
    const ours = key === chatTitlesStorageKey(this.account) && newValue === null;
    const signedOut = key === SIGNED_IN_HINT_KEY && newValue === null;
    if (everything || ours || signedOut) this.clear();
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
  return shown(store.get(session.id));
}

// ─── Asking the host ────────────────────────────────────────────────────────

/** The part of a host-control client a refresh uses. */
export type TitleClient = Pick<
  HostControlClient,
  "hasCapability" | "inspectConversation" | "agentTranscripts" | "readRange"
>;

/** Whether a host's daemon can name chats at all. */
export function canReadChatTitles(client: Pick<TitleClient, "hasCapability">): boolean {
  return client.hasCapability(AGENT_TRANSCRIPTS_OP) && client.hasCapability(RANGE_OP);
}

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
  return {
    scan: scanChatTitles(decoder.decode(bytes.subarray(0, whole))),
    scannedTo: start + whole,
  };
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
  if (!canReadChatTitles(client)) return undefined;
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
  const { scan, scannedTo } = await scanTail(client, file.path, file.size);
  // Too much appended to read it all: the names already known for this
  // conversation stand unless the tail has newer ones.
  const merged = same ? mergeTitleScans(previous, scan) : scan;
  return { conversationId, path: file.path, scannedTo, ...merged, checkedAt: now };
}

// ─── A round ────────────────────────────────────────────────────────────────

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

/**
 * Ask one host about its windows on one channel, then let it go. One
 * window's answer failing leaves its last name in place. Answers are stored
 * once, at the end of the round, and only if no sign-out happened meanwhile.
 * `open` rejects when the channel does not open.
 */
export async function askHostForChatTitles(
  open: () => Promise<{ client: TitleClient; close(): void }>,
  windows: ReadonlyArray<Pick<Session, "id" | "cwd" | "agent_session_id">>,
  store: ChatTitleStore = chatTitles,
): Promise<HostRoundOutcome> {
  const generation = store.generation;
  let channel: { client: TitleClient; close(): void };
  try {
    channel = await open();
  } catch {
    return "failed";
  }
  try {
    if (!canReadChatTitles(channel.client)) return "unsupported";
    const answers: Array<[string, ChatTitleRecord | null]> = [];
    let failures = 0;
    for (const session of windows) {
      if (store.generation !== generation) return "dropped";
      try {
        const next = await refreshChatTitle(channel.client, session, store.get(session.id));
        if (next !== undefined) answers.push([session.id, next]);
      } catch {
        failures += 1;
      }
    }
    if (!store.setMany(answers, generation)) return "dropped";
    return windows.length > 0 && failures === windows.length ? "failed" : "answered";
  } finally {
    channel.close();
  }
}

/** When a host may be asked again after a round, and how many rounds in a row failed. */
export interface HostRest {
  failures: number;
  until: number;
}

/**
 * The rest a host is owed after a round: none after an answer; after a
 * failure, twice the usual gap, doubling with each failure in a row up to
 * `MAX_HOST_REST_MS`.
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
