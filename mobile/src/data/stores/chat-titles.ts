import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";

import { type ChatTitleRecord, runsClaudeCode, shownChatTitle } from "@/data/chat-titles";
import type { Session } from "@/data/types/domain";

/**
 * Chat names by session id (`data/chat-titles.ts`), kept on this phone under
 * the signed-in account so a launch shows them at once. Device-local only:
 * nothing here is ever sent to the server. Signing out, or the server
 * signing this phone out, clears it.
 *
 * The names are stored under this prefix and the account id. The bare key is
 * where earlier builds kept them; it is removed.
 */
export const CHAT_TITLES_STORAGE_KEY = "spawn.chatTitles.v1";

export function chatTitlesStorageKey(accountId: string): string {
  return `${CHAT_TITLES_STORAGE_KEY}:${accountId}`;
}

const MAX_RECORDS = 200;

export interface ChatTitleStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys?(): Promise<readonly string[]>;
}

type Listener = () => void;

function isRecord(value: unknown): value is ChatTitleRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r["conversationId"] === "string" &&
    typeof r["path"] === "string" &&
    typeof r["scannedTo"] === "number" &&
    typeof r["checkedAt"] === "number" &&
    (r["custom"] === null || typeof r["custom"] === "string") &&
    (r["ai"] === null || typeof r["ai"] === "string")
  );
}

function isChatTitleKey(key: string): boolean {
  return key === CHAT_TITLES_STORAGE_KEY || key.startsWith(`${CHAT_TITLES_STORAGE_KEY}:`);
}

/**
 * Until it knows the account it holds and stores nothing. A sign-out or a
 * change of account starts a new generation: an answer asked for before it
 * is dropped, so no round can write a previous account's names back.
 */
export class ChatTitleStore {
  private records = new Map<string, ChatTitleRecord>();
  private account: string | null = null;
  private hydrating: Promise<void> | null = null;
  private version = 0;
  /** Bumped by `clear` and `setAccount`, so nothing begun before lands after. */
  private era = 0;
  private listeners = new Set<Listener>();

  constructor(private readonly storage: ChatTitleStorage = AsyncStorage) {}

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
   * removed from this phone.
   */
  setAccount(accountId: string | null): void {
    if (accountId === this.account) return;
    this.era += 1;
    this.account = accountId;
    this.records = new Map();
    this.hydrating = null;
    if (accountId) void this.removeStoredExcept(chatTitlesStorageKey(accountId));
    this.bump();
  }

  private async removeStoredExcept(keep: string | null): Promise<void> {
    try {
      const keys = this.storage.getAllKeys
        ? (await this.storage.getAllKeys()).filter(isChatTitleKey)
        : [CHAT_TITLES_STORAGE_KEY];
      await Promise.all(
        keys.filter((key) => key !== keep).map((key) => this.storage.removeItem(key)),
      );
    } catch {
      // Storage unavailable: there is nothing it could have kept either.
    }
  }

  /** Reads what this phone kept for the account, once. What was learnt meanwhile wins. */
  hydrate(): Promise<void> {
    const account = this.account;
    if (!account) return Promise.resolve();
    this.hydrating ??= (async () => {
      const era = this.era;
      let encoded: string | null = null;
      try {
        encoded = await this.storage.getItem(chatTitlesStorageKey(account));
      } catch {
        return;
      }
      if (era !== this.era || !encoded) return;
      let changed = false;
      try {
        const parsed: unknown = JSON.parse(encoded);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [id, value] of Object.entries(parsed)) {
            if (!isRecord(value) || this.records.has(id)) continue;
            this.records.set(id, value);
            changed ||= shownChatTitle(value) !== null;
          }
        }
      } catch {
        // A corrupt entry is a cache miss, not an error.
      }
      if (changed) this.bump();
    })();
    return this.hydrating;
  }

  get(sessionId: string): ChatTitleRecord | null {
    void this.hydrate();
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
    let changed = false;
    for (const [sessionId, record] of entries) {
      const before = this.records.get(sessionId) ?? null;
      if (record) this.records.set(sessionId, record);
      else this.records.delete(sessionId);
      changed ||= shownChatTitle(before) !== shownChatTitle(record);
    }
    if (entries.length > 0) this.save(this.account);
    if (changed) this.bump();
    return true;
  }

  private save(account: string): void {
    // The most recently checked windows are the ones worth keeping.
    const kept = [...this.records.entries()]
      .sort((a, b) => b[1].checkedAt - a[1].checkedAt)
      .slice(0, MAX_RECORDS);
    this.records = new Map(kept);
    void this.storage
      .setItem(chatTitlesStorageKey(account), JSON.stringify(Object.fromEntries(kept)))
      .catch(() => undefined);
  }

  /** Forget every name: signing out, here or by the server. */
  clear(): void {
    this.era += 1;
    this.account = null;
    this.records = new Map();
    this.hydrating = null;
    void this.removeStoredExcept(null);
    this.bump();
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  private bump(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

export const chatTitles = new ChatTitleStore();

/** Forget every chat name on this phone: called by every sign-out path. */
export function clearChatTitles(): void {
  chatTitles.clear();
}

/** The chat name to show for a window, or null when there is none to show. */
export function chatTitleFor(
  session: Pick<Session, "id" | "foreground_command">,
  store: ChatTitleStore = chatTitles,
): string | null {
  if (!runsClaudeCode(session)) return null;
  return shownChatTitle(store.get(session.id));
}

/**
 * Re-render when a chat name arrives. Any component that draws a window or
 * tab title through `sessionTitle`, `terminalScreenTitle` or
 * `tabDisplayName` calls this, since those read this store directly.
 */
export function useChatTitlesVersion(): number {
  return useSyncExternalStore(chatTitles.subscribe, chatTitles.getVersion, chatTitles.getVersion);
}
