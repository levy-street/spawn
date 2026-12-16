import {
  activityTone,
  attentionRank,
  deriveActivity,
  displayStatus,
  durableUnreadCount,
  relativeTime,
  sessionAttention,
  sessionOwnName,
  sessionTitle,
  sessionUnseenAttention,
  terminalHasNewOutput,
  terminalRenameValue,
  terminalScreenTitle,
  windowRenameDraft,
  worstFlag,
} from "@/data/selectors/session";
import { chatTitles } from "@/data/stores/chat-titles";
import type { Host, Session, TransportState } from "@/data/types/domain";

const NOW = Date.parse("2026-08-22T12:00:10.000Z");

function iso(millisecondsBeforeNow: number): string {
  return new Date(NOW - millisecondsBeforeNow).toISOString();
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: "session-id",
    name: null,
    host_id: "host-id",
    host_name: "Mac",
    cwd: "/Users/me/project",
    status: "running",
    started_at: iso(20_000),
    exited_at: null,
    exit_code: null,
    last_output_at: iso(4_000),
    last_input_at: null,
    last_activity_at: iso(4_000),
    activity_state: "quiet",
    activity_label: "Quiet",
    foreground_command: "codex",
    agent_id: null,
    agent_session_id: null,
    attention_seen_at: null,
    flag: null,
    ...overrides,
  };
}

function host(status: string): Host {
  return {
    id: "host-id",
    name: "Mac",
    os: "darwin",
    arch: "arm64",
    version: "1",
    daemon_tree: null,
    update: null,
    host_key_algorithm: "ed25519",
    host_public_key: null,
    status,
    last_seen_at: iso(1_000),
    session_count: 1,
    supports_account_chains: false,
    cpu_cores: 8,
    cpu_physical_cores: 4,
    cpu_model: null,
    memory_bytes: 16,
    gpu: null,
    cpu_bucket: 2,
    mem_bucket: 3,
    capacity_at: iso(1_000),
  };
}

describe("server activity derivation", () => {
  it.each([
    ["active at exactly 3 seconds", { last_output_at: iso(3_000) }, "active"],
    ["quiet immediately after 3 seconds", { last_output_at: iso(3_001) }, "quiet"],
    ["waiting at exactly 8 seconds", { last_output_at: iso(8_000) }, "waiting"],
    [
      "input sent when input is newer",
      { last_output_at: iso(4_000), last_input_at: iso(2_000) },
      "input_sent",
    ],
    [
      "active output wins over newer input",
      { last_output_at: iso(2_000), last_input_at: iso(1_000) },
      "active",
    ],
    [
      "no output starts before 8 seconds",
      { started_at: iso(7_999), last_output_at: null },
      "starting",
    ],
    ["no output is quiet at 8 seconds", { started_at: iso(8_000), last_output_at: null }, "quiet"],
  ])("returns %s", (_label, overrides, expected) => {
    expect(deriveActivity(session(overrides), NOW).state).toBe(expected);
  });

  it.each([
    ["starting", "starting", "Starting"],
    ["exited", "exited", "Exited"],
    ["killed", "killed", "Killed"],
    ["future_state", "future_state", "Future State"],
  ])("gives process %s precedence", (status, state, label) => {
    expect(deriveActivity(session({ status }), NOW)).toMatchObject({ state, label });
  });
});

