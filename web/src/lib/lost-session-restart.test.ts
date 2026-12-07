import { afterEach, describe, expect, test } from "bun:test";
import { ApiError } from "./api";
import {
  decideLostSessionRestart,
  isRestartConflict,
  LOST_SESSION_RESTART_INTERVAL_MS,
  LOST_SESSION_RESTART_MIN_AGE_MS,
  LOST_SESSION_RESTARTS,
  LOST_SESSION_RESTARTS_KEY,
  type LostSessionRestartInput,
  lastLostSessionRestart,
  pruneLostSessionRestarts,
  RESTART_CONFLICT,
  rememberLostSessionRestart,
  resetLostSessionRestartMemory,
  serverTime,
} from "./lost-session-restart";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const MINUTE = 60_000;
const ROW = { status: "running", host_id: "h1", started_at: "2026-12-07T11:00:00.000000" };

function input(overrides: Partial<LostSessionRestartInput> = {}): LostSessionRestartInput {
  return {
    session: ROW,
    host: { id: "h1", status: "online", reliable_exit_reports_since: "2026-12-07T10:00:00Z" },
    refusedRun: { hostId: "h1", startedAt: ROW.started_at },
    visible: true,
    busy: false,
    lastAutoRestartAt: null,
    now: NOW,
    recheck: { ...ROW },
    ...overrides,
  };
}

function reason(overrides: Partial<LostSessionRestartInput>) {
  const verdict = decideLostSessionRestart(input(overrides));
  return verdict.restart ? "restart" : verdict.reason;
}

describe("decideLostSessionRestart", () => {
  test("restarts when every condition holds and the re-check agrees", () => {
    expect(decideLostSessionRestart(input())).toEqual({ restart: true });
  });

  test("asks for a re-check before it ever says restart", () => {
    expect(reason({ recheck: undefined })).toBe("needs-recheck");
  });

  test("the switch: on as shipped, and off turns everything off", () => {
    expect(LOST_SESSION_RESTARTS).toBe(true);
    expect(reason({ enabled: true })).toBe("restart");
    expect(reason({ enabled: false })).toBe("off");
    expect(reason({ enabled: false, recheck: undefined })).toBe("off");
  });

  test.each([["exited"], ["killed"], ["starting"]])("never for a row that says %s", (status) => {
    expect(reason({ session: { ...ROW, status } })).toBe("not-running");
  });

  test("never without a row", () => {
    expect(reason({ session: undefined })).toBe("no-session");
  });

  test("never for an offline host, or one this window does not have", () => {
    expect(
      reason({
        host: { id: "h1", status: "offline", reliable_exit_reports_since: "2026-12-07T10:00:00Z" },
      }),
    ).toBe("host-offline");
    expect(reason({ host: null })).toBe("host-unknown");
    expect(
      reason({
        host: { id: "h2", status: "online", reliable_exit_reports_since: "2026-12-07T10:00:00Z" },
      }),
    ).toBe("host-unknown");
  });

  test("never while the host has not said it does not run the session", () => {
    expect(reason({ refusedRun: null })).toBe("host-runs-it");
  });

  test("a refusal counts only for the run it was given for", () => {
    // The host refused an earlier run; the row now names a later one.
    expect(reason({ refusedRun: { hostId: "h1", startedAt: "2026-12-07T09:00:00.000000" } })).toBe(
      "refusal-of-another-run",
    );
    // Or the same start on another host (a move).
    expect(reason({ refusedRun: { hostId: "h2", startedAt: ROW.started_at } })).toBe(
      "refusal-of-another-run",
    );
    // The same run, its start spelt with a zone: counts.
    expect(reason({ refusedRun: { hostId: "h1", startedAt: "2026-12-07T11:00:00Z" } })).toBe(
      "restart",
    );
  });

  test("never on a host whose daemon does not report exits reliably", () => {
    expect(
      reason({ host: { id: "h1", status: "online", reliable_exit_reports_since: null } }),
    ).toBe("exits-unreliable");
    expect(reason({ host: { id: "h1", status: "online" } })).toBe("exits-unreliable");
  });

  test("never for a session started before the host's reliable daemon", () => {
    const before = { ...ROW, started_at: "2026-12-07T09:59:59Z" };
    expect(
      reason({
        session: before,
        refusedRun: { hostId: "h1", startedAt: before.started_at },
        recheck: undefined,
      }),
    ).toBe("started-before-reliable");
    // At the very moment counts.
    const at = { ...ROW, started_at: "2026-12-07T10:00:00Z" };
    expect(
      reason({
        session: at,
        refusedRun: { hostId: "h1", startedAt: at.started_at },
        recheck: { ...at },
      }),
    ).toBe("restart");
  });

  test("never for a run younger than fifteen seconds", () => {
    expect(LOST_SESSION_RESTART_MIN_AGE_MS).toBe(15_000);
    const aged = (ms: number) => {
      const started = new Date(NOW - ms).toISOString();
      const row = { ...ROW, started_at: started };
      return reason({
        session: row,
        refusedRun: { hostId: "h1", startedAt: started },
        recheck: row,
      });
    };
    expect(aged(14_000)).toBe("just-started");
    expect(aged(16_000)).toBe("restart");
  });

  test("never when nobody is looking", () => {
    expect(reason({ visible: false })).toBe("not-visible");
  });

  test("never while a restart or close is already in hand", () => {
    expect(reason({ busy: true })).toBe("busy");
  });

  test("once per ten minutes per device", () => {
    expect(LOST_SESSION_RESTART_INTERVAL_MS).toBe(10 * MINUTE);
    expect(reason({ lastAutoRestartAt: NOW - 9 * MINUTE })).toBe("restarted-recently");
    expect(reason({ lastAutoRestartAt: NOW - 11 * MINUTE })).toBe("restart");
  });

  test("the re-check finding starting, a new start time, another host or no row: nothing", () => {
    expect(reason({ recheck: { ...ROW, status: "starting" } })).toBe("changed");
    expect(reason({ recheck: { ...ROW, started_at: "2026-12-07T11:59:00Z" } })).toBe("changed");
    expect(reason({ recheck: { ...ROW, host_id: "h2" } })).toBe("changed");
    expect(reason({ recheck: { ...ROW, status: "exited" } })).toBe("changed");
    expect(reason({ recheck: null })).toBe("changed");
  });
});

