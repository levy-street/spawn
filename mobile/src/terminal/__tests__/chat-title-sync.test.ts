import { QueryClient } from "@tanstack/react-query";

import type { TitleClient } from "@/data/chat-titles";
import { type ChatTitleStorage, ChatTitleStore } from "@/data/stores/chat-titles";
import {
  askHostForChatTitles,
  chatTitleSignature,
  dueChatTitleWindows,
  knownSessions,
  MAX_GAP_MS,
  MIN_GAP_MS,
} from "@/terminal/chat-title-sync";
import { makeSession } from "../../../tests/factories";

const CONVERSATION = "4e0b4642-0972-40ac-9a18-61d542276b76";
const claude = (id: string, host_id = "h1") =>
  makeSession({ id, host_id, foreground_command: "claude" });

const storage = (): ChatTitleStorage => ({
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
});

describe("dueChatTitleWindows", () => {
  test("only Claude Code windows, grouped by host", () => {
    const due = dueChatTitleWindows(
      [claude("a"), claude("b", "h2"), makeSession({ id: "c", foreground_command: "zsh" })],
      new Map(),
      0,
    );
    expect([...due.entries()].map(([host, list]) => [host, list.map((s) => s.id)])).toEqual([
      ["h1", ["a"]],
      ["h2", ["b"]],
    ]);
  });

  test("waits the minimum gap, and the maximum unless something changed", () => {
    const window = claude("a");
    const looked = new Map([["a", { signature: chatTitleSignature(window), at: 0 }]]);
    expect(dueChatTitleWindows([window], looked, MIN_GAP_MS - 1).size).toBe(0);
    expect(dueChatTitleWindows([window], looked, MIN_GAP_MS).size).toBe(0);
    expect(dueChatTitleWindows([window], looked, MAX_GAP_MS).size).toBe(1);
    const changed = { ...window, activity_state: "waiting" };
    expect(dueChatTitleWindows([changed], looked, MIN_GAP_MS - 1).size).toBe(0);
    expect(dueChatTitleWindows([changed], looked, MIN_GAP_MS).size).toBe(1);
  });
});

describe("knownSessions", () => {
  test("reads the windows already in the session queries, asking the server nothing", () => {
    const client = new QueryClient();
    client.setQueryData(["sessions"], [claude("a"), claude("b")]);
    client.setQueryData(["sessions", { host_id: "h1" }], [claude("b")]);
    client.setQueryData(["session", "c"], claude("c"));
    client.setQueryData(["hosts"], [{ id: "not-a-session" }]);
    expect(
      knownSessions(client)
        .map((s) => s.id)
        .sort(),
    ).toEqual(["a", "b", "c"]);
    client.clear();
  });
});

describe("askHostForChatTitles", () => {
  const client: TitleClient = {
    hasCapability: () => false,
    inspectConversation: jest.fn(),
    readRange: jest.fn(),
  };

  test("closes its channel after the round", async () => {
    const close = jest.fn();
    const store = new ChatTitleStore(storage());
    await askHostForChatTitles(async () => ({ transport: client, close }), [claude("a")], store);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("nothing learnt after a sign-out lands in the store", async () => {
    const store = new ChatTitleStore(storage());
    const close = jest.fn();
    const bytes = new TextEncoder().encode('{"type":"ai-title","aiTitle":"Private"}\n');
    const answering: TitleClient = {
      hasCapability: () => true,
      inspectConversation: jest.fn(async () => {
        // Signed out while the host was answering.
        store.clear();
        throw new Error("gone");
      }),
      agentTranscripts: jest.fn(async () => ({
        agent_kind: "claude-code",
        supported: true,
        transcripts: [
          {
            path: `/p/${CONVERSATION}.jsonl`,
            name: `${CONVERSATION}.jsonl`,
            size: bytes.length,
            modified_at: null,
            role: "conversation" as const,
            conversation_id: CONVERSATION,
          },
        ],
        searched: [],
        truncated: false,
      })),
      readRange: jest.fn(async (path: string) => ({
        streamId: "s",
        path,
        name: "x",
        length: bytes.length,
        sha256: "",
        offset: 0,
        fileSize: bytes.length,
        version: null,
        contentType: null,
        openAllowed: false,
        eof: true,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      })),
    };
    await askHostForChatTitles(
      async () => ({ transport: answering, close }),
      [{ ...claude("a"), agent_session_id: CONVERSATION }],
      store,
    );
    expect(answering.readRange).toHaveBeenCalled();
    expect(store.get("a")).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("no channel, no questions", async () => {
    const store = new ChatTitleStore(storage());
    await expect(askHostForChatTitles(async () => null, [claude("a")], store)).resolves.toBe(
      undefined,
    );
  });
});
