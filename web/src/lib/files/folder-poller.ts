/**
 * When the folders on screen are looked at again, on a host without fs.watch.
 *
 * - Never while the page is hidden: a hidden page asks nothing, so its host
 *   connection can fall quiet (a stale page reloads itself, and the connection
 *   is retired, only in a quiet moment). Shown again, the browser reads its
 *   folders at once (`use-directory-listings.ts`), and the looks start over.
 * - Every 10 s while the folder is live: a look found a change in the last
 *   minute, or the person used the browser in the last minute. Otherwise
 *   every 60 s, which leaves the connection quiet for long stretches.
 * - A browser that is mounted but not showing (one hidden by CSS) asks
 *   nothing either; it looks again at the slow cadence whether it shows yet.
 *
 * Framework-free; the clock is injected so tests own it.
 */

export const LIVE_POLL_MS = 10_000;
export const IDLE_POLL_MS = 60_000;
/** How long a change seen, or a person's use, keeps the folder live. */
export const LIVE_FOR_MS = 60_000;

export interface PollClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: PollClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The wait before the next look, or null for none while the page is hidden. */
export function nextPollDelay({
  hidden,
  showing,
  now,
  usedAt,
  changedAt,
}: {
  hidden: boolean;
  showing: boolean;
  now: number;
  usedAt: number;
  changedAt: number;
}): number | null {
  if (hidden) return null;
  if (!showing) return IDLE_POLL_MS;
  const live = now - usedAt < LIVE_FOR_MS || now - changedAt < LIVE_FOR_MS;
  return live ? LIVE_POLL_MS : IDLE_POLL_MS;
}

export interface FolderPoller {
  /** The person used the browser: the next look comes within 10 s. */
  noteUse(): void;
  /** The page was hidden or shown. */
  visibilityChanged(): void;
  stop(): void;
}

export function startFolderPoller({
  look,
  hidden,
  showing = () => true,
  clock = realClock,
}: {
  /** One look at every folder due. Resolves true when something changed. */
  look: () => Promise<boolean>;
  hidden: () => boolean;
  showing?: () => boolean;
  clock?: PollClock;
}): FolderPoller {
  let stopped = false;
  let looking = false;
  let timer: unknown = null;
  let dueAt = 0;
  // Being opened is using it.
  let usedAt = clock.now();
  let changedAt = Number.NEGATIVE_INFINITY;

  const clear = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };
  const schedule = () => {
    clear();
    if (stopped || looking) return;
    const now = clock.now();
    const delay = nextPollDelay({ hidden: hidden(), showing: showing(), now, usedAt, changedAt });
    if (delay === null) return;
    dueAt = now + delay;
    timer = clock.setTimeout(run, delay);
  };
  const run = async () => {
    timer = null;
    if (stopped) return;
    if (hidden()) return;
    if (!showing()) {
      schedule();
      return;
    }
    looking = true;
    try {
      if (await look()) changedAt = clock.now();
    } catch {
      // A missed look is taken again next time.
    } finally {
      looking = false;
      schedule();
    }
  };

  schedule();
  return {
    noteUse() {
      if (stopped) return;
      const now = clock.now();
      usedAt = now;
      // Waiting the slow minute: the next look comes at the live cadence.
      if (!looking && (timer === null || dueAt - now > LIVE_POLL_MS)) schedule();
    },
    visibilityChanged() {
      if (hidden()) clear();
      else if (timer === null) schedule();
    },
    stop() {
      stopped = true;
      clear();
    },
  };
}
