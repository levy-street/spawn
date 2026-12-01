/**
 * The release watcher's tab-wide prompt, driven the way the component drives
 * it: subscribing starts the five-minute checks, and the prompt is read back
 * as the component renders it. Web unit tests run under bun with no DOM, so
 * the window, document, fetch and session storage it touches are put in
 * place below and put back after each test.
 */
import { afterEach, beforeEach, expect, jest, type Mock, spyOn, test } from "bun:test";
import { inFlight } from "@/lib/in-flight";
import {
  QUIET_RELOAD_BEHIND_MS,
  QUIET_RELOAD_OWNER_WAIT_MS,
  QUIET_RELOAD_SPREAD_MS,
} from "@/lib/quiet-reload";
import { releasePromptStore } from "./ReleaseWatcher";

const MINUTE = 60_000;
const CHECK_MS = 5 * MINUTE;

const page = {
  server: "server-build",
  fetches: 0,
  reloads: 0,
  fetchesAtReload: 0,
  storage: new Map<string, string>(),
};
const originals = new Map<string, PropertyDescriptor | undefined>();
let originalBuild: string | undefined;
let random: Mock<typeof Math.random>;
let unsubscribe: (() => void) | null = null;

function replace(key: string, value: unknown) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

beforeEach(() => {
  jest.useFakeTimers();
  page.server = "server-build";
  page.fetches = 0;
  page.reloads = 0;
  page.fetchesAtReload = 0;
  page.storage = new Map();
  originalBuild = process.env.NEXT_PUBLIC_SPAWN_BUILD_ID;
  process.env.NEXT_PUBLIC_SPAWN_BUILD_ID = "client-build";
  replace(
    "window",
    Object.assign(new EventTarget(), {
      setInterval: (callback: () => void, ms: number) => setInterval(callback, ms),
      clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
      sessionStorage: {
        getItem: (key: string) => page.storage.get(key) ?? null,
        setItem: (key: string, value: string) => page.storage.set(key, value),
        removeItem: (key: string) => page.storage.delete(key),
      },
      location: {
        reload: () => {
          page.reloads += 1;
          page.fetchesAtReload = page.fetches;
        },
      },
    }),
  );
  replace(
    "document",
    Object.assign(new EventTarget(), { visibilityState: "visible", querySelector: () => null }),
  );
  replace("fetch", async (input: string) => {
    expect(input).toBe("/api/release");
    page.fetches += 1;
    return { ok: true, status: 200, json: async () => ({ web: { build_id: page.server } }) };
  });
  // The longest spread: a page shown in it is shown before the reload.
  random = spyOn(Math, "random").mockReturnValue(0.99);
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = null;
  // Leave the tab-wide prompt as it was found.
  releasePromptStore.snooze();
  random.mockRestore();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  originals.clear();
  if (originalBuild === undefined) delete process.env.NEXT_PUBLIC_SPAWN_BUILD_ID;
  else process.env.NEXT_PUBLIC_SPAWN_BUILD_ID = originalBuild;
  jest.useRealTimers();
});

async function flush() {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

/** Let `ms` pass a minute at a time, as a page's timers would. */
async function pass(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    jest.advanceTimersByTime(Math.min(MINUTE, end - Date.now()));
    await flush();
  }
}

