import AsyncStorage from "@react-native-async-storage/async-storage";

import {
  type LostSessionRestarts,
  pruneLostSessionRestarts,
} from "@/data/selectors/lost-session-restart";

/**
 * When this phone last restarted each session by itself, because its host had
 * lost it (`data/selectors/lost-session-restart.ts`): `{ [sessionId]: epoch
 * ms }`, kept a day. Per device, as the browser keeps its own in local storage.
 */
export const LOST_SESSION_RESTARTS_KEY = "spawn.lostSessionRestarts";

export interface LostSessionRestartStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

// Read once per launch; a write lands here at once, so a storage that fails
// still remembers for as long as the app runs.
let memory: LostSessionRestarts | null = null;

export function resetLostSessionRestartsCache(): void {
  memory = null;
}

function parse(encoded: string | null): LostSessionRestarts {
  try {
    const parsed: unknown = JSON.parse(encoded ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const numbers: LostSessionRestarts = {};
    for (const [id, at] of Object.entries(parsed)) if (typeof at === "number") numbers[id] = at;
    return numbers;
  } catch {
    return {};
  }
}

async function load(storage: LostSessionRestartStorage): Promise<LostSessionRestarts> {
  if (memory === null) {
    const stored = parse(await storage.getItem(LOST_SESSION_RESTARTS_KEY).catch(() => null));
    // A write made while the read was out wins over what it read.
    memory = { ...stored, ...(memory ?? {}) };
  }
  return memory;
}

/** When this phone last restarted `sessionId` by itself, or null. */
export async function lastLostSessionRestart(
  sessionId: string,
  now: number,
  storage: LostSessionRestartStorage = AsyncStorage,
): Promise<number | null> {
  return pruneLostSessionRestarts(await load(storage), now)[sessionId] ?? null;
}

/** Remembers an automatic restart of `sessionId` at `now`, pruning old ones. */
export function rememberLostSessionRestart(
  sessionId: string,
  now: number,
  storage: LostSessionRestartStorage = AsyncStorage,
): void {
  memory = { ...pruneLostSessionRestarts(memory ?? {}, now), [sessionId]: now };
  void storage.setItem(LOST_SESSION_RESTARTS_KEY, JSON.stringify(memory)).catch(() => undefined);
}
