import {
  type ChatTitleRecord,
  cleanChatTitle,
  endOfLastLine,
  hostRestAfter,
  MAX_HOST_REST_MS,
  MIN_GAP_MS,
  mergeTitleScans,
  refreshChatTitle,
  runsClaudeCode,
  scanChatTitleBytes,
  scanChatTitles,
  TAIL_CHUNK_BYTES,
  type TitleClient,
} from "@/data/chat-titles";
import type { AgentTranscriptReport, HostRangeFile } from "@/terminal/transport/types";

const CONVERSATION = "4e0b4642-0972-40ac-9a18-61d542276b76";
const OTHER_CONVERSATION = "9f1c2b3a-0000-4000-8000-000000000001";
const PATH = `/home/ada/.claude/projects/-home-ada-spawn/${CONVERSATION}.jsonl`;

const encoder = new TextEncoder();

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}
const custom = (title: string) =>
  line({ type: "custom-title", customTitle: title, sessionId: CONVERSATION });
const ai = (title: string) => line({ type: "ai-title", aiTitle: title, sessionId: CONVERSATION });
const chatter = (text: string) =>
  line({ type: "user", uuid: "1d3c-11aa", message: { role: "user", content: text } });

describe("cleanChatTitle", () => {
  test("strips control characters and folds whitespace", () => {
    expect(cleanChatTitle("  Fix\u001b[31m the\n\tlogin\u007f flow  ")).toBe(
      "Fix [31m the login flow",
    );
  });

  test("bounds a long title", () => {
    const cleaned = cleanChatTitle("x".repeat(500));
    expect(cleaned).toHaveLength(120);
    expect(cleaned?.endsWith("…")).toBe(true);
  });

  test("bidirectional overrides, zero-width and C1 characters read as spaces", () => {
    expect(cleanChatTitle("a\u202eb\u200bc\u0085d\u2066e\ufefff")).toBe("a b c d e f");
  });

  test("cuts by code point, never through a surrogate pair", () => {
    const cleaned = cleanChatTitle(`${"y".repeat(118)}\u{1F600}\u{1F600}\u{1F600}`) ?? "";
    expect(Array.from(cleaned)).toHaveLength(120);
    expect(cleaned).toBe(`${"y".repeat(118)}\u{1F600}…`);
  });

  test("is null for nothing", () => {
    expect(cleanChatTitle("  \n ")).toBeNull();
    expect(cleanChatTitle(42)).toBeNull();
    expect(cleanChatTitle(null)).toBeNull();
  });
});

describe("scanChatTitles", () => {
  test("a /rename name beats the written title", () => {
    expect(scanChatTitles(ai("Global Shop Xero invoice integration") + custom("metco"))).toEqual({
      custom: "metco",
      ai: "Global Shop Xero invoice integration",
    });
  });

  test("a later line beats an earlier one", () => {
    const text = custom("first") + ai("old") + chatter("hi") + custom("second") + ai("new");
    expect(scanChatTitles(text)).toEqual({ custom: "second", ai: "new" });
  });

  test("skips cut and garbage lines", () => {
    const full = custom("kept");
    const cut = custom("lost").slice(10);
    const text = `${cut}{"type":"custom-title","customTitle":"broken"\nnot json "ai-title"\n${full}`;
    expect(scanChatTitles(text)).toEqual({ custom: "kept", ai: null });
  });

  test("ignores a title that is empty after cleaning", () => {
    expect(scanChatTitles(custom("real") + custom("\u0007 "))).toEqual({
      custom: "real",
      ai: null,
    });
  });

  test("ignores the words inside other records", () => {
    expect(scanChatTitles(chatter('the "custom-title" record'))).toEqual({
      custom: null,
      ai: null,
    });
  });
});

describe("scanChatTitleBytes", () => {
  test("reads the same as the text scan, decoding only title lines", () => {
    const text =
      chatter("before") + ai("Writes the title") + chatter("é ✓ middle") + custom("Ünïcode ✓");
    expect(scanChatTitleBytes(encoder.encode(text))).toEqual(scanChatTitles(text));
    expect(scanChatTitleBytes(encoder.encode(text))).toEqual({
      custom: "Ünïcode ✓",
      ai: "Writes the title",
    });
  });

  test("a stretch starting mid-line skips the cut line", () => {
    const bytes = encoder.encode(custom("cut off") + ai("whole"));
    expect(scanChatTitleBytes(bytes.subarray(5))).toEqual({ custom: null, ai: "whole" });
  });
});