describe("attention and five-dimensional display status", () => {
  it("ranks dead above inconsistent waiting state", () => {
    const deadAndWaiting = session({ status: "killed", activity_state: "waiting" });
    expect(sessionAttention(deadAndWaiting)).toBe("dead");
    expect(attentionRank(deadAndWaiting)).toBe(2);
    expect(attentionRank(session({ activity_state: "waiting" }))).toBe(1);
    expect(attentionRank(session())).toBe(0);
  });

  it.each<[string, Partial<Session>, Host | null, TransportState, object]>([
    [
      "active online ready",
      { activity_state: "active", activity_label: "Active" },
      host("online"),
      "ready",
      {
        host: "online",
        transportPresentation: "connected",
        tone: "active",
        pulse: true,
        attention: null,
      },
    ],
    [
      "waiting offline reconnecting",
      { activity_state: "waiting", activity_label: "Awaiting input" },
      host("offline"),
      "reconnecting",
      {
        host: "offline",
        transportPresentation: "connecting",
        tone: "waiting",
        pulse: false,
        attention: "waiting",
      },
    ],
    [
      "dead unknown failed",
      { status: "exited", activity_state: "waiting", activity_label: "Exited" },
      null,
      "failed",
      {
        host: "unknown",
        transportPresentation: "offline",
        tone: "waiting",
        pulse: false,
        attention: "dead",
      },
    ],
  ])("keeps dimensions independent for %s", (_label, overrides, machine, transport, expected) => {
    expect(displayStatus(session(overrides), machine, transport)).toMatchObject(expected);
  });

  it.each([
    ["active", "active"],
    ["waiting", "waiting"],
    ["input_sent", "waiting"],
    ["starting", "waiting"],
    ["quiet", "idle"],
  ])("maps %s to %s tone", (activity_state, tone) => {
    expect(activityTone(session({ activity_state }))).toBe(tone);
  });
});

describe("session display helpers", () => {
  it("uses an explicit name, then cwd and agent identity, then the ID", () => {
    expect(sessionTitle(session({ name: "  Build  " }))).toBe("Build");
    expect(sessionTitle(session())).toBe("project · Codex");
    expect(sessionTitle(session({ cwd: "", foreground_command: null }))).toBe("session- · Shell");
  });

  it("formats compact relative time and local new-output state", () => {
    expect(relativeTime(iso(59_000), NOW)).toBe("59s");
    expect(relativeTime(iso(61_000), NOW)).toBe("1m");
    expect(relativeTime(null, NOW)).toBeNull();
    expect(terminalHasNewOutput(true, false, true)).toBe(true);
    expect(terminalHasNewOutput(true, true, true)).toBe(false);
    expect(durableUnreadCount()).toBe(0);
  });
});

describe("sessionOwnName", () => {
  it("treats an old server-made '<host> - <folder>' name as no name", () => {
    expect(sessionOwnName({ name: "beta - notes", host_name: "beta" })).toBeNull();
    expect(sessionOwnName({ name: "api server", host_name: "beta" })).toBe("api server");
    expect(sessionOwnName({ name: "dream - spawn", host_name: "beta" })).toBe("dream - spawn");
  });
});

describe("a session status this app has never seen", () => {
  // A newer server can report a status this build does not know (a window
  // being moved between hosts reads `moving`). It must still list, read
  // sensibly and never count as dead.
  const moving = session({ status: "moving", activity_state: "moving", activity_label: "" });

  test("reads as its own name, never as dead or running", () => {
    expect(deriveActivity(moving, NOW)).toMatchObject({ state: "moving", label: "Moving" });
    expect(sessionAttention(moving)).toBeNull();
    expect(activityTone(moving)).toBe("offline");
    expect(displayStatus(moving, null, "idle")).toMatchObject({
      process: "moving",
      label: "MOVING",
      attention: null,
    });
  });
});

