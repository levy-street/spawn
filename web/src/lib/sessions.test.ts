import { describe, expect, test } from "bun:test";

import type { Session } from "@/lib/api";
import {
  isShellCommand,
  relativeTime,
  runningAgent,
  sessionActivityDetail,
  sessionActivityLabel,
  sessionActivityTone,
  sessionAgent,
  sessionAtShell,
  sessionHref,
  sessionNeedsAttention,
  sessionOwnName,
  sessionsToMarkSeen,
  sessionTitle,
  sessionTitleDetail,
  worstFlag,
} from "./sessions";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "0f9b2c69-8f5e-4d7a-9c3b-1a2b3c4d5e6f",
    name: null,
    host_id: "11111111-2222-4333-8444-555555555555",
    host_name: "laptop",
    cwd: "/Users/me/projects/spawn",
    status: "running",
    started_at: "2026-08-19T00:00:00Z",
    exited_at: null,
    exit_code: null,
    last_output_at: null,
    last_input_at: null,
    last_activity_at: null,
    activity_state: "unknown",
    activity_label: "Unknown",
    foreground_command: null,
    agent_id: null,
    agent_session_id: null,
    attention_seen_at: null,
    flag: null,
    ...overrides,
  };
}

describe("sessionTitle", () => {
  test("prefers the explicit name", () => {
    expect(sessionTitle(makeSession({ name: "  build box  " }))).toBe("build box");
  });

  test("pairs the folder with what is running in it", () => {
    expect(sessionTitle(makeSession())).toBe("spawn · Shell");
    expect(sessionTitle(makeSession({ cwd: "/Users/me/projects/spawn/" }))).toBe("spawn · Shell");
    expect(sessionTitle(makeSession({ cwd: "C:\\Users\\me\\dev" }))).toBe("dev · Shell");
    expect(sessionTitle(makeSession({ foreground_command: "claude" }))).toBe("spawn · Claude Code");
    expect(sessionTitle(makeSession({ foreground_command: "zsh" }))).toBe("spawn · zsh");
  });

  test("falls back to a short id when there is no folder", () => {
    expect(sessionTitle(makeSession({ cwd: "" }))).toBe("0f9b2c69 · Shell");
  });
});

describe("sessionTitleDetail", () => {
  test("spells out host, path, and program for the tooltip", () => {
    expect(sessionTitleDetail(makeSession({ foreground_command: "claude" }))).toBe(
      "laptop · /Users/me/projects/spawn · Claude Code",
    );
  });
});

describe("activity derivation", () => {
  test("label falls back to the uppercase status", () => {
    expect(sessionActivityLabel(makeSession({ activity_label: "" }))).toBe("RUNNING");
    expect(sessionActivityLabel(makeSession({ activity_label: "Working" }))).toBe("Working");
  });

  test("detail appends a relative age when known", () => {
    const recent = new Date(Date.now() - 30_000).toISOString();
    expect(
      sessionActivityDetail(makeSession({ activity_label: "Working", last_activity_at: recent })),
    ).toBe("Working · 30s ago");
    expect(sessionActivityDetail(makeSession({ activity_label: "Working" }))).toBe("Working");
  });

  test("tone maps activity states onto the --tone-* palette", () => {
    expect(sessionActivityTone(makeSession({ activity_state: "active" }))).toBe("active");
    expect(sessionActivityTone(makeSession({ activity_state: "waiting" }))).toBe("waiting");
    expect(sessionActivityTone(makeSession({ activity_state: "input_sent" }))).toBe("waiting");
    expect(sessionActivityTone(makeSession({ activity_state: "starting" }))).toBe("waiting");
    expect(sessionActivityTone(makeSession({ activity_state: "quiet" }))).toBe("idle");
    expect(sessionActivityTone(makeSession({ activity_state: "unknown" }))).toBe("idle");
    expect(sessionActivityTone(makeSession({ activity_state: "exited", status: "exited" }))).toBe(
      "offline",
    );
  });
});

