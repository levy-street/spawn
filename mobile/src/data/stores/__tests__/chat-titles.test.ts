import type { ChatTitleRecord } from "@/data/chat-titles";
import {
  CHAT_TITLES_STORAGE_KEY,
  type ChatTitleStorage,
  ChatTitleStore,
  chatTitleFor,
} from "@/data/stores/chat-titles";

function record(overrides: Partial<ChatTitleRecord> = {}): ChatTitleRecord {
  return {
    conversationId: "4e0b4642-0972-40ac-9a18-61d542276b76",
    path: "/home/ada/.claude/projects/x/4e0b4642-0972-40ac-9a18-61d542276b76.jsonl",
    scannedTo: 10,
    custom: null,
    ai: "Written title",
    checkedAt: 1,
    ...overrides,
  };
}

function memoryStorage(initial: Record<string, string> = {}): ChatTitleStorage & {
  data: Record<string, string>;
} {
  const data = { ...initial };
  return {
    data,
    getItem: async (key) => data[key] ?? null,
    setItem: async (key, value) => {
      data[key] = value;
    },
    removeItem: async (key) => {
      delete data[key];
    },
  };
}

const claude = { id: "s1", foreground_command: "claude" };

describe("ChatTitleStore", () => {
  test("shows the /rename name over the written title, only while Claude Code runs", () => {
    const store = new ChatTitleStore(memoryStorage());
    store.set("s1", record({ custom: "metco" }));
    expect(chatTitleFor(claude, store)).toBe("metco");
    store.set("s1", record());
    expect(chatTitleFor(claude, store)).toBe("Written title");
    expect(chatTitleFor({ ...claude, foreground_command: "zsh" }, store)).toBeNull();
  });

  test("tells listeners only when the name shown changes", () => {
    const store = new ChatTitleStore(memoryStorage());
    const listener = jest.fn();
    store.subscribe(listener);
    store.set("s1", record());
    store.set("s1", record({ scannedTo: 99, checkedAt: 2 }));
    expect(listener).toHaveBeenCalledTimes(1);
    store.set("s1", record({ custom: "Renamed" }));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  test("keeps names on the phone and reads them back", async () => {
    const storage = memoryStorage();
    new ChatTitleStore(storage).set("s1", record({ custom: "Kept" }));
    await Promise.resolve();
    const next = new ChatTitleStore(storage);
    await next.hydrate();
    expect(chatTitleFor(claude, next)).toBe("Kept");
  });

  test("a corrupt entry is a miss", async () => {
    const store = new ChatTitleStore(
      memoryStorage({ [CHAT_TITLES_STORAGE_KEY]: '{"s1":{"custom":5},"s2":' }),
    );
    await store.hydrate();
    expect(store.get("s1")).toBeNull();
  });

  test("signing out forgets every name, and nothing read before it comes back", async () => {
    const storage = memoryStorage({
      [CHAT_TITLES_STORAGE_KEY]: JSON.stringify({ s2: record({ custom: "Old account" }) }),
    });
    const store = new ChatTitleStore(storage);
    const generation = store.generation;
    store.set("s1", record());
    const hydrating = store.hydrate();
    store.clear();
    await hydrating;
    await Promise.resolve();
    expect(store.get("s1")).toBeNull();
    expect(store.get("s2")).toBeNull();
    expect(storage.data[CHAT_TITLES_STORAGE_KEY]).toBeUndefined();
    expect(store.generation).not.toBe(generation);
  });
});
