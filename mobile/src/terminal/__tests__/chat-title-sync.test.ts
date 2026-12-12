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

const storage = () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => undefined),
  removeItem: jest.fn(async () => undefined),
});

function signedIn(backing: ChatTitleStorage = storage()): ChatTitleStore {
  const store = new ChatTitleStore(backing);
  store.setAccount("acct-1");
  return store;
}

/** A host holding one conversation file whose written title is "Private". */
function answeringHost(): TitleClient {
  const bytes = new TextEncoder().encode('{"type":"ai-title","aiTitle":"Private"}\n');
  return {
    hasCapability: () => true,
    inspectConversation: jest.fn(async () => {
      throw new Error("not this time");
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
}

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
    const store = signedIn();
    await askHostForChatTitles(async () => ({ transport: client, close }), [claude("a")], store);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("a daemon without the operations is unsupported and asked nothing", async () => {
    const store = signedIn();
    await expect(
      askHostForChatTitles(
        async () => ({ transport: client, close: jest.fn() }),
        [claude("a")],
        store,
      ),
    ).resolves.toBe("unsupported");
    expect(client.readRange).not.toHaveBeenCalled();
  });

  test("stores a round's answers once", async () => {
    const backing = storage();
    const store = signedIn(backing);
    const outcome = await askHostForChatTitles(
      async () => ({ transport: answeringHost(), close: jest.fn() }),
      ["a", "b", "c"].map((id) => ({ ...claude(id), agent_session_id: CONVERSATION })),
      store,
    );
    expect(outcome).toBe("answered");
    expect(backing.setItem).toHaveBeenCalledTimes(1);
    expect(store.get("c")?.ai).toBe("Private");
  });

  test("every window failing is a failure", async () => {
    const store = signedIn();
    const broken: TitleClient = {
      ...answeringHost(),
      agentTranscripts: jest.fn(async () => {
        throw new Error("gone");
      }),
    };
    await expect(
      askHostForChatTitles(
        async () => ({ transport: broken, close: jest.fn() }),
        [{ ...claude("a"), agent_session_id: CONVERSATION }],
        store,
      ),
    ).resolves.toBe("failed");
  });

  test("nothing learnt after a sign-out lands in the store", async () => {
    const store = signedIn();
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
    await expect(
      askHostForChatTitles(
        async () => ({ transport: answering, close }),
        [{ ...claude("a"), agent_session_id: CONVERSATION }],
        store,
      ),
    ).resolves.toBe("dropped");
    store.setAccount("acct-1");
    expect(answering.readRange).toHaveBeenCalled();
    expect(store.get("a")).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("no channel, no questions: a failure", async () => {
    const store = signedIn();
    await expect(askHostForChatTitles(async () => null, [claude("a")], store)).resolves.toBe(
      "failed",
    );
  });
});
