import { afterEach, describe, expect, test } from "bun:test";

import type { Session } from "@/lib/api";
import {
  CHAT_TITLES_STORAGE_KEY,
  type ChatTitleRecord,
  ChatTitleStore,
  chatTitleFor,
  chatTitles,
  cleanChatTitle,
  endOfLastLine,
  mergeTitleScans,
  refreshChatTitle,
  scanChatTitles,
  type TitleClient,
} from "@/lib/chat-titles";
import { paneTitle, sessionTitle, tabDisplayName } from "@/lib/sessions";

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

  test("a /rename far back in a long file is found by stepping back", async () => {
    const big = Array.from({ length: 9 }, () => filler(150 * 1024)).join("\n");
    const { client } = fakeHost(`${custom("early")}\n${big}\n${ai("Late")}\n`);
    const record = await refreshChatTitle(client, makeSession(), null, 1);
    expect(record?.custom).toBe("early");
    expect(record?.ai).toBe("Late");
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

describe("ChatTitleStore", () => {
  test("persists, reloads and clears", () => {
    const backing = memoryStorage();
    const store = new ChatTitleStore(() => backing);
    const record: ChatTitleRecord = {
      conversationId: ID,
      path: "/p",
      scannedTo: 10,
      custom: null,
      ai: "Kept",
      checkedAt: 1,
    };
    let bumps = 0;
    store.subscribe(() => {
      bumps += 1;
    });
    store.set("s1", record);
    store.set("s1", { ...record, checkedAt: 2 });
    expect(bumps).toBe(1);
    expect(new ChatTitleStore(() => backing).get("s1")?.ai).toBe("Kept");
    store.clear();
    expect(backing.getItem(CHAT_TITLES_STORAGE_KEY)).toBeNull();
    expect(store.get("s1")).toBeNull();
  });

  test("a chat name shows only while Claude Code runs", () => {
    const store = new ChatTitleStore(() => memoryStorage());
    store.set("s1", {
      conversationId: ID,
      path: "/p",
      scannedTo: 1,
      custom: "mine",
      ai: "theirs",
      checkedAt: 1,
    });
    expect(chatTitleFor(makeSession(), store)).toBe("mine");
    expect(chatTitleFor(makeSession({ foreground_command: "zsh" }), store)).toBeNull();
  });
});

describe("titles with a chat name", () => {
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
