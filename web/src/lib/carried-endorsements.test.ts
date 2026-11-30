// @ts-nocheck -- focused browser API fakes; production code remains fully type-checked.
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import { CARRIED_ENDORSEMENTS_TIMEOUT_MS, fetchCarriedEndorsements } from "./carried-endorsements";

const accountId = "00000000-0000-4000-8000-0000000000aa";
const edge = {
  endorser_device_id: "endorser",
  endorser_public_key: "endorser-key",
  endorsed_device_id: "endorsed",
  endorsed_public_key: "endorsed-key",
  signature: "signature",
};
// The app's QueryClient defaults (lib/query.tsx).
const appQueryDefaults = {
  queries: { staleTime: 10_000, refetchOnWindowFocus: false, retry: 1 },
};

/** The fetch exactly as the host connection provider made it before #182. */
function previousFetch(queryClient: QueryClient, listEdges: () => Promise<unknown[]>) {
  return queryClient.fetchQuery({
    queryKey: ["account-endorsements", accountId],
    queryFn: listEdges,
    staleTime: 0,
  });
}

let queryClient: QueryClient;
// What each test replaces, put back exactly as it was: later files in the same
// run share these globals (#182: a bare stand-in `window` left here broke
// ws.test.ts, which reads `window.location`).
let before: {
  window: PropertyDescriptor | undefined;
  document: PropertyDescriptor | undefined;
  online: boolean;
};

beforeEach(() => {
  before = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    online: onlineManager.isOnline(),
  };
  jest.useFakeTimers();
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  globalThis.document.visibilityState = "visible";
  queryClient = new QueryClient({ defaultOptions: appQueryDefaults });
  queryClient.mount();
});

