import { describe, expect, test } from "bun:test";
import { sessionSocketEnabled } from "./session-socket-enabled";

const attachable = {
  wanted: true,
  sessionGone: false,
  connected: true,
  status: "running",
} as const;

describe("whether a terminal attaches to its session", () => {
  test("a session the server has answered is gone is never attached to (#189)", () => {
    expect(sessionSocketEnabled({ ...attachable, sessionGone: true })).toBe(false);
    // Whatever its row last said: a deleted session's row can still say running.
    for (const status of ["starting", "running", undefined] as const) {
      expect(sessionSocketEnabled({ ...attachable, sessionGone: true, status })).toBe(false);
    }
  });

  test("otherwise, as before: wanted, on a known connection, not exited or killed", () => {
    expect(sessionSocketEnabled(attachable)).toBe(true);
    expect(sessionSocketEnabled({ ...attachable, status: "starting" })).toBe(true);
    expect(sessionSocketEnabled({ ...attachable, status: undefined })).toBe(true);
    expect(sessionSocketEnabled({ ...attachable, wanted: false })).toBe(false);
    expect(sessionSocketEnabled({ ...attachable, connected: false })).toBe(false);
    expect(sessionSocketEnabled({ ...attachable, status: "exited" })).toBe(false);
    expect(sessionSocketEnabled({ ...attachable, status: "killed" })).toBe(false);
  });
});