describe("relativeTime", () => {
  test("buckets ages and rejects garbage", () => {
    expect(relativeTime(null)).toBeNull();
    expect(relativeTime("not-a-date")).toBeNull();
    expect(relativeTime(new Date().toISOString())).toBe("now");
    expect(relativeTime(new Date(Date.now() - 90_000).toISOString())).toBe("1m ago");
    expect(relativeTime(new Date(Date.now() - 3 * 3600_000).toISOString())).toBe("3h ago");
    expect(relativeTime(new Date(Date.now() - 49 * 3600_000).toISOString())).toBe("2d ago");
  });
});

describe("sessionNeedsAttention", () => {
  test("dead beats waiting; running-quiet needs nothing", () => {
    expect(sessionNeedsAttention(makeSession({ status: "exited" }))).toBe("dead");
    expect(sessionNeedsAttention(makeSession({ status: "killed" }))).toBe("dead");
    expect(sessionNeedsAttention(makeSession({ activity_state: "waiting" }))).toBe("waiting");
    expect(
      sessionNeedsAttention(makeSession({ status: "exited", activity_state: "waiting" })),
    ).toBe("dead");
    expect(sessionNeedsAttention(makeSession({ activity_state: "quiet" }))).toBeNull();
  });

  test("a window seen after it went quiet or stopped needs nothing", () => {
    expect(
      sessionNeedsAttention(
        makeSession({
          activity_state: "waiting",
          last_output_at: "2026-08-19T01:00:00Z",
          attention_seen_at: "2026-08-19T01:00:05Z",
        }),
      ),
    ).toBeNull();
    expect(
      sessionNeedsAttention(
        makeSession({
          status: "exited",
          exited_at: "2026-08-19T02:00:00Z",
          attention_seen_at: "2026-08-19T02:00:01Z",
        }),
      ),
    ).toBeNull();
  });

  test("a window that went quiet or stopped after it was last seen asks again", () => {
    expect(
      sessionNeedsAttention(
        makeSession({
          activity_state: "waiting",
          last_output_at: "2026-08-19T01:00:00Z",
          attention_seen_at: "2026-08-19T00:59:00Z",
        }),
      ),
    ).toBe("waiting");
    expect(
      sessionNeedsAttention(
        makeSession({
          status: "exited",
          exited_at: "2026-08-19T02:00:00Z",
          attention_seen_at: "2026-08-19T01:00:00Z",
        }),
      ),
    ).toBe("dead");
    // A kill with no recorded exit time falls back to when the run started.
    expect(
      sessionNeedsAttention(
        makeSession({ status: "killed", attention_seen_at: "2026-08-18T00:00:00Z" }),
      ),
    ).toBe("dead");
  });
});

