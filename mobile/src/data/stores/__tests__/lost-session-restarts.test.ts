import {
  LOST_SESSION_RESTARTS_KEY,
  lastLostSessionRestart,
  rememberLostSessionRestart,
  resetLostSessionRestartsCache,
} from "@/data/stores/lost-session-restarts";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const MINUTE = 60_000;

describe("the phone's memory of its automatic restarts", () => {
  function memoryStorage(initial: Record<string, string> = {}) {
    const values = new Map(Object.entries(initial));
    return {
      values,
      getItem: jest.fn(async (key: string) => values.get(key) ?? null),
      setItem: jest.fn(async (key: string, next: string) => {
        values.set(key, next);
      }),
    };
  }

  beforeEach(() => resetLostSessionRestartsCache());
  afterAll(() => resetLostSessionRestartsCache());

  test("per session, read back after a relaunch, pruned after a day", async () => {
    const storage = memoryStorage({
      [LOST_SESSION_RESTARTS_KEY]: JSON.stringify({ old: NOW - 25 * 60 * MINUTE, s1: NOW }),
    });
    expect(await lastLostSessionRestart("s1", NOW, storage)).toBe(NOW);
    expect(await lastLostSessionRestart("old", NOW, storage)).toBeNull();
    rememberLostSessionRestart("s2", NOW, storage);
    expect(Object.keys(JSON.parse(storage.values.get(LOST_SESSION_RESTARTS_KEY) ?? "{}"))).toEqual([
      "s1",
      "s2",
    ]);
    resetLostSessionRestartsCache();
    expect(await lastLostSessionRestart("s2", NOW, storage)).toBe(NOW);
  });

  test("a storage that fails or holds nonsense remembers nothing, and no error", async () => {
    const broken = {
      getItem: jest.fn(async () => {
        throw new Error("unavailable");
      }),
      setItem: jest.fn(async () => {
        throw new Error("unavailable");
      }),
    };
    expect(await lastLostSessionRestart("s1", NOW, broken)).toBeNull();
    rememberLostSessionRestart("s1", NOW, broken);
    expect(await lastLostSessionRestart("s1", NOW, broken)).toBe(NOW);
    resetLostSessionRestartsCache();
    const nonsense = memoryStorage({ [LOST_SESSION_RESTARTS_KEY]: "not json" });
    expect(await lastLostSessionRestart("s1", NOW, nonsense)).toBeNull();
  });
});
