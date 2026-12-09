import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";

import { type ChatTitleRecord, runsClaudeCode, shownChatTitle } from "@/data/chat-titles";
import type { Session } from "@/data/types/domain";

/**
 * Chat names by session id (`data/chat-titles.ts`), kept on this phone so a
 * launch shows them at once. Device-local only: nothing here is ever sent to
 * the server. Signing out clears it.
 */
export const CHAT_TITLES_STORAGE_KEY = "spawn.chatTitles.v1";

const MAX_RECORDS = 200;

export interface ChatTitleStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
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

export class ChatTitleStore {
  private records = new Map<string, ChatTitleRecord>();
  private hydrating: Promise<void> | null = null;
  private version = 0;
  /** Bumped by `clear`, so nothing begun before a sign-out lands after it. */
  private era = 0;
  private listeners = new Set<Listener>();

  constructor(private readonly storage: ChatTitleStorage = AsyncStorage) {}

  /** Reads what this phone kept, once. What was learnt meanwhile wins. */
  hydrate(): Promise<void> {
    this.hydrating ??= (async () => {
      const era = this.era;
      let encoded: string | null = null;
      try {
        encoded = await this.storage.getItem(CHAT_TITLES_STORAGE_KEY);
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

  /** The generation of the store: a sign-out starts a new one. */
  get generation(): number {
    return this.era;
  }

  get(sessionId: string): ChatTitleRecord | null {
    void this.hydrate();
    return this.records.get(sessionId) ?? null;
  }

  set(sessionId: string, record: ChatTitleRecord | null): void {
    const before = this.records.get(sessionId) ?? null;
    if (record) this.records.set(sessionId, record);
    else this.records.delete(sessionId);
    this.save();
    if (shownChatTitle(before) !== shownChatTitle(record)) this.bump();
  }

  private save(): void {
    // The most recently checked windows are the ones worth keeping.
    const kept = [...this.records.entries()]
      .sort((a, b) => b[1].checkedAt - a[1].checkedAt)
      .slice(0, MAX_RECORDS);
    this.records = new Map(kept);
    void this.storage
      .setItem(CHAT_TITLES_STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)))
      .catch(() => undefined);
  }

  /** Forget every name: signing out. */
  clear(): void {
    this.era += 1;
    this.records.clear();
    // Nothing left on disk to read back either.
    this.hydrating = Promise.resolve();
    void this.storage.removeItem(CHAT_TITLES_STORAGE_KEY).catch(() => undefined);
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
