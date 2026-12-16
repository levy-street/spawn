import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { Session } from "@/lib/api";
import { SIGNED_IN_HINT_KEY } from "@/lib/auth-hint";
import {
  askHostForChatTitles,
  CHAT_TITLES_STORAGE_KEY,
  type ChatTitleRecord,
  ChatTitleStore,
  chatTitleFor,
  chatTitles,
  chatTitlesStorageKey,
  cleanChatTitle,
  endOfLastLine,
  hostRestAfter,
  MAX_HOST_REST_MS,
  MIN_GAP_MS,
  mergeTitleScans,
  refreshChatTitle,
  scanChatTitles,
  TAIL_CHUNK_BYTES,
  type TitleClient,
} from "@/lib/chat-titles";
import {
  duplicateTabName,
  paneTitle,
  sessionTitle,
  tabDisplayName,
  tabRenameDraft,
  tabRenameRequest,
  windowRenameDraft,
  windowRenameRequest,
} from "@/lib/sessions";

const ID = "4305cb2a-9bba-4a9e-bb23-5d8f6195753e";
const custom = (title: string) =>
  JSON.stringify({ type: "custom-title", customTitle: title, sessionId: ID });
const ai = (title: string) => JSON.stringify({ type: "ai-title", aiTitle: title, sessionId: ID });
const filler = (n: number) =>
  JSON.stringify({ type: "assistant", message: { content: "x".repeat(n) } });

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, v),
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    host_id: "h1",
    host_name: "box",
    name: null,
    cwd: "/home/me/spawn",
    status: "running",
    foreground_command: "claude",
    agent_session_id: ID,
    ...overrides,
  } as Session;
}

describe("scanChatTitles", () => {
  test("a /rename name and the written title are both read, later lines winning", () => {
    const text = [ai("First"), custom("mine"), filler(10), ai("Second"), custom("renamed")].join(
      "\n",
    );
    expect(scanChatTitles(text)).toEqual({ custom: "renamed", ai: "Second" });
  });

  test("cut and foreign lines are skipped", () => {
    const text = [`le":"cut"}`, '{"type":"ai-title","aiTitle":', "not json", ai("Whole")].join(
      "\n",
    );
    expect(scanChatTitles(text)).toEqual({ custom: null, ai: "Whole" });
  });

  test("a stretch without titles has none", () => {
    expect(scanChatTitles(filler(50))).toEqual({ custom: null, ai: null });
  });

  test("merging prefers what was read further along", () => {
    expect(
      mergeTitleScans({ custom: "old", ai: "old ai" }, { custom: null, ai: "new ai" }),
    ).toEqual({ custom: "old", ai: "new ai" });
  });
});

describe("cleanChatTitle", () => {
  test("flattens whitespace and control bytes", () => {
    expect(cleanChatTitle("  a\n\tb\u001b[31m c  ")).toBe("a b [31m c");
  });
  test("bidirectional overrides, zero-width and C1 characters read as spaces", () => {
    expect(cleanChatTitle("a\u202eb\u200bc\u0085d\u2066e\ufefff")).toBe("a b c d e f");
  });
  test("a long title is cut by code point, never through a surrogate pair", () => {
    const title = cleanChatTitle(`${"y".repeat(118)}\u{1F600}\u{1F600}\u{1F600}`) ?? "";
    expect(Array.from(title)).toHaveLength(120);
    expect(title).toBe(`${"y".repeat(118)}\u{1F600}…`);
  });
  test("empty and non-strings are no title", () => {
    expect(cleanChatTitle("   ")).toBeNull();
    expect(cleanChatTitle(42)).toBeNull();
  });
  test("long titles are cut", () => {
    const title = cleanChatTitle("y".repeat(500)) ?? "";
    expect(title.length).toBe(120);
    expect(title.endsWith("…")).toBe(true);
  });
});

test("endOfLastLine", () => {
  const enc = new TextEncoder();
  expect(endOfLastLine(enc.encode("ab\ncd"))).toBe(3);
  expect(endOfLastLine(enc.encode("abcd"))).toBe(-1);
  expect(endOfLastLine(enc.encode("ab\n"))).toBe(3);
});

