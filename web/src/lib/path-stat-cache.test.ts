import { describe, expect, test } from "bun:test";
import { type PathAnswer, PathStatCache } from "@/lib/path-stat-cache";

/** A lookup whose answers are released by hand, recording every path asked. */
function heldLookup() {
  const asked: string[] = [];
  const pending: Array<{ path: string; settle: (answer: PathAnswer<string>) => void }> = [];
  const lookup = (path: string) =>
    new Promise<PathAnswer<string>>((settle) => {
      asked.push(path);
      pending.push({ path, settle });
    });
  const release = (ok: boolean | null) => {
    const next = pending.shift();
    next?.settle({ stat: ok ? next.path : null, ok });
  };
  return { asked, pending, lookup, release };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("PathStatCache", () => {
  test("a path asked again while in flight shares the first lookup", async () => {
    const host = heldLookup();
    const cache = new PathStatCache(host.lookup);
    const first = cache.get("/a");
    const second = cache.get("/a");
    expect(host.asked).toEqual(["/a"]);
    host.release(true);
    expect(await first).toEqual({ stat: "/a", ok: true });
    expect(await second).toEqual({ stat: "/a", ok: true });
    await cache.get("/a");
    expect(host.asked).toEqual(["/a"]);
  });

  test("at most four lookups run at once; the rest wait their turn", async () => {
    const host = heldLookup();
    const cache = new PathStatCache(host.lookup, { maxInFlight: 4 });
    const answers = ["/1", "/2", "/3", "/4", "/5", "/6"].map((path) => cache.get(path));
    expect(host.asked).toEqual(["/1", "/2", "/3", "/4"]);
    host.release(true);
    await tick();
    expect(host.asked).toEqual(["/1", "/2", "/3", "/4", "/5"]);
    while (host.pending.length) {
      host.release(false);
      await tick();
    }
    expect((await Promise.all(answers)).map((answer) => answer.ok)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  test("a full queue answers its oldest waiter 'cannot tell' instead of growing", async () => {
    const host = heldLookup();
    const cache = new PathStatCache(host.lookup, { maxInFlight: 1, maxQueued: 2 });
    void cache.get("/running");
    const oldest = cache.get("/q1");
    void cache.get("/q2");
    void cache.get("/q3");
    expect(await oldest).toEqual({ stat: null, ok: null });
    expect(host.asked).toEqual(["/running"]);
  });

  test("'cannot tell' is not kept, so the path is asked again", async () => {
    const host = heldLookup();
    const cache = new PathStatCache(host.lookup);
    const first = cache.get("/a");
    host.release(null);
    expect((await first).ok).toBeNull();
    await tick();
    void cache.get("/a");
    expect(host.asked).toEqual(["/a", "/a"]);
  });

  test("answers expire, and the cache holds a bounded number of them", async () => {
    let now = 0;
    const host = heldLookup();
    const cache = new PathStatCache(host.lookup, { ttlMs: 100, maxEntries: 2, now: () => now });
    for (const path of ["/a", "/b", "/c"]) {
      const answer = cache.get(path);
      host.release(true);
      await answer;
    }
    // /a was pushed out by /c.
    void cache.get("/a");
    expect(host.asked).toEqual(["/a", "/b", "/c", "/a"]);
    host.release(true);
    await tick();
    now = 1_000;
    void cache.get("/c");
    expect(host.asked.at(-1)).toBe("/c");
  });

  test("clear forgets everything, including lookups still in flight", async () => {
    const host = heldLookup();
    const cache = new PathStatCache(host.lookup);
    const answer = cache.get("/a");
    cache.clear();
    host.release(true);
    await answer;
    await tick();
    void cache.get("/a");
    expect(host.asked).toEqual(["/a", "/a"]);
  });

  test("clear drops queued lookups, so none runs against the next host", async () => {
    const host = heldLookup();
    const cache = new PathStatCache(host.lookup, { maxInFlight: 1 });
    const running = cache.get("/running");
    const queued = cache.get("/queued");
    const generation = cache.generation;
    cache.clear();
    expect(cache.generation).not.toBe(generation);
    expect(await queued).toEqual({ stat: null, ok: null });
    host.release(true);
    await running;
    await tick();
    expect(host.asked).toEqual(["/running"]);
    // The freed slot goes to what is asked after the clear.
    void cache.get("/next");
    expect(host.asked).toEqual(["/running", "/next"]);
  });
});