function setVisibility(state: "visible" | "hidden") {
  Object.assign(document, { visibilityState: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function watch() {
  unsubscribe = releasePromptStore.subscribe(() => {});
  await flush();
}

test("a visible page behind the release gets the prompt as before, and is never reloaded by itself", async () => {
  await watch();
  expect(page.fetches).toBe(1);
  expect(releasePromptStore.getSnapshot()).toBe("soft");
  // Later: quiet for thirty minutes, then asked again at the next check.
  releasePromptStore.snooze();
  expect(releasePromptStore.getSnapshot()).toBe("none");
  await pass(30 * MINUTE - 1);
  expect(releasePromptStore.getSnapshot()).toBe("none");
  await pass(CHECK_MS);
  expect(releasePromptStore.getSnapshot()).toBe("soft");
  // Well behind, for as long as anyone likes: a page a person can see is
  // asked, never reloaded.
  await pass(QUIET_RELOAD_BEHIND_MS + 2 * QUIET_RELOAD_SPREAD_MS);
  expect(page.reloads).toBe(0);
  // Current again: the prompt goes, as it always has.
  page.server = "client-build";
  await pass(CHECK_MS);
  expect(releasePromptStore.getSnapshot()).toBe("none");
});

test("a hidden page well behind reloads itself once, snoozed or not, and records the latch", async () => {
  expect(inFlight()).toBe(false);
  Object.assign(document, { visibilityState: "hidden" });
  await watch();
  releasePromptStore.snooze();
  await pass(QUIET_RELOAD_BEHIND_MS);
  expect(page.reloads).toBe(0);
  const checks = page.fetches;
  // The check at six hours starts the spread; a fresh check ends it.
  await pass(QUIET_RELOAD_SPREAD_MS);
  expect(page.reloads).toBe(1);
  expect(page.fetchesAtReload).toBe(checks + 1);
  expect(JSON.parse(page.storage.get("spawn.release.forcedReload") ?? "")).toMatchObject({
    buildId: "client-build",
  });
  await pass(QUIET_RELOAD_BEHIND_MS);
  expect(page.reloads).toBe(1);
});

test("a hidden page shown during its spread gets the prompt, not a reload", async () => {
  Object.assign(document, { visibilityState: "hidden" });
  await watch();
  releasePromptStore.snooze();
  await pass(QUIET_RELOAD_BEHIND_MS + MINUTE);
  const checks = page.fetches;
  setVisibility("visible");
  await flush();
  // Shown: the check it has always made on being shown, and the prompt.
  expect(page.fetches).toBe(checks + 1);
  expect(releasePromptStore.getSnapshot()).toBe("soft");
  await pass(QUIET_RELOAD_BEHIND_MS);
  expect(page.reloads).toBe(0);
});

test("a hidden page with something in flight is left alone", async () => {
  Object.assign(document, { visibilityState: "hidden" });
  Object.assign(document, { querySelector: () => ({}) });
  await watch();
  await pass(QUIET_RELOAD_BEHIND_MS + 2 * QUIET_RELOAD_SPREAD_MS);
  expect(page.reloads).toBe(0);
});

test("a page back from a reload that did not change its build does not reload itself again", async () => {
  // The latch as the reload left it, moments ago, from this same build.
  page.storage.set(
    "spawn.release.forcedReload",
    JSON.stringify({ buildId: "client-build", at: Date.now() }),
  );
  Object.assign(document, { visibilityState: "hidden" });
  await watch();
  await pass(QUIET_RELOAD_BEHIND_MS + QUIET_RELOAD_OWNER_WAIT_MS + 2 * QUIET_RELOAD_SPREAD_MS);
  expect(page.reloads).toBe(0);
});

test("a page shown while the service worker updates is not reloaded, and records no reload", async () => {
  let updated: () => void = () => {};
  let updates = 0;
  replace("navigator", {
    serviceWorker: {
      getRegistration: async () => ({
        update: () => {
          updates += 1;
          return new Promise<void>((resolve) => {
            updated = resolve;
          });
        },
      }),
    },
  });
  Object.assign(document, { visibilityState: "hidden" });
  await watch();
  await pass(QUIET_RELOAD_BEHIND_MS + QUIET_RELOAD_SPREAD_MS);
  // The reload has begun: it waits on the update, with no time limit.
  expect(updates).toBe(1);
  setVisibility("visible");
  updated();
  await flush();
  expect(page.reloads).toBe(0);
  expect(page.storage.has("spawn.release.forcedReload")).toBe(false);
  expect(releasePromptStore.getSnapshot()).toBe("soft");
});