/** A host holding one conversation file, counting what is read. */
function fakeHost(initial: string, options: { inspectId?: string | null; caps?: string[] } = {}) {
  const enc = new TextEncoder();
  const host = {
    file: enc.encode(initial),
    reads: [] as Array<[number, number]>,
    append(text: string) {
      const next = new Uint8Array(host.file.byteLength + enc.encode(text).byteLength);
      next.set(host.file);
      next.set(enc.encode(text), host.file.byteLength);
      host.file = next;
    },
    replace(text: string) {
      host.file = enc.encode(text);
    },
  };
  const caps = new Set(options.caps ?? ["agent.transcripts", "fs.read.range", "conv.v1"]);
  const client = {
    hasCapability: (op: string) => caps.has(op),
    inspectConversation: async () => ({
      agent: "claude-code",
      conversation_id: options.inspectId === undefined ? ID : options.inspectId,
      state: "running",
      cli_version: null,
      live_elsewhere: false,
      fresh: false,
      shared_server: false,
      source: "registry",
    }),
    agentTranscripts: async () => ({
      agent_kind: "claude-code",
      supported: true,
      searched: [],
      truncated: false,
      transcripts: [
        {
          path: `/home/me/.claude/projects/x/${ID}.jsonl`,
          name: `${ID}.jsonl`,
          size: host.file.byteLength,
          role: "conversation" as const,
          conversation_id: ID,
        },
      ],
    }),
    readRange: async (_path: string, offset: number, length: number) => {
      host.reads.push([offset, length]);
      const slice = host.file.slice(offset, offset + length);
      return {
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        }),
      };
    },
  } as unknown as TitleClient;
  return { host, client };
}

describe("refreshChatTitle", () => {
  test("a first look reads the tail and keeps the written title", async () => {
    const { client } = fakeHost(`${filler(100)}\n${ai("Xero invoices")}\n`);
    const record = await refreshChatTitle(client, makeSession(), null, 1);
    expect(record?.ai).toBe("Xero invoices");
    expect(record?.custom).toBeNull();
    expect(record?.conversationId).toBe(ID);
  });

  test("later looks read only what was added", async () => {
    const { host, client } = fakeHost(`${ai("Xero invoices")}\n`);
    const first = (await refreshChatTitle(client, makeSession(), null, 1)) as ChatTitleRecord;
    const before = host.file.byteLength;
    host.append(`${filler(20)}\n${custom("metco")}\n`);
    host.reads = [];
    const second = (await refreshChatTitle(client, makeSession(), first, 2)) as ChatTitleRecord;
    expect(host.reads).toEqual([[before, host.file.byteLength - before]]);
    expect(second.custom).toBe("metco");
    expect(second.ai).toBe("Xero invoices");
    expect(second.scannedTo).toBe(host.file.byteLength);
  });

  test("a line still being written is read again next time", async () => {
    const { host, client } = fakeHost(`${ai("One")}\n`);
    const first = (await refreshChatTitle(client, makeSession(), null, 1)) as ChatTitleRecord;
    const half = custom("Two");
    host.append(half.slice(0, 10));
    const second = (await refreshChatTitle(client, makeSession(), first, 2)) as ChatTitleRecord;
    expect(second.scannedTo).toBe(first.scannedTo);
    host.append(`${half.slice(10)}\n`);
    const third = (await refreshChatTitle(client, makeSession(), second, 3)) as ChatTitleRecord;
    expect(third.custom).toBe("Two");
  });

  test("an unchanged file is not read", async () => {
    const { host, client } = fakeHost(`${ai("One")}\n`);
    const first = (await refreshChatTitle(client, makeSession(), null, 1)) as ChatTitleRecord;
    host.reads = [];
    const again = await refreshChatTitle(client, makeSession(), first, 2);
    expect(host.reads).toEqual([]);
    expect(again?.checkedAt).toBe(2);
  });

  test("a file that shrank is read afresh", async () => {
    const { host, client } = fakeHost(`${filler(200)}\n${custom("old")}\n`);
    const first = (await refreshChatTitle(client, makeSession(), null, 1)) as ChatTitleRecord;
    host.replace(`${ai("Fresh")}\n`);
    const second = await refreshChatTitle(client, makeSession(), first, 2);
    expect(second?.custom).toBeNull();
    expect(second?.ai).toBe("Fresh");
  });

  test("a first look reads one chunk from the end and nothing before it", async () => {
    const big = Array.from({ length: 9 }, () => filler(150 * 1024)).join("\n");
    const { host, client } = fakeHost(`${custom("early")}\n${big}\n${ai("Late")}\n`);
    const record = await refreshChatTitle(client, makeSession(), null, 1);
    expect(host.reads).toEqual([[host.file.byteLength - TAIL_CHUNK_BYTES, TAIL_CHUNK_BYTES]]);
    expect(record?.custom).toBeNull();
    expect(record?.ai).toBe("Late");
  });

  test("a first look that finds no title still reads what is appended after it", async () => {
    const big = Array.from({ length: 5 }, () => filler(150 * 1024)).join("\n");
    const { host, client } = fakeHost(`${ai("Before")}\n${big}\n`);
    const first = (await refreshChatTitle(client, makeSession(), null, 1)) as ChatTitleRecord;
    expect(first).toMatchObject({ custom: null, ai: null, scannedTo: host.file.byteLength });
    const before = host.file.byteLength;
    // The turn ends: Claude Code re-appends its title lines.
    host.append(`${ai("Fix login")}\n${custom("login")}\n`);
    host.reads = [];
    const second = (await refreshChatTitle(client, makeSession(), first, 2)) as ChatTitleRecord;
    expect(host.reads).toEqual([[before, host.file.byteLength - before]]);
    expect(second).toMatchObject({ custom: "login", ai: "Fix login" });
  });

  test("no conversation id means no guess", async () => {
    const { client } = fakeHost(`${ai("One")}\n`, { inspectId: null });
    expect(
      await refreshChatTitle(client, makeSession({ agent_session_id: null }), null),
    ).toBeNull();
  });

  test("a host without range reads cannot say", async () => {
    const { client } = fakeHost(`${ai("One")}\n`, { caps: ["agent.transcripts"] });
    expect(await refreshChatTitle(client, makeSession(), null)).toBeUndefined();
  });
});