describe("sessionsToMarkSeen", () => {
  const quiet = (overrides: Partial<Session> = {}) =>
    makeSession({
      activity_state: "waiting",
      last_output_at: "2026-08-19T00:10:00Z",
      ...overrides,
    });

  test("asks once for a window that needs attention, and never for one that does not", () => {
    const asked = new Map<string, string>();
    const waiting = quiet();
    const busy = makeSession({ id: "busy", activity_state: "active" });
    expect(sessionsToMarkSeen([waiting, busy, undefined], asked)).toEqual([waiting]);
    expect(sessionsToMarkSeen([waiting, busy], asked)).toEqual([]);
  });

  test("a refetch that changes nothing asks nothing", () => {
    const asked = new Map<string, string>();
    expect(sessionsToMarkSeen([quiet()], asked)).toHaveLength(1);
    // New objects, same state: what a poll or a data frame's refetch hands back.
    expect(sessionsToMarkSeen([quiet()], asked)).toEqual([]);
    expect(sessionsToMarkSeen([{ ...quiet(), activity_label: "Waiting" }], asked)).toEqual([]);
  });

  test("a stamp that fails to clear the badge does not ask again", () => {
    const asked = new Map<string, string>();
    expect(sessionsToMarkSeen([quiet()], asked)).toHaveLength(1);
    // The answer's stamp reads as earlier than the last output (a clock that
    // stepped back, an offset-less time across a DST change): still a badge.
    const answered = quiet({ attention_seen_at: "2026-08-19T00:09:00Z" });
    expect(sessionNeedsAttention(answered)).toBe("waiting");
    expect(sessionsToMarkSeen([answered], asked)).toEqual([]);
    expect(
      sessionsToMarkSeen([quiet({ attention_seen_at: "2026-08-19T00:09:30Z" })], asked),
    ).toEqual([]);
  });

  test("asks again once the window does something new", () => {
    const asked = new Map<string, string>();
    expect(sessionsToMarkSeen([quiet()], asked)).toHaveLength(1);
    expect(
      sessionsToMarkSeen([quiet({ last_output_at: "2026-08-19T00:20:00Z" })], asked),
    ).toHaveLength(1);
    const ended = quiet({ status: "exited", exited_at: "2026-08-19T00:30:00Z" });
    expect(sessionsToMarkSeen([ended], asked)).toEqual([ended]);
    expect(sessionsToMarkSeen([ended], asked)).toEqual([]);
  });

  test("each window keeps its own ask", () => {
    const asked = new Map<string, string>();
    const a = quiet({ id: "a" });
    const b = quiet({ id: "b" });
    expect(sessionsToMarkSeen([a], asked)).toEqual([a]);
    expect(sessionsToMarkSeen([a, b], asked)).toEqual([b]);
  });
});

describe("isShellCommand", () => {
  test("matches the shell family, including login-shell dashes", () => {
    for (const shell of ["bash", "zsh", "fish", "sh", "dash"]) {
      expect(isShellCommand(shell)).toBe(true);
      expect(isShellCommand(`-${shell}`)).toBe(true);
      expect(isShellCommand(shell.toUpperCase())).toBe(true);
    }
  });

  test("matches the Windows shells, extension and all", () => {
    for (const shell of ["powershell", "pwsh", "cmd"]) {
      expect(isShellCommand(shell)).toBe(true);
      expect(isShellCommand(`${shell}.exe`)).toBe(true);
    }
  });

  test("rejects agents, null, and lookalikes", () => {
    expect(isShellCommand(null)).toBe(false);
    expect(isShellCommand(undefined)).toBe(false);
    expect(isShellCommand("")).toBe(false);
    expect(isShellCommand("claude")).toBe(false);
    expect(isShellCommand("bashful")).toBe(false);
    expect(isShellCommand("ssh")).toBe(false);
    expect(isShellCommand("-")).toBe(false);
  });
});

describe("sessionAtShell", () => {
  test("null foreground (old worker) counts as a shell prompt", () => {
    expect(sessionAtShell(makeSession({ foreground_command: null }))).toBe(true);
    expect(sessionAtShell(makeSession({ foreground_command: "-zsh" }))).toBe(true);
    expect(sessionAtShell(makeSession({ foreground_command: "claude" }))).toBe(false);
  });
});

describe("runningAgent", () => {
  const agents = [
    { id: "a1", command: "claude" },
    { id: "a2", command: "OPENAI_API_KEY=x /opt/bin/codex --yolo" },
  ];

  test("matches the foreground process against each agent's real command word", () => {
    expect(runningAgent(makeSession({ foreground_command: "claude" }), agents)?.id).toBe("a1");
    // Env assignments are skipped and the path stripped before comparing.
    expect(runningAgent(makeSession({ foreground_command: "codex" }), agents)?.id).toBe("a2");
    expect(runningAgent(makeSession({ foreground_command: "CLAUDE" }), agents)?.id).toBe("a1");
  });

  test("a shell prompt is not an agent", () => {
    expect(runningAgent(makeSession({ foreground_command: null }), agents)).toBeNull();
    expect(runningAgent(makeSession({ foreground_command: "-zsh" }), agents)).toBeNull();
  });

  test("an unclaimed foreground process is not an agent either", () => {
    expect(runningAgent(makeSession({ foreground_command: "vim" }), agents)).toBeNull();
  });

  test("a Windows host's .exe suffix does not hide the agent", () => {
    // The kernel-reported name carries the extension there; the registry's
    // command does not. Both spellings must land on the same agent, or a
    // duplicated Claude pane comes back as an empty shell.
    expect(runningAgent(makeSession({ foreground_command: "claude.exe" }), agents)?.id).toBe("a1");
    expect(runningAgent(makeSession({ foreground_command: "CODEX.EXE" }), agents)?.id).toBe("a2");
    expect(runningAgent(makeSession({ foreground_command: "powershell.exe" }), agents)).toBeNull();
  });
});

