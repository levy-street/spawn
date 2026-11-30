// @ts-nocheck -- focused browser API fakes; production code remains fully type-checked.
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import { fetchCarriedEndorsements } from "./carried-endorsements";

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

beforeEach(() => {
  jest.useFakeTimers();
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  globalThis.document.visibilityState = "visible";
  queryClient = new QueryClient({ defaultOptions: appQueryDefaults });
  queryClient.mount();
});

afterEach(() => {
  queryClient.unmount();
  queryClient.clear();
  onlineManager.setOnline(true);
  jest.useRealTimers();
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

  test("now: a failure ends the fetch at once, and the next attempt asks again", async () => {
    document.visibilityState = "hidden";
    const { state, listEdges } = network();
    await expect(fetchCarriedEndorsements(queryClient, accountId, listEdges)).rejects.toThrow(
      "Failed to fetch",
    );
    state.up = true;
    expect(await fetchCarriedEndorsements(queryClient, accountId, listEdges)).toEqual([
      { account_id: accountId, ...edge },
    ]);
    expect(state.requests).toBe(2);
  });

  test("now: the browser's offline word does not hold it back", async () => {
    onlineManager.setOnline(false);
    const { state, listEdges } = network();
    state.up = true;
    expect(await fetchCarriedEndorsements(queryClient, accountId, listEdges)).toEqual([
      { account_id: accountId, ...edge },
    ]);
    expect(state.requests).toBe(1);
  });

  test("attempts that ask together still share one request, and each asks afresh", async () => {
    const { state, listEdges } = network();
    state.up = true;
    const together = await Promise.all([
      fetchCarriedEndorsements(queryClient, accountId, listEdges),
      fetchCarriedEndorsements(queryClient, accountId, listEdges),
    ]);
    expect(together).toEqual([
      [{ account_id: accountId, ...edge }],
      [{ account_id: accountId, ...edge }],
    ]);
    expect(state.requests).toBe(1);
    await fetchCarriedEndorsements(queryClient, accountId, listEdges);
    expect(state.requests).toBe(2);
  });
});