const record = (overrides: Partial<ChatTitleRecord> = {}): ChatTitleRecord => ({
  conversationId: ID,
  path: "/p",
  scannedTo: 10,
  custom: null,
  ai: "Kept",
  checkedAt: 1,
  ...overrides,
});

describe("ChatTitleStore", () => {
  test("persists under the account, reloads and clears", () => {
    const backing = memoryStorage();
    const store = new ChatTitleStore(() => backing);
    store.setAccount("a1");
    let bumps = 0;
    store.subscribe(() => {
      bumps += 1;
    });
    store.set("s1", record());
    store.set("s1", record({ checkedAt: 2 }));
    expect(bumps).toBe(1);
    expect(backing.getItem(chatTitlesStorageKey("a1"))).not.toBeNull();
    const reloaded = new ChatTitleStore(() => backing);
    reloaded.setAccount("a1");
    expect(reloaded.get("s1")?.ai).toBe("Kept");
    store.clear();
    expect(backing.getItem(chatTitlesStorageKey("a1"))).toBeNull();
    expect(store.get("s1")).toBeNull();
    expect(store.accountId).toBeNull();
  });

  test("holds and stores nothing before it knows the account", () => {
    const backing = memoryStorage();
    const store = new ChatTitleStore(() => backing);
    expect(store.setMany([["s1", record()]])).toBe(false);
    expect(store.get("s1")).toBeNull();
    expect(backing.length).toBe(0);
  });

  test("another account sees none of the previous one's names, and the old key goes", () => {
    const backing = memoryStorage();
    backing.setItem(CHAT_TITLES_STORAGE_KEY, JSON.stringify({ s9: record({ ai: "Legacy" }) }));
    const store = new ChatTitleStore(() => backing);
    store.setAccount("a1");
    expect(backing.getItem(CHAT_TITLES_STORAGE_KEY)).toBeNull();
    store.set("s1", record({ ai: "Mine" }));
    store.setAccount("a2");
    expect(store.get("s1")).toBeNull();
    expect(backing.getItem(chatTitlesStorageKey("a1"))).toBeNull();
  });

  test("an answer asked for before a sign-out is dropped", () => {
    const backing = memoryStorage();
    const store = new ChatTitleStore(() => backing);
    store.setAccount("a1");
    const generation = store.generation;
    store.clear();
    store.setAccount("a1");
    expect(store.setMany([["s1", record()]], generation)).toBe(false);
    expect(store.get("s1")).toBeNull();
    expect(backing.getItem(chatTitlesStorageKey("a1"))).toBeNull();
  });

  test("another tab signing out clears this one, which then writes nothing back", () => {
    const backing = memoryStorage();
    const here = new ChatTitleStore(() => backing);
    const there = new ChatTitleStore(() => backing);
    here.setAccount("a1");
    there.setAccount("a1");
    here.set("s1", record());
    const generation = here.generation;
    // The other tab signs out: it removes the stored names, and the browser
    // tells this tab so.
    there.clear();
    here.noticeStorageChange(chatTitlesStorageKey("a1"), null);
    expect(here.get("s1")).toBeNull();
    expect(here.setMany([["s1", record()]], generation)).toBe(false);
    expect(here.setMany([["s1", record()]])).toBe(false);
    expect(backing.getItem(chatTitlesStorageKey("a1"))).toBeNull();
  });

  test("the signed-in hint going clears it too; other keys do not", () => {
    const store = new ChatTitleStore(() => memoryStorage());
    store.setAccount("a1");
    store.set("s1", record());
    store.noticeStorageChange("spawn.other", null);
    store.noticeStorageChange(chatTitlesStorageKey("a1"), "{}");
    expect(store.get("s1")?.ai).toBe("Kept");
    store.noticeStorageChange(SIGNED_IN_HINT_KEY, null);
    expect(store.get("s1")).toBeNull();
  });

  test("a chat name shows only while Claude Code runs", () => {
    const store = new ChatTitleStore(() => memoryStorage());
    store.setAccount("a1");
    store.set("s1", record({ scannedTo: 1, custom: "mine", ai: "theirs" }));
    expect(chatTitleFor(makeSession(), store)).toBe("mine");
    expect(chatTitleFor(makeSession({ foreground_command: "zsh" }), store)).toBeNull();
  });
});