describe("mergeTitleScans and endOfLastLine", () => {
  test("later wins where it has something", () => {
    expect(mergeTitleScans({ custom: "a", ai: "b" }, { custom: null, ai: "c" })).toEqual({
      custom: "a",
      ai: "c",
    });
  });

  test("finds the end of the last whole line", () => {
    expect(endOfLastLine(encoder.encode("ab\ncd\nef"))).toBe(6);
    expect(endOfLastLine(encoder.encode("abc"))).toBe(-1);
  });
});

describe("runsClaudeCode", () => {
  test("only a Claude Code foreground counts", () => {
    expect(runsClaudeCode({ foreground_command: "claude" })).toBe(true);
    expect(runsClaudeCode({ foreground_command: "claude.exe" })).toBe(true);
    expect(runsClaudeCode({ foreground_command: "codex" })).toBe(false);
    expect(runsClaudeCode({ foreground_command: "zsh" })).toBe(false);
    expect(runsClaudeCode({ foreground_command: null })).toBe(false);
  });
});

// ─── refreshChatTitle against a fake host ───────────────────────────────────

interface FakeHost {
  client: TitleClient;
  file: { bytes: Uint8Array };
  reads: Array<{ offset: number; length: number }>;
  setText(text: string): void;
  inspect: jest.Mock;
  transcripts: jest.Mock;
}

function fakeHost(
  text: string,
  options: { operations?: readonly string[]; inspected?: string | null } = {},
): FakeHost {
  const operations = new Set(
    options.operations ?? ["agent.transcripts", "fs.read.range", "conv.v1"],
  );
  const file = { bytes: encoder.encode(text) };
  const reads: Array<{ offset: number; length: number }> = [];
  const inspect = jest.fn(async () => ({
    agent: "claude-code",
    conversation_id: options.inspected === undefined ? CONVERSATION : options.inspected,
    state: "idle",
    cli_version: "2.1.0",
    live_elsewhere: false,
    fresh: false,
    shared_server: false,
    source: "registry",
  }));
  const transcripts = jest.fn(
    async (query: { conversationId?: string | null }): Promise<AgentTranscriptReport> => ({
      agent_kind: "claude-code",
      supported: true,
      transcripts: [
        {
          path: `${PATH}.subagent`,
          name: "agent-1.jsonl",
          size: 10,
          modified_at: null,
          role: "subagent",
          conversation_id: query.conversationId ?? null,
        },
        {
          path: PATH.replace(CONVERSATION, query.conversationId ?? "none"),
          name: `${query.conversationId}.jsonl`,
          size: file.bytes.length,
          modified_at: null,
          role: "conversation",
          conversation_id: query.conversationId ?? null,
        },
      ],
      searched: ["~/.claude/projects"],
      truncated: false,
    }),
  );
  const client: TitleClient = {
    hasCapability: (operation) => operations.has(operation),
    inspectConversation: inspect as unknown as TitleClient["inspectConversation"],
    agentTranscripts: transcripts as unknown as NonNullable<TitleClient["agentTranscripts"]>,
    readRange: async (path, offset, length) => {
      reads.push({ offset, length });
      const slice = file.bytes.slice(offset, offset + length);
      return {
        streamId: "s",
        path,
        name: "x.jsonl",
        length: slice.length,
        sha256: "",
        offset,
        fileSize: file.bytes.length,
        version: null,
        contentType: null,
        openAllowed: false,
        eof: offset + length >= file.bytes.length,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        }),
      } satisfies HostRangeFile;
    },
  };
  return {
    client,
    file,
    reads,
    setText: (next) => {
      file.bytes = encoder.encode(next);
    },
    inspect,
    transcripts,
  };
}

const session = { id: "session-1", cwd: "/home/ada/spawn", agent_session_id: null };