describe("sessionUnseenAttention", () => {
  it("badges a window that went quiet or stopped after it was last seen", () => {
    const waiting = { activity_state: "waiting" as const, last_output_at: iso(10_000) };
    expect(sessionUnseenAttention(session(waiting))).toBe("waiting");
    expect(sessionUnseenAttention(session({ ...waiting, attention_seen_at: iso(60_000) }))).toBe(
      "waiting",
    );
    const dead = { status: "exited", exited_at: iso(10_000) };
    expect(sessionUnseenAttention(session({ ...dead, attention_seen_at: iso(60_000) }))).toBe(
      "dead",
    );
  });

  it("leaves a window seen since it went quiet or stopped alone", () => {
    expect(
      sessionUnseenAttention(
        session({
          activity_state: "waiting",
          last_output_at: iso(10_000),
          attention_seen_at: iso(5_000),
        }),
      ),
    ).toBeNull();
    expect(
      sessionUnseenAttention(
        session({ status: "killed", exited_at: iso(10_000), attention_seen_at: iso(5_000) }),
      ),
    ).toBeNull();
    // Seeing a window never invents attention it does not have.
    expect(sessionUnseenAttention(session({ attention_seen_at: iso(5_000) }))).toBeNull();
  });
});

describe("worstFlag", () => {
  it("lets urgent beat needs attention, and never lets fine travel to a tab", () => {
    expect(worstFlag([session({ flag: "fine" }), undefined])).toBeNull();
    expect(worstFlag([session({ flag: "attention" }), session({ flag: "fine" })])).toBe(
      "attention",
    );
    expect(
      worstFlag([session({ flag: "attention" }), session({ flag: "urgent" }), session()]),
    ).toBe("urgent");
  });
});

describe("chat names in titles", () => {
  const claude = (overrides: Partial<Session> = {}) =>
    session({ foreground_command: "claude", ...overrides });

  beforeEach(() => {
    chatTitles.setAccount("acct-1");
    chatTitles.set("session-id", {
      conversationId: "4e0b4642-0972-40ac-9a18-61d542276b76",
      path: "/home/ada/.claude/projects/x/4e0b4642-0972-40ac-9a18-61d542276b76.jsonl",
      scannedTo: 1,
      custom: null,
      ai: "Fix the login flow",
      checkedAt: 1,
    });
  });
  afterEach(() => chatTitles.clear());

  it("puts the window's own name first, then the chat's, then folder and agent", () => {
    expect(sessionTitle(claude({ name: "Build" }))).toBe("Build");
    expect(sessionTitle(claude())).toBe("Fix the login flow");
    // A server-made "<host> - <folder>" name is no name.
    expect(sessionTitle(claude({ name: "Mac - project" }))).toBe("Fix the login flow");
    // Only while Claude Code is what runs there.
    expect(sessionTitle(claude({ foreground_command: "zsh" }))).toBe("project · Shell");
  });

  it("titles the terminal screen own name, chat name, terminal title, then Terminal", () => {
    expect(terminalScreenTitle(claude({ name: "Build" }), "vim")).toBe("Build");
    expect(terminalScreenTitle(claude(), "vim")).toBe("Fix the login flow");
    expect(terminalScreenTitle(claude({ foreground_command: "zsh" }), "vim")).toBe("vim");
    expect(terminalScreenTitle(claude({ foreground_command: "zsh" }), null)).toBe("Terminal");
  });

  it("starts a window's rename field from its own name, never a worked-out title", () => {
    expect(windowRenameDraft(claude({ name: "Build" }))).toBe("Build");
    expect(windowRenameDraft(claude())).toBe("");
    expect(windowRenameDraft(claude({ name: "Mac - project" }))).toBe("");
  });

  it("a terminal rename field left alone saves nothing while the title changes", () => {
    const window = claude({ name: null });
    const draft = windowRenameDraft(window);
    expect(terminalScreenTitle(window, null)).toBe("Fix the login flow");
    chatTitles.set("session-id", {
      conversationId: "4e0b4642-0972-40ac-9a18-61d542276b76",
      path: "/p",
      scannedTo: 2,
      custom: "Renamed chat",
      ai: null,
      checkedAt: 2,
    });
    expect(terminalScreenTitle(window, null)).toBe("Renamed chat");
    expect(terminalRenameValue(draft, draft)).toBeNull();
    expect(terminalRenameValue(" Build ", "Build")).toBeNull();
    expect(terminalRenameValue("Deploy", "Build")).toBe("Deploy");
  });
});