describe("askHostForChatTitles", () => {
  function countingStorage() {
    const backing = memoryStorage();
    let writes = 0;
    return {
      backing: {
        ...backing,
        get length() {
          return backing.length;
        },
        setItem: (k: string, v: string) => {
          writes += 1;
          backing.setItem(k, v);
        },
      } as Storage,
      writes: () => writes,
    };
  }

  test("stores a round's answers once", async () => {
    const { backing, writes } = countingStorage();
    const store = new ChatTitleStore(() => backing);
    store.setAccount("a1");
    const { client } = fakeHost(`${ai("Fix login")}\n`);
    let closed = 0;
    const outcome = await askHostForChatTitles(
      async () => ({
        client,
        close: () => {
          closed += 1;
        },
      }),
      [makeSession({ id: "s1" }), makeSession({ id: "s2" }), makeSession({ id: "s3" })],
      store,
    );
    expect(outcome).toBe("answered");
    expect(writes()).toBe(1);
    expect(closed).toBe(1);
    expect(store.get("s3")?.ai).toBe("Fix login");
  });

  test("a sign-out during the round keeps everything it learnt out", async () => {
    const backing = memoryStorage();
    const store = new ChatTitleStore(() => backing);
    store.setAccount("a1");
    const { client } = fakeHost(`${ai("Fix login")}\n`);
    const signingOut = {
      ...client,
      agentTranscripts: async (...args: Parameters<TitleClient["agentTranscripts"]>) => {
        const report = await client.agentTranscripts(...args);
        store.clear();
        store.setAccount("a1");
        return report;
      },
    } as TitleClient;
    const outcome = await askHostForChatTitles(
      async () => ({ client: signingOut, close: () => undefined }),
      [makeSession()],
      store,
    );
    expect(outcome).toBe("dropped");
    expect(store.get("s1")).toBeNull();
    expect(backing.getItem(chatTitlesStorageKey("a1"))).toBeNull();
  });

  test("a channel that does not open, or every window failing, is a failure", async () => {
    const store = new ChatTitleStore(() => memoryStorage());
    store.setAccount("a1");
    expect(
      await askHostForChatTitles(
        async () => {
          throw new Error("timeout");
        },
        [makeSession()],
        store,
      ),
    ).toBe("failed");
    const { client } = fakeHost(`${ai("One")}\n`);
    const broken = {
      ...client,
      agentTranscripts: async () => {
        throw new Error("gone");
      },
    } as unknown as TitleClient;
    expect(
      await askHostForChatTitles(
        async () => ({ client: broken, close: () => undefined }),
        [makeSession({ id: "s1" }), makeSession({ id: "s2" })],
        store,
      ),
    ).toBe("failed");
  });

  test("a daemon without the operations is unsupported and asked nothing", async () => {
    const store = new ChatTitleStore(() => memoryStorage());
    store.setAccount("a1");
    const { host, client } = fakeHost(`${ai("One")}\n`, { caps: ["agent.transcripts"] });
    expect(
      await askHostForChatTitles(
        async () => ({ client, close: () => undefined }),
        [makeSession()],
        store,
      ),
    ).toBe("unsupported");
    expect(host.reads).toEqual([]);
  });
});

