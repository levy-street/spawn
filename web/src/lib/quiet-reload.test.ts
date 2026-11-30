import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  askOwnsConnection,
  markReload,
  ownsConnection,
  QUIET_RELOAD_BEHIND_MS,
  QUIET_RELOAD_HIDDEN_MS,
  QUIET_RELOAD_LATE_MS,
  QUIET_RELOAD_OWNER_WAIT_MS,
  QUIET_RELOAD_SPREAD_MS,
  QuietReload,
  type QuietReloadDeps,
  type QuietReloadInput,
  quietReloadBlocker,
  RELOAD_LATCH_WINDOW_MS,
  reloadDidNotTake,
  type SessionStore,
} from "./quiet-reload";

const MINUTE = 60_000;
const BUILD = "client-build";

function memoryStorage(): SessionStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

/** Let a settled check's continuation run. */
async function flush() {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

async function advance(ms: number) {
  jest.advanceTimersByTime(ms);
  await flush();
}

type Server = "behind" | "current" | "fails";

/** One page under the scheduler, with everything it reads in reach. Unless
 *  told otherwise it is hidden from the start, idle, not latched, and its
 *  spread is half the most (`random` 0.5). */
function page(overrides: Omit<Partial<QuietReloadDeps>, "hidden"> & { hidden?: boolean } = {}) {
  const state = {
    hidden: overrides.hidden ?? true,
    busy: false,
    server: "behind" as Server,
    checks: 0,
    reloads: 0,
  };
  const { hidden: _hidden, ...deps } = overrides;
  const quiet = new QuietReload({
    buildId: BUILD,
    reloadDidNotTake: false,
    hidden: () => state.hidden,
    busy: () => state.busy,
    checkBehind: async () => {
      state.checks += 1;
      if (state.server === "fails") throw new Error("release check failed (503)");
      return state.server === "behind";
    },
    reload: () => {
      state.reloads += 1;
    },
    storage: memoryStorage(),
    random: () => 0.5,
    ...deps,
  });
  return {
    state,
    quiet,
    show() {
      state.hidden = false;
      quiet.visibilityChanged();
    },
    hide() {
      state.hidden = true;
      quiet.visibilityChanged();
    },
  };
}

const HALF_SPREAD = QUIET_RELOAD_SPREAD_MS / 2;

/** A page that has known it is behind for the full six hours, hidden all the
 *  while: the five-minute check that makes it consider a reload is next. */
async function wellBehind(overrides: Parameters<typeof page>[0] = {}) {
  const tab = page(overrides);
  tab.quiet.observe(true);
  await advance(QUIET_RELOAD_BEHIND_MS);
  return tab;
}

afterEach(() => {
  jest.useRealTimers();
});

describe("quietReloadBlocker", () => {
  const now = 100 * QUIET_RELOAD_BEHIND_MS;
  const all: QuietReloadInput = {
    now,
    behindSince: now - QUIET_RELOAD_BEHIND_MS,
    hiddenSince: now - QUIET_RELOAD_HIDDEN_MS,
    busy: false,
    reloadDidNotTake: false,
  };

  test("nothing stops it when every condition the page judges holds, from the exact bounds", () => {
    expect(quietReloadBlocker(all)).toBeNull();
  });

  test("each condition stops it by itself", () => {
    expect(quietReloadBlocker({ ...all, behindSince: null })).toBe("not_behind");
    expect(quietReloadBlocker({ ...all, behindSince: now - QUIET_RELOAD_BEHIND_MS + 1 })).toBe(
      "not_behind",
    );
    expect(quietReloadBlocker({ ...all, hiddenSince: null })).toBe("looked_at");
    expect(quietReloadBlocker({ ...all, hiddenSince: now - QUIET_RELOAD_HIDDEN_MS + 1 })).toBe(
      "looked_at",
    );
    expect(quietReloadBlocker({ ...all, busy: true })).toBe("busy");
    expect(quietReloadBlocker({ ...all, reloadDidNotTake: true })).toBe("reload_did_not_take");
  });

  test("a clock that went back since is not time behind or hidden", () => {
    expect(quietReloadBlocker({ ...all, behindSince: now + MINUTE })).toBe("not_behind");
    expect(quietReloadBlocker({ ...all, hiddenSince: now + MINUTE })).toBe("looked_at");
  });
});

describe("the reload latch", () => {
  test("a reload that came back on the same build within the window did not take", () => {
    const storage = memoryStorage();
    markReload(BUILD, 1_000, storage);
    expect(reloadDidNotTake(BUILD, 1_000 + RELOAD_LATCH_WINDOW_MS - 1, storage)).toBe(true);
    // A new build: the reload worked.
    expect(reloadDidNotTake("server-build", 1_000 + 1, storage)).toBe(false);
    // Long after: not this reload's doing.
    expect(reloadDidNotTake(BUILD, 1_000 + RELOAD_LATCH_WINDOW_MS, storage)).toBe(false);
  });

  test("no record, a damaged one or storage that throws reads as a reload that took", () => {
    const storage = memoryStorage();
    expect(reloadDidNotTake(BUILD, 0, storage)).toBe(false);
    storage.setItem("spawn.release.forcedReload", "{not json");
    expect(reloadDidNotTake(BUILD, 0, storage)).toBe(false);
    const throwing: SessionStore = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {},
    };
    expect(() => markReload(BUILD, 0, throwing)).not.toThrow();
    expect(reloadDidNotTake(BUILD, 0, throwing)).toBe(false);
    expect(reloadDidNotTake(BUILD, 0, null)).toBe(false);
  });

  test("it keeps the record the forced path has always written", () => {
    const storage = memoryStorage();
    markReload(BUILD, 42, storage);
    expect(JSON.parse(storage.values.get("spawn.release.forcedReload") ?? "")).toEqual({
      buildId: BUILD,
      at: 42,
    });
  });
});