describe("sessionHref", () => {
  const layout = {
    version: 3 as const,
    active_tab: "t1",
    tabs: [
      {
        id: "t1",
        name: "Build",
        layout: { version: 3 as const, tiles: [{ session_id: "s1", x: 0, y: 0, w: 12, h: 8 }] },
      },
    ],
  };

  test("lands on the workspace tab holding the session, focused on it", () => {
    expect(sessionHref("s1", [{ id: "w1", layout }])).toBe("/w/w1?tab=t1&focus=s1");
  });

  test("falls back to the standalone page for an unreferenced session", () => {
    expect(sessionHref("s2", [{ id: "w1", layout }])).toBe("/sessions/s2");
    expect(sessionHref("s2", [])).toBe("/sessions/s2");
  });
});

describe("sessionAgent", () => {
  const agents = [
    { id: "a1", command: "claude" },
    { id: "a2", command: "hermes" },
  ];

  test("the recorded type answers even when no process backs it up", () => {
    // A Hermes CLI is a venv console script, so the kernel calls the process
    // "python3" — the name of no agent's command. The window is still a
    // Hermes window, and a duplicate of it has to be one.
    const hermes = makeSession({ agent_id: "a2", foreground_command: "python3" });
    expect(sessionAgent(hermes, agents)?.id).toBe("a2");
    // Quit the agent and the window keeps its type; only the process changed.
    expect(
      sessionAgent(makeSession({ agent_id: "a2", foreground_command: "-zsh" }), agents)?.id,
    ).toBe("a2");
  });

  test("falls back to the foreground for a window nothing typed itself into", () => {
    expect(sessionAgent(makeSession({ foreground_command: "claude" }), agents)?.id).toBe("a1");
    expect(sessionAgent(makeSession({ foreground_command: "-zsh" }), agents)).toBeNull();
  });

  test("a recorded type no definition claims any more falls back too", () => {
    const deleted = makeSession({ agent_id: "gone", foreground_command: "claude" });
    expect(sessionAgent(deleted, agents)?.id).toBe("a1");
    expect(sessionAgent(makeSession({ agent_id: "gone" }), agents)).toBeNull();
  });
});

describe("sessionOwnName", () => {
  test("an old server-made '<host> - <folder>' name counts as no name", () => {
    expect(sessionOwnName({ name: "beta - notes", host_name: "beta" })).toBeNull();
    expect(sessionOwnName({ name: "  ", host_name: "beta" })).toBeNull();
  });
  test("a name someone chose is kept, even one that starts with the host", () => {
    expect(sessionOwnName({ name: "api server", host_name: "beta" })).toBe("api server");
    expect(sessionOwnName({ name: "beta - a/b", host_name: "beta" })).toBe("beta - a/b");
    expect(sessionOwnName({ name: "dream - spawn", host_name: "beta" })).toBe("dream - spawn");
  });
});

describe("worstFlag", () => {
  test("urgent beats needs attention, and fine never travels to a tab", () => {
    expect(worstFlag([makeSession({ flag: "fine" }), undefined])).toBeNull();
    expect(worstFlag([makeSession({ flag: "attention" }), makeSession({ flag: "fine" })])).toBe(
      "attention",
    );
    expect(
      worstFlag([
        makeSession({ flag: "attention" }),
        makeSession({ flag: "urgent" }),
        makeSession(),
      ]),
    ).toBe("urgent");
    expect(worstFlag([])).toBeNull();
  });
});