test("a failing host rests twice as long each time, up to five minutes, until it answers", () => {
  let rest = hostRestAfter("failed", undefined, 0);
  expect(rest).toEqual({ failures: 1, until: 2 * MIN_GAP_MS });
  rest = hostRestAfter("failed", rest, 0);
  expect(rest?.until).toBe(4 * MIN_GAP_MS);
  for (let n = 0; n < 10; n += 1) rest = hostRestAfter("failed", rest, 0);
  expect(rest?.until).toBe(MAX_HOST_REST_MS);
  expect(hostRestAfter("dropped", rest, 0)).toBe(rest);
  expect(hostRestAfter("answered", rest, 0)).toBeUndefined();
});

describe("rename fields", () => {
  beforeEach(() => chatTitles.setAccount("a1"));
  afterEach(() => chatTitles.clear());

  test("a window's field starts with its own name, never a worked-out title", () => {
    expect(windowRenameDraft(makeSession({ name: "Build" }))).toBe("Build");
    expect(windowRenameDraft(makeSession())).toBe("");
    // A server-made "<host> - <folder>" name is no name of its own.
    expect(windowRenameDraft(makeSession({ name: "box - spawn" }))).toBe("");
  });

  test("a window's field sends nothing unchanged, null cleared, the name typed", () => {
    const named = makeSession({ name: "Build" });
    expect(windowRenameRequest(named, " Build ")).toBeUndefined();
    expect(windowRenameRequest(named, "")).toBeNull();
    expect(windowRenameRequest(named, "Deploy")).toBe("Deploy");
    expect(windowRenameRequest(makeSession(), "")).toBeUndefined();
    expect(windowRenameRequest(makeSession({ name: "box - spawn" }), "")).toBeUndefined();
  });

  test("a window's field left alone sends nothing while its title changes", () => {
    const session = makeSession();
    const draft = windowRenameDraft(session);
    expect(sessionTitle(session)).toBe("spawn · Claude Code");
    // While the field is open, Claude Code names the chat.
    chatTitles.set("s1", record({ custom: "Fix login", ai: null }));
    expect(sessionTitle(session)).toBe("Fix login");
    expect(windowRenameRequest(session, draft)).toBeUndefined();
  });

  test("a tab's field starts with its stored name, empty for Tab N", () => {
    expect(tabRenameDraft({ name: "Builds" })).toBe("Builds");
    expect(tabRenameDraft({ name: "Tab 3" })).toBe("");
    expect(tabRenameRequest({ name: "Builds" }, "Builds")).toBeUndefined();
    expect(tabRenameRequest({ name: "Builds" }, "  ")).toBeUndefined();
    expect(tabRenameRequest({ name: "Tab 3" }, "x".repeat(80))).toBe("x".repeat(64));
  });

  test("a tab's field left alone stores nothing while its label changes", () => {
    const tab = {
      name: "Tab 2",
      layout: { version: 3, tiles: [{ session_id: "s1", x: 0, y: 0, w: 1, h: 1 }] } as never,
    };
    const sessions = new Map([["s1", makeSession()]]);
    const draft = tabRenameDraft(tab);
    expect(tabDisplayName(tab, sessions)).toBe("spawn · Claude Code");
    chatTitles.set("s1", record({ custom: "Fix login", ai: null }));
    expect(tabDisplayName(tab, sessions)).toBe("Fix login");
    expect(tabRenameRequest(tab, draft)).toBeUndefined();
  });

  test("a duplicate of an unnamed tab is the next Tab N; a named one's is its copy", () => {
    const layout = {
      version: 3,
      active_tab: "t1",
      tabs: [
        { id: "t1", name: "Tab 1", layout: { version: 3, tiles: [] } },
        { id: "t2", name: "Builds", layout: { version: 3, tiles: [] } },
      ],
    } as never;
    expect(duplicateTabName(layout, { name: "Tab 1" })).toBe("Tab 3");
    expect(duplicateTabName(layout, { name: "Builds" })).toBe("Builds copy");
  });
});