test("server times without a zone are UTC", () => {
  expect(serverTime("2026-12-07T10:00:00")).toBe(Date.parse("2026-12-07T10:00:00Z"));
  expect(serverTime("2026-12-07T10:00:00.5+00:00")).toBe(Date.parse("2026-12-07T10:00:00.5Z"));
  expect(serverTime(null)).toBeNaN();
});

test("a 409 restart_conflict, and only that, is the server's clean decline", () => {
  expect(isRestartConflict(new ApiError(409, "http_409", RESTART_CONFLICT, RESTART_CONFLICT))).toBe(
    true,
  );
  expect(isRestartConflict(new ApiError(409, "http_409", "x", "host daemon is offline"))).toBe(
    false,
  );
  expect(isRestartConflict(new Error(RESTART_CONFLICT))).toBe(false);
});

describe("the device's memory", () => {
  afterEach(() => resetLostSessionRestartMemory());

  test("per session, pruned after a day, safe without storage", () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
    };
    rememberLostSessionRestart("old", NOW - 25 * 60 * MINUTE, storage);
    rememberLostSessionRestart("s1", NOW - 5 * MINUTE, storage);
    expect(lastLostSessionRestart("s1", NOW, storage)).toBe(NOW - 5 * MINUTE);
    expect(lastLostSessionRestart("s2", NOW, storage)).toBeNull();
    rememberLostSessionRestart("s2", NOW, storage);
    expect(Object.keys(JSON.parse(items.get(LOST_SESSION_RESTARTS_KEY) ?? "{}")).sort()).toEqual([
      "s1",
      "s2",
    ]);
    resetLostSessionRestartMemory();
    items.set(LOST_SESSION_RESTARTS_KEY, "not json");
    expect(lastLostSessionRestart("s1", NOW, storage)).toBeNull();
    expect(lastLostSessionRestart("s1", NOW, null)).toBeNull();
    expect(pruneLostSessionRestarts({ a: NOW - 2 * 24 * 60 * MINUTE, b: NOW }, NOW)).toEqual({
      b: NOW,
    });
  });

  test("a storage that refuses still keeps the ten minutes for this page", () => {
    const refusing = {
      getItem: (): string | null => {
        throw new Error("SecurityError");
      },
      setItem: (): void => {
        throw new Error("SecurityError");
      },
    };
    expect(lastLostSessionRestart("s1", NOW, refusing)).toBeNull();
    rememberLostSessionRestart("s1", NOW - 5 * MINUTE, refusing);
    expect(lastLostSessionRestart("s1", NOW, refusing)).toBe(NOW - 5 * MINUTE);
    expect(reason({ lastAutoRestartAt: lastLostSessionRestart("s1", NOW, refusing) })).toBe(
      "restarted-recently",
    );
    // And forgets it after a day, like storage.
    expect(lastLostSessionRestart("s1", NOW + 25 * 60 * MINUTE, refusing)).toBeNull();
  });
});