afterEach(() => {
  // Unmounting first takes React Query's focus and online listeners off the
  // stand-in window: its managers remove them from whatever `window` is then.
  queryClient.unmount();
  queryClient.clear();
  onlineManager.setOnline(before.online);
  jest.useRealTimers();
  for (const name of ["window", "document"] as const) {
    const descriptor = before[name];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

/** Whether a fetch has settled yet; a rejection is noted, never thrown. */
function watch(promise: Promise<unknown>) {
  const seen = { settled: false, value: undefined as unknown };
  promise.then(
    (value) => {
      seen.settled = true;
      seen.value = value;
    },
    (error) => {
      seen.settled = true;
      seen.value = error;
    },
  );
  return seen;
}

/** Let promise chains settle; the fake clock does not move. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((r) => setImmediate(r));
}

function show(): void {
  document.visibilityState = "visible";
  window.dispatchEvent(new Event("visibilitychange"));
}

/** A request that fails while the network is down and succeeds after. */
function network() {
  const state = { up: false, requests: 0 };
  const listEdges = async () => {
    state.requests += 1;
    if (!state.up) throw new TypeError("Failed to fetch");
    return [edge];
  };
  return { state, listEdges };
}

describe("the account endorsements an offer carries (#182)", () => {
  test("before: one failure in a hidden tab was a promise every later offer waited on", async () => {
    document.visibilityState = "hidden";
    const { state, listEdges } = network();
    const first = watch(previousFetch(queryClient, listEdges));
    await settle();
    state.up = true;
    // React Query's one retry comes due, finds the tab hidden, and waits.
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(first.settled).toBe(false);
    // Every later attempt, of every host, waits on that same fetch and makes
    // no request of its own, however long it waits.
    const later = [1, 2, 3].map(() => watch(previousFetch(queryClient, listEdges)));
    jest.advanceTimersByTime(600_000);
    await settle();
    expect([first, ...later].map((seen) => seen.settled)).toEqual([false, false, false, false]);
    expect(state.requests).toBe(1);
    // Showing the tab lets it go on (a reload starts afresh).
    show();
    await settle();
    expect([first, ...later].map((seen) => seen.value)).toEqual(Array(4).fill([edge]));
    expect(state.requests).toBe(2);
  });

  test("before: an attempt that began while the browser said it was offline waited too", async () => {
    onlineManager.setOnline(false);
    const { state, listEdges } = network();
    state.up = true;
    const seen = watch(previousFetch(queryClient, listEdges));
    await settle();
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(seen.settled).toBe(false);
    expect(state.requests).toBe(0);
  });

  // These watch the fetch rather than await it: the fake clock stands still,
  // so a fetch that waits would hang the file instead of failing the test.
  test("now: a failure ends the fetch at once, and the next attempt asks again", async () => {
    document.visibilityState = "hidden";
    const { state, listEdges } = network();
    const first = watch(fetchCarriedEndorsements(queryClient, accountId, listEdges));
    await settle();
    expect(first.settled).toBe(true);
    expect(first.value).toBeInstanceOf(TypeError);
    state.up = true;
    const next = watch(fetchCarriedEndorsements(queryClient, accountId, listEdges));
    await settle();
    expect(next.settled).toBe(true);
    expect(next.value).toEqual([{ account_id: accountId, ...edge }]);
    expect(state.requests).toBe(2);
  });

  test("now: the browser's offline word does not hold it back", async () => {
    onlineManager.setOnline(false);
    const { state, listEdges } = network();
    state.up = true;
    const seen = watch(fetchCarriedEndorsements(queryClient, accountId, listEdges));
    await settle();
    expect(seen.settled).toBe(true);
    expect(seen.value).toEqual([{ account_id: accountId, ...edge }]);
    expect(state.requests).toBe(1);
  });

  test("attempts that ask together still share one request, and each asks afresh", async () => {
    const { state, listEdges } = network();
    state.up = true;
    const together = [1, 2].map(() =>
      watch(fetchCarriedEndorsements(queryClient, accountId, listEdges)),
    );
    await settle();
    expect(together.map((seen) => seen.value)).toEqual([
      [{ account_id: accountId, ...edge }],
      [{ account_id: accountId, ...edge }],
    ]);
    expect(state.requests).toBe(1);
    const again = watch(fetchCarriedEndorsements(queryClient, accountId, listEdges));
    await settle();
    expect(again.settled).toBe(true);
    expect(state.requests).toBe(2);
  });

  test("now: a request that never settles holds no attempt past the limit", async () => {
    // The network is back, but the browser's pooled connection is dead and
    // the one request every host's attempt shares never answers.
    document.visibilityState = "hidden";
    let requests = 0;
    const listEdges = () => {
      requests += 1;
      return requests === 1 ? new Promise<never>(() => {}) : Promise.resolve([edge]);
    };
    const waiting = [1, 2, 3].map(() =>
      watch(fetchCarriedEndorsements(queryClient, accountId, listEdges)),
    );
    await settle();
    expect(requests).toBe(1);
    jest.advanceTimersByTime(CARRIED_ENDORSEMENTS_TIMEOUT_MS - 1);
    await settle();
    expect(waiting.map((seen) => seen.settled)).toEqual([false, false, false]);
    // At the limit all three fail, as any failure does: each offer goes
    // without the edges.
    jest.advanceTimersByTime(1);
    await settle();
    expect(waiting.map((seen) => seen.settled)).toEqual([true, true, true]);
    for (const seen of waiting) expect(seen.value).toBeInstanceOf(Error);
    // The next attempt makes a request of its own, which answers.
    const next = watch(fetchCarriedEndorsements(queryClient, accountId, listEdges));
    await settle();
    expect(requests).toBe(2);
    expect(next.value).toEqual([{ account_id: accountId, ...edge }]);
  });

  test.each([
    ["answers", (finish) => finish.resolve([edge])],
    ["fails", (finish) => finish.reject(new TypeError("Failed to fetch"))],
  ])("a request that %s in time is unaffected and leaves no timer behind", async (_, end) => {
    const finish = {};
    const listEdges = () =>
      new Promise((resolve, reject) => Object.assign(finish, { resolve, reject }));
    const seen = watch(fetchCarriedEndorsements(queryClient, accountId, listEdges));
    await settle();
    jest.advanceTimersByTime(CARRIED_ENDORSEMENTS_TIMEOUT_MS - 1);
    end(finish);
    await settle();
    expect(seen.settled).toBe(true);
    const settledAs = seen.value;
    if (settledAs instanceof Error) expect(settledAs.message).toBe("Failed to fetch");
    else expect(settledAs).toEqual([{ account_id: accountId, ...edge }]);
    // React Query's own timers go with its cache; nothing of ours is left.
    queryClient.clear();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(CARRIED_ENDORSEMENTS_TIMEOUT_MS);
    await settle();
    expect(seen.value).toBe(settledAs);
  });
});
