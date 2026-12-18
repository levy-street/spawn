import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  AGENT_UPDATE_DISMISSALS_KEY,
  agentUpdateDismissalsVersion,
  agentUpdateRunKey,
  dismissAgentUpdate,
  isAgentUpdateDismissed,
  MAX_DISMISSALS,
  resetAgentUpdateDismissalsForTests,
  subscribeAgentUpdateDismissals,
} from "./agent-update-dismissals";

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

let saved: PropertyDescriptor | undefined;
let store: MemoryStorage;

beforeEach(() => {
  saved = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  store = new MemoryStorage();
  Object.defineProperty(globalThis, "sessionStorage", {
    value: store,
    configurable: true,
    writable: true,
  });
  resetAgentUpdateDismissalsForTests();
});

afterEach(() => {
  if (saved) Object.defineProperty(globalThis, "sessionStorage", saved);
  else Reflect.deleteProperty(globalThis, "sessionStorage");
});

const RUN = agentUpdateRunKey("session-a", "2026-12-01T00:00:00Z");

test("a dismissal is for one run: the same session started again is a new run", () => {
  expect(isAgentUpdateDismissed(RUN)).toBe(false);
  dismissAgentUpdate(RUN);
  expect(isAgentUpdateDismissed(RUN)).toBe(true);
  expect(isAgentUpdateDismissed(agentUpdateRunKey("session-a", "2026-12-02T00:00:00Z"))).toBe(
    false,
  );
  expect(isAgentUpdateDismissed(agentUpdateRunKey("session-b", "2026-12-01T00:00:00Z"))).toBe(
    false,
  );
});

test("kept in the tab's sessionStorage, so a reload of the tab still has it", () => {
  dismissAgentUpdate(RUN);
  expect(JSON.parse(store.getItem(AGENT_UPDATE_DISMISSALS_KEY) ?? "[]")).toEqual([RUN]);
  // What a reloaded page finds: the stored list, no memory of its own.
  resetAgentUpdateDismissalsForTests();
  expect(isAgentUpdateDismissed(RUN)).toBe(true);
});

test("bounded: past the cap the oldest runs are dropped", () => {
  for (let i = 0; i < MAX_DISMISSALS + 5; i++) dismissAgentUpdate(agentUpdateRunKey(`s${i}`, "t"));
  const stored = JSON.parse(store.getItem(AGENT_UPDATE_DISMISSALS_KEY) ?? "[]") as string[];
  expect(stored).toHaveLength(MAX_DISMISSALS);
  expect(isAgentUpdateDismissed(agentUpdateRunKey("s0", "t"))).toBe(false);
  expect(isAgentUpdateDismissed(agentUpdateRunKey(`s${MAX_DISMISSALS + 4}`, "t"))).toBe(true);
  // Dismissing one again moves it to the newest end rather than repeating it.
  dismissAgentUpdate(agentUpdateRunKey("s10", "t"));
  const again = JSON.parse(store.getItem(AGENT_UPDATE_DISMISSALS_KEY) ?? "[]") as string[];
  expect(again).toHaveLength(MAX_DISMISSALS);
  expect(again.at(-1)).toBe(agentUpdateRunKey("s10", "t"));
});

test("where storage is refused or holds nonsense, the page's memory stands in", () => {
  store.setItem(AGENT_UPDATE_DISMISSALS_KEY, "not json");
  expect(isAgentUpdateDismissed(RUN)).toBe(false);
  store.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  store.getItem = () => {
    throw new Error("SecurityError");
  };
  dismissAgentUpdate(RUN);
  expect(isAgentUpdateDismissed(RUN)).toBe(true);
});

test("every listener hears a dismissal", () => {
  let heard = 0;
  const before = agentUpdateDismissalsVersion();
  const stop = subscribeAgentUpdateDismissals(() => heard++);
  dismissAgentUpdate(RUN);
  expect(heard).toBe(1);
  expect(agentUpdateDismissalsVersion()).not.toBe(before);
  stop();
  dismissAgentUpdate(RUN);
  expect(heard).toBe(1);
});

test("a refused write still counts while a stored list exists", () => {
  const other = agentUpdateRunKey("session-b", "2026-12-01T00:00:00Z");
  dismissAgentUpdate(other);
  store.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  dismissAgentUpdate(RUN);
  expect(isAgentUpdateDismissed(RUN)).toBe(true);
  expect(isAgentUpdateDismissed(other)).toBe(true);
});

test("the same instant in two spellings is one run", () => {
  expect(agentUpdateRunKey("session-a", "2026-12-01T00:00:00")).toBe(
    agentUpdateRunKey("session-a", "2026-12-01T00:00:00Z"),
  );
  dismissAgentUpdate(agentUpdateRunKey("session-a", "2026-12-01T00:00:00+00:00"));
  expect(isAgentUpdateDismissed(agentUpdateRunKey("session-a", "2026-12-01T00:00:00"))).toBe(true);
});