describe("refreshChatTitle", () => {
  test("a first look reads the tail and records where it got to", async () => {
    const text = chatter("hello") + ai("Login flow") + custom("metco") + chatter("partial");
    const host = fakeHost(`${text}{"type":"user","cut`);
    const record = await refreshChatTitle(host.client, session, null, 1_000);
    expect(record).toEqual({
      conversationId: CONVERSATION,
      path: PATH,
      scannedTo: encoder.encode(text).length,
      custom: "metco",
      ai: "Login flow",
      checkedAt: 1_000,
    });
    expect(host.transcripts).toHaveBeenCalledWith(
      { agentKind: "claude-code", conversationId: CONVERSATION, cwd: "/home/ada/spawn" },
      { timeoutMs: 8_000 },
    );
  });

  test("a later look reads only the bytes appended since", async () => {
    const start = chatter("hello") + ai("Old title");
    const host = fakeHost(start);
    const first = (await refreshChatTitle(host.client, session, null, 1)) as ChatTitleRecord;
    host.reads.length = 0;

    host.setText(start + chatter("more") + ai("New title"));
    const second = await refreshChatTitle(host.client, session, first, 2);
    expect(host.reads).toEqual([
      { offset: first.scannedTo, length: host.file.bytes.length - first.scannedTo },
    ]);
    expect(second).toMatchObject({
      ai: "New title",
      custom: null,
      scannedTo: host.file.bytes.length,
    });

    // Nothing new: nothing read.
    host.reads.length = 0;
    const third = await refreshChatTitle(host.client, session, second as ChatTitleRecord, 3);
    expect(host.reads).toEqual([]);
    expect(third).toEqual({ ...(second as ChatTitleRecord), checkedAt: 3 });
  });

  test("an appended line not yet finished waits for the next look", async () => {
    const start = ai("Kept");
    const host = fakeHost(start);
    const first = (await refreshChatTitle(host.client, session, null, 1)) as ChatTitleRecord;
    host.setText(`${start}{"type":"custom-title","customTi`);
    const second = await refreshChatTitle(host.client, session, first, 2);
    expect(second).toEqual({ ...first, checkedAt: 2 });
  });

  test("a file that shrank is read afresh from its end", async () => {
    const host = fakeHost(chatter("x".repeat(200)) + custom("Before rewrite"));
    const first = (await refreshChatTitle(host.client, session, null, 1)) as ChatTitleRecord;
    host.setText(ai("After rewrite"));
    host.reads.length = 0;
    const second = await refreshChatTitle(host.client, session, first, 2);
    expect(host.reads).toEqual([{ offset: 0, length: host.file.bytes.length }]);
    expect(second).toMatchObject({ custom: null, ai: "After rewrite" });
  });

  test("another conversation in the window is read afresh", async () => {
    const host = fakeHost(ai("Second chat"), { inspected: OTHER_CONVERSATION });
    const previous: ChatTitleRecord = {
      conversationId: CONVERSATION,
      path: PATH,
      scannedTo: 1,
      custom: "First chat",
      ai: null,
      checkedAt: 0,
    };
    const next = await refreshChatTitle(host.client, session, previous, 2);
    expect(next).toMatchObject({
      conversationId: OTHER_CONVERSATION,
      custom: null,
      ai: "Second chat",
    });
    expect(host.reads[0]?.offset).toBe(0);
  });

  test("a first look reads one chunk from the end and nothing before it", async () => {
    const filler = chatter("y".repeat(600 * 1024));
    const host = fakeHost(custom("Deep name") + filler + ai("Recent title"));
    const record = await refreshChatTitle(host.client, session, null, 1);
    expect(record).toMatchObject({ custom: null, ai: "Recent title" });
    expect(host.reads).toEqual([
      { offset: host.file.bytes.length - TAIL_CHUNK_BYTES, length: TAIL_CHUNK_BYTES },
    ]);
  });

  test("a first look that finds no title still reads what is appended after it", async () => {
    const start = ai("Before") + chatter("y".repeat(600 * 1024));
    const host = fakeHost(start);
    const first = await refreshChatTitle(host.client, session, null, 1);
    const size = encoder.encode(start).length;
    expect(first).toMatchObject({ custom: null, ai: null, scannedTo: size });
    // The turn ends: Claude Code re-appends its title lines.
    host.setText(start + ai("Fix login") + custom("login"));
    host.reads.length = 0;
    const second = await refreshChatTitle(host.client, session, first ?? null, 2);
    expect(host.reads).toEqual([{ offset: size, length: host.file.bytes.length - size }]);
    expect(second).toMatchObject({ custom: "login", ai: "Fix login" });
  });

  test("without a conversation id there is nothing to name", async () => {
    const host = fakeHost(custom("Somebody else's"), { inspected: null });
    await expect(refreshChatTitle(host.client, session, null)).resolves.toBeNull();
    expect(host.transcripts).not.toHaveBeenCalled();
  });

  test("falls back to the recorded id, and only a canonical one", async () => {
    const host = fakeHost(ai("Recorded"), { operations: ["agent.transcripts", "fs.read.range"] });
    await expect(
      refreshChatTitle(host.client, { ...session, agent_session_id: "--resume" }, null),
    ).resolves.toBeNull();
    await expect(
      refreshChatTitle(host.client, { ...session, agent_session_id: CONVERSATION }, null),
    ).resolves.toMatchObject({ ai: "Recorded" });
    expect(host.inspect).not.toHaveBeenCalled();
  });

  test("a host without the operations cannot say", async () => {
    const host = fakeHost(ai("x"), { operations: ["agent.transcripts"] });
    await expect(refreshChatTitle(host.client, session, null)).resolves.toBeUndefined();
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
