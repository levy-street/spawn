import type { ChatTitleRecord } from "@/data/chat-titles";
import {
  CHAT_TITLES_STORAGE_KEY,
  type ChatTitleStorage,
  ChatTitleStore,
  chatTitleFor,
  chatTitlesStorageKey,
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
  writes: () => number;
} {
  const data = { ...initial };
  let writes = 0;
  return {
    data,
    writes: () => writes,
    getItem: async (key) => data[key] ?? null,
    setItem: async (key, value) => {
      writes += 1;
      data[key] = value;
    },
    removeItem: async (key) => {
      delete data[key];
    },
    getAllKeys: async () => Object.keys(data),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const claude = { id: "s1", foreground_command: "claude" };
const KEY = chatTitlesStorageKey("acct-1");

function signedIn(storage: ChatTitleStorage = memoryStorage(), account = "acct-1") {
  const store = new ChatTitleStore(storage);
  store.setAccount(account);
  return store;
}

describe("ChatTitleStore", () => {
  test("shows the /rename name over the written title, only while Claude Code runs", () => {
    const store = signedIn();
    store.set("s1", record({ custom: "metco" }));
    expect(chatTitleFor(claude, store)).toBe("metco");
    store.set("s1", record());
    expect(chatTitleFor(claude, store)).toBe("Written title");
    expect(chatTitleFor({ ...claude, foreground_command: "zsh" }, store)).toBeNull();
  });

  test("tells listeners only when the name shown changes", () => {
    const store = signedIn();
    const listener = jest.fn();
    store.subscribe(listener);
    store.set("s1", record());
    store.set("s1", record({ scannedTo: 99, checkedAt: 2 }));
    expect(listener).toHaveBeenCalledTimes(1);
    store.set("s1", record({ custom: "Renamed" }));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  test("keeps names on the phone under the account and reads them back", async () => {
    const storage = memoryStorage();
    signedIn(storage).set("s1", record({ custom: "Kept" }));
    await settle();
    expect(storage.data[KEY]).toBeDefined();
    const next = signedIn(storage);
    await next.hydrate();
    expect(chatTitleFor(claude, next)).toBe("Kept");
  });

  test("holds and stores nothing before it knows the account", async () => {
    const storage = memoryStorage();
    const store = new ChatTitleStore(storage);
    expect(store.setMany([["s1", record()]])).toBe(false);
    expect(store.get("s1")).toBeNull();
    await settle();
    expect(storage.writes()).toBe(0);
  });

  test("stores a batch once", async () => {
    const storage = memoryStorage();
    const store = signedIn(storage);
    store.setMany([
      ["s1", record()],
      ["s2", record({ custom: "Two" })],
      ["s3", null],
    ]);
    await settle();
    expect(storage.writes()).toBe(1);
  });

  test("another account sees none of the previous one's names, and the old key goes", async () => {
    const storage = memoryStorage({
      [CHAT_TITLES_STORAGE_KEY]: JSON.stringify({ s9: record({ custom: "Legacy" }) }),
    });
    const store = signedIn(storage);
    store.set("s1", record({ custom: "Mine" }));
    await settle();
    expect(storage.data[CHAT_TITLES_STORAGE_KEY]).toBeUndefined();
    store.setAccount("acct-2");
    await store.hydrate();
    await settle();
    expect(store.get("s1")).toBeNull();
    expect(storage.data[KEY]).toBeUndefined();
  });

  test("a corrupt entry is a miss", async () => {
    const store = signedIn(memoryStorage({ [KEY]: '{"s1":{"custom":5},"s2":' }));
    await store.hydrate();
    expect(store.get("s1")).toBeNull();
  });

  test("signing out forgets every name, and nothing read before it comes back", async () => {
    const storage = memoryStorage({
      [KEY]: JSON.stringify({ s2: record({ custom: "Old account" }) }),
    });
    const store = signedIn(storage);
    const generation = store.generation;
    store.set("s1", record());
    const hydrating = store.hydrate();
    store.clear();
    await hydrating;
    await settle();
    expect(store.get("s1")).toBeNull();
    expect(store.get("s2")).toBeNull();
    expect(storage.data[KEY]).toBeUndefined();
    expect(store.generation).not.toBe(generation);
    // An answer asked for before the sign-out lands nowhere, even once the
    // same account is back.
    store.setAccount("acct-1");
    expect(store.setMany([["s1", record()]], generation)).toBe(false);
    expect(store.get("s1")).toBeNull();
  });
});