describe("QuietReload", () => {
  test("with all six conditions it reloads exactly once, after its spread", async () => {
    jest.useFakeTimers();
    const tab = await wellBehind();
    tab.quiet.observe(true);
    await advance(HALF_SPREAD - 1);
    expect(tab.state.checks).toBe(0);
    expect(tab.state.reloads).toBe(0);
    await advance(1);
    expect(tab.state.checks).toBe(1);
    expect(tab.state.reloads).toBe(1);
    // The checks that go on until the page is gone start nothing more.
    for (let check = 0; check < 6; check++) {
      tab.quiet.observe(true);
      await advance(5 * MINUTE);
    }
    expect(tab.state.checks).toBe(1);
    expect(tab.state.reloads).toBe(1);
  });

  test("1: a page behind for less than six hours waits for the rest", async () => {
    jest.useFakeTimers();
    const tab = page();
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_BEHIND_MS - 5 * MINUTE);
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.checks).toBe(0);
    expect(tab.state.reloads).toBe(0);
    // Six hours and more: the next check starts it.
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.reloads).toBe(1);
  });

  test("2: a page a person is looking at, or looked at within five minutes, is not reloaded", async () => {
    jest.useFakeTimers();
    const tab = await wellBehind({ hidden: false });
    for (let check = 0; check < 3; check++) {
      tab.quiet.observe(true);
      await advance(QUIET_RELOAD_SPREAD_MS);
    }
    expect(tab.state.checks).toBe(0);
    tab.hide();
    await advance(QUIET_RELOAD_HIDDEN_MS - 1);
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.checks).toBe(0);
    expect(tab.state.reloads).toBe(0);
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.reloads).toBe(1);
  });

  test("3: something in flight holds it, whenever it is looked at", async () => {
    jest.useFakeTimers();
    let asked = 0;
    let answer: (behind: boolean) => void = () => {};
    const tab = await wellBehind({
      checkBehind: () => {
        asked += 1;
        return new Promise<boolean>((resolve) => {
          answer = resolve;
        });
      },
    });
    // Busy when the five-minute check comes.
    tab.state.busy = true;
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(asked).toBe(0);
    // Busy again by the end of the spread.
    tab.state.busy = false;
    tab.quiet.observe(true);
    tab.state.busy = true;
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(asked).toBe(0);
    // Busy by the time the fresh check answers.
    tab.state.busy = false;
    tab.quiet.observe(true);
    await advance(HALF_SPREAD);
    expect(asked).toBe(1);
    tab.state.busy = true;
    answer(true);
    await flush();
    expect(tab.state.reloads).toBe(0);
    // Idle at last: the next check goes on to reload.
    tab.state.busy = false;
    tab.quiet.observe(true);
    await advance(HALF_SPREAD);
    answer(true);
    await flush();
    expect(asked).toBe(2);
    expect(tab.state.reloads).toBe(1);
  });

  test("4: the fresh check must still say behind; one that fails or says current reloads nothing", async () => {
    jest.useFakeTimers();
    const failing = await wellBehind();
    failing.state.server = "fails";
    failing.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(failing.state.checks).toBe(1);
    expect(failing.state.reloads).toBe(0);
    // A check that fails says nothing either way: what the page knew stands.
    expect(failing.quiet.behindSince()).not.toBeNull();
    failing.state.server = "behind";
    failing.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(failing.state.reloads).toBe(1);

    const current = await wellBehind();
    current.state.server = "current";
    current.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(current.state.checks).toBe(1);
    expect(current.state.reloads).toBe(0);
    expect(current.quiet.behindSince()).toBeNull();
  });

  test("5: a page that came from a reload that did not take waits for the person", async () => {
    jest.useFakeTimers();
    const tab = await wellBehind({ reloadDidNotTake: true });
    for (let check = 0; check < 6; check++) {
      tab.quiet.observe(true);
      await advance(5 * MINUTE);
    }
    expect(tab.state.checks).toBe(0);
    expect(tab.state.reloads).toBe(0);
  });

  test("6: it waits a random part of five minutes first, so tabs do not reload together", async () => {
    jest.useFakeTimers();
    const early = await wellBehind({ random: () => 0.1 });
    const late = await wellBehind({ random: () => 0.9 });
    early.quiet.observe(true);
    late.quiet.observe(true);
    await advance(0.1 * QUIET_RELOAD_SPREAD_MS);
    expect(early.state.reloads).toBe(1);
    expect(late.state.reloads).toBe(0);
    await advance(0.8 * QUIET_RELOAD_SPREAD_MS - 1);
    expect(late.state.reloads).toBe(0);
    await advance(1);
    expect(late.state.reloads).toBe(1);
  });

  test("2: a page that reads as visible is looked at, even when nothing said it was shown", async () => {
    jest.useFakeTimers();
    const tab = await wellBehind();
    // Visible, and the scheduler was not told: it asks the page itself.
    tab.state.hidden = false;
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.checks).toBe(0);
    // Shown during the spread, again without a word.
    tab.state.hidden = true;
    tab.quiet.observe(true);
    tab.state.hidden = false;
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.checks).toBe(0);
    expect(tab.state.reloads).toBe(0);
  });

  test("a page that owns a host's connection waits 10 to 15 minutes, so the others reload first", async () => {
    jest.useFakeTimers();
    // The owner's luckiest draw against the others' unluckiest.
    const owner = page({ ownsConnection: () => true, random: () => 0 });
    const other = page({ random: () => 0.999 });
    for (const tab of [owner, other]) tab.quiet.observe(true);
    await advance(QUIET_RELOAD_BEHIND_MS);
    for (const tab of [owner, other]) tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(other.state.reloads).toBe(1);
    expect(owner.state.checks).toBe(0);
    await advance(QUIET_RELOAD_OWNER_WAIT_MS - QUIET_RELOAD_SPREAD_MS - 1);
    expect(owner.state.checks).toBe(0);
    await advance(1);
    expect(owner.state.reloads).toBe(1);
  });

  test("a page that comes to own a connection during its wait waits an owner's wait from then", async () => {
    jest.useFakeTimers();
    let owns = false;
    const tab = await wellBehind({ ownsConnection: () => owns });
    tab.quiet.observe(true);
    await advance(HALF_SPREAD - 1);
    // The owner before it reloaded, and the connection passed to this page.
    owns = true;
    await advance(1);
    expect(tab.state.checks).toBe(0);
    await advance(QUIET_RELOAD_OWNER_WAIT_MS + HALF_SPREAD - 1);
    expect(tab.state.checks).toBe(0);
    await advance(1);
    expect(tab.state.reloads).toBe(1);
  });

  test("becoming visible calls off a pending reload, in the spread or during the fresh check", async () => {
    jest.useFakeTimers();
    const tab = await wellBehind();
    tab.quiet.observe(true);
    await advance(HALF_SPREAD - 1);
    tab.show();
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.checks).toBe(0);
    // Hidden again: five more minutes before anything.
    tab.hide();
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.checks).toBe(0);

    let answer!: (behind: boolean) => void;
    const slow = await wellBehind({
      checkBehind: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    });
    slow.quiet.observe(true);
    await advance(HALF_SPREAD);
    slow.show();
    slow.hide();
    answer(true);
    await flush();
    expect(slow.state.reloads).toBe(0);
    expect(tab.state.reloads).toBe(0);
  });

  test("a check that finds the page current ends its time behind; the next one starts it again", async () => {
    jest.useFakeTimers();
    const tab = page();
    tab.quiet.observe(true);
    const first = tab.quiet.behindSince();
    expect(first).not.toBeNull();
    await advance(5 * 60 * MINUTE);
    tab.quiet.observe(false);
    expect(tab.quiet.behindSince()).toBeNull();
    await advance(2 * 60 * MINUTE);
    tab.quiet.observe(true);
    expect(tab.quiet.behindSince()).toBe(Date.now());
    await advance(QUIET_RELOAD_SPREAD_MS);
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.reloads).toBe(0);
  });

  test("what the page knew is kept for its own build only, and survives storage that fails", async () => {
    jest.useFakeTimers();
    const storage = memoryStorage();
    storage.setItem(
      "spawn.release.behindSince",
      JSON.stringify({ buildId: "an-older-build", since: Date.now() - QUIET_RELOAD_BEHIND_MS }),
    );
    const tab = page({ storage });
    expect(tab.quiet.behindSince()).toBeNull();
    tab.quiet.observe(true);
    expect(JSON.parse(storage.values.get("spawn.release.behindSince") ?? "")).toEqual({
      buildId: BUILD,
      since: Date.now(),
    });

    const refusing: SessionStore = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {},
    };
    for (const store of [refusing, null]) {
      const unstored = await wellBehind({ storage: store });
      expect(unstored.quiet.behindSince()).not.toBeNull();
      unstored.quiet.observe(true);
      await advance(QUIET_RELOAD_SPREAD_MS);
      expect(unstored.state.reloads).toBe(1);
    }
  });

  test("a page without a build of its own never reloads", async () => {
    jest.useFakeTimers();
    const tab = await wellBehind({ buildId: null });
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.quiet.behindSince()).toBeNull();
    expect(tab.state.checks).toBe(0);
  });

  test("a wait that ends long after it was due starts again, rather than acting on waking", async () => {
    jest.useFakeTimers();
    let skew = 0;
    const tab = await wellBehind({ now: () => Date.now() + skew });
    tab.quiet.observe(true);
    // Frozen in the background, or a machine asleep: the clock moved on and
    // the timer did not run.
    skew = QUIET_RELOAD_LATE_MS + MINUTE;
    await advance(HALF_SPREAD);
    expect(tab.state.checks).toBe(0);
    await advance(HALF_SPREAD);
    expect(tab.state.checks).toBe(1);
    expect(tab.state.reloads).toBe(1);
  });

  test("stopped, it does nothing more, even with a check already answering", async () => {
    jest.useFakeTimers();
    let answer!: (behind: boolean) => void;
    const tab = await wellBehind({
      checkBehind: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    });
    tab.quiet.observe(true);
    await advance(HALF_SPREAD);
    tab.quiet.stop();
    answer(true);
    await flush();
    tab.quiet.observe(true);
    await advance(QUIET_RELOAD_SPREAD_MS);
    expect(tab.state.reloads).toBe(0);
  });
});