describe("titles with a chat name", () => {
  beforeEach(() => chatTitles.setAccount("a1"));
  afterEach(() => chatTitles.clear());

  function remember(sessionId: string, title: string) {
    chatTitles.set(sessionId, {
      conversationId: ID,
      path: "/p",
      scannedTo: 1,
      custom: title,
      ai: null,
      checkedAt: Date.now(),
    });
  }

  test("own name, then chat name, then folder and agent", () => {
    expect(sessionTitle(makeSession())).toBe("spawn · Claude Code");
    expect(paneTitle(makeSession())).toBe("Claude Code");
    remember("s1", "Fix login");
    expect(sessionTitle(makeSession())).toBe("Fix login");
    expect(paneTitle(makeSession())).toBe("Fix login");
    expect(sessionTitle(makeSession({ name: "build box" }))).toBe("build box");
    expect(paneTitle(makeSession({ name: "build box" }))).toBe("build box");
  });

  test("an unnamed tab is named for its first window and counts the rest", () => {
    remember("s1", "Fix login");
    const sessions = new Map(
      ["s1", "s2", "s3"].map((id) => [id, makeSession({ id, foreground_command: "zsh" })]),
    );
    sessions.set("s1", makeSession({ id: "s1" }));
    // A file browser's tile id is not a window, even if a session shares it.
    sessions.set("f1", makeSession({ id: "f1" }));
    const tile = (session_id: string, x: number, y: number, widget?: unknown) => ({
      session_id,
      x,
      y,
      w: 1,
      h: 1,
      ...(widget ? { widget } : {}),
    });
    const layout = (tiles: unknown[]) => ({ version: 3, tiles }) as never;

    expect(tabDisplayName({ name: "Tab 2", layout: layout([]) }, sessions)).toBe("Tab 2");
    expect(tabDisplayName({ name: "Tab 2", layout: layout([tile("s1", 0, 0)]) }, sessions)).toBe(
      "Fix login",
    );
    expect(
      tabDisplayName(
        {
          name: "Tab 2",
          layout: layout([
            tile("s2", 1, 0),
            tile("s1", 0, 0),
            tile("s3", 0, 1),
            tile("f1", 0, 0, { kind: "files", host_id: "h1", path: "/" }),
            tile("gone", 2, 2),
          ]),
        },
        sessions,
      ),
    ).toBe("Fix login + 2");
    expect(tabDisplayName({ name: "Builds", layout: layout([tile("s1", 0, 0)]) }, sessions)).toBe(
      "Builds",
    );
  });
});
