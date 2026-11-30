import { expect, test } from "bun:test";
import { CANNOT_OPEN_MESSAGE, REBUILDING_MESSAGE } from "./channel-watch";
import { hostLiveStatus } from "./host-live-status";
import { HOST_FULL_MESSAGE } from "./hostControl";

const dream = { name: "dream", status: "online" };

test("the server's offline wins: nothing to reconnect to", () => {
  expect(hostLiveStatus({ name: "pallete", status: "offline" }, { state: "connecting" })).toEqual({
    tone: "offline",
    label: "pallete is offline",
    problem: null,
    reconnecting: false,
  });
});

test("an online host is connected when this device's link is ready, or has none yet", () => {
  expect(hostLiveStatus(dream, { state: "ready" }).tone).toBe("active");
  expect(hostLiveStatus(dream, null).tone).toBe("active");
});

test("an online host this device has lost reads as reconnecting, and an error says why", () => {
  expect(hostLiveStatus(dream, { state: "connecting" })).toMatchObject({
    tone: "warning",
    label: "Reconnecting to dream…",
    reconnecting: true,
    problem: null,
  });
  expect(hostLiveStatus(dream, { state: "error", error: "Key mismatch" })).toMatchObject({
    tone: "warning",
    problem: "Key mismatch",
    reconnecting: true,
  });
});

test("a host whose connection is being replaced says why, as the phone's card does", () => {
  expect(hostLiveStatus(dream, { state: "connecting", rebuilding: true })).toEqual({
    tone: "warning",
    label: REBUILDING_MESSAGE,
    problem: REBUILDING_MESSAGE,
    reconnecting: true,
  });
  // A real error still wins, and a ready host is simply connected.
  expect(
    hostLiveStatus(dream, { state: "error", error: "Key mismatch", rebuilding: true }).problem,
  ).toBe("Key mismatch");
  expect(hostLiveStatus(dream, { state: "ready", rebuilding: true }).tone).toBe("active");
});

test("three replacements that did not work: the host's row says so, with Retry, even while it reads ready", () => {
  for (const state of ["ready", "open", "connecting"] as const) {
    expect(hostLiveStatus(dream, { state, cannotOpen: true, rebuilding: true })).toEqual({
      tone: "warning",
      label: CANNOT_OPEN_MESSAGE,
      problem: CANNOT_OPEN_MESSAGE,
      reconnecting: true,
    });
  }
  // The host's own word still comes first: offline, or an error to show.
  expect(
    hostLiveStatus(
      { name: "pallete", status: "offline" },
      { state: "connecting", cannotOpen: true },
    ).tone,
  ).toBe("offline");
  expect(
    hostLiveStatus(dream, { state: "error", error: "Key mismatch", cannotOpen: true }).problem,
  ).toBe("Key mismatch");
  // And without it, nothing changes.
  expect(hostLiveStatus(dream, { state: "ready" }).tone).toBe("active");
});

test("the sentence is the phone's, word for word", () => {
  expect(CANNOT_OPEN_MESSAGE).toBe(
    "SPAWN D can't open terminals on this host right now. It keeps trying.",
  );
});

test("a host with no room for another connection says so, with Retry, never as a refusal", () => {
  expect(hostLiveStatus(dream, { state: "connecting", error: HOST_FULL_MESSAGE })).toEqual({
    tone: "warning",
    label: HOST_FULL_MESSAGE,
    problem: HOST_FULL_MESSAGE,
    reconnecting: true,
  });
});