test("the latch stops a second quiet reload on the same build, and only on it", async () => {
  jest.useFakeTimers();
  const storage = memoryStorage();
  // The page reloads quietly, recording the build it leaves, as reloadClient does.
  const before = await wellBehind({
    storage,
    reload: () => markReload(BUILD, Date.now(), storage),
  });
  before.quiet.observe(true);
  await advance(HALF_SPREAD);
  expect(before.state.checks).toBe(1);
  expect(storage.values.has("spawn.release.forcedReload")).toBe(true);

  // It came back on the same build: the reload did not take. What it knew
  // about being behind came back with it (session storage is the tab's).
  const after = page({
    storage,
    reloadDidNotTake: reloadDidNotTake(BUILD, Date.now(), storage),
  });
  expect(after.quiet.behindSince()).not.toBeNull();
  for (let check = 0; check < 6; check++) {
    after.quiet.observe(true);
    await advance(5 * MINUTE);
  }
  expect(after.state.checks).toBe(0);
  expect(after.state.reloads).toBe(0);

  // On a new build the latch does not match: the reload worked.
  expect(reloadDidNotTake("server-build", Date.now(), storage)).toBe(false);
});

test("a page owns a connection while any of its connections says so", () => {
  expect(ownsConnection()).toBe(false);
  let owner = false;
  const first = askOwnsConnection(() => false);
  const second = askOwnsConnection(() => owner);
  try {
    expect(ownsConnection()).toBe(false);
    owner = true;
    expect(ownsConnection()).toBe(true);
    second();
    expect(ownsConnection()).toBe(false);
  } finally {
    first();
    second();
  }
});
