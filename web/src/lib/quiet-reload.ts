/**
 * A page left open across releases reloads itself, with no prompt, when
 * nobody is looking and nothing can be lost (#186).
 *
 * Page code that has been open for days keeps running long after the fixes
 * that replaced it, and a tab that owns a host's shared connection makes every
 * other tab of its browser live with that code too. The release watcher asks a
 * person to reload once a release is out; this reloads a page nobody is
 * looking at. It is not a forced update, which only a protocol refusal is
 * (docs/RELEASE.md): it never takes the screen, never interrupts, and never
 * reloads a page a person can see. A page reloads itself only when all of
 * these hold at the moment it acts:
 *
 * 1. it has known for `QUIET_RELOAD_BEHIND_MS`, without a break, that the
 *    server's web build is not its own ("behind since", kept per page);
 * 2. it has been hidden for `QUIET_RELOAD_HIDDEN_MS` without a break;
 * 3. nothing of its own is in flight (`lib/in-flight.ts`);
 * 4. a release check made for this decision still says it is behind; a
 *    check that fails says nothing, and nothing happens;
 * 5. it is not itself the result of a reload that did not change its build
 *    (the reload latch below): then it waits for the person, who gets the
 *    release prompt when they look;
 * 6. it first waited a random part of `QUIET_RELOAD_SPREAD_MS`, and checks
 *    1 to 5 again after it, so the stale tabs of one browser, or everyone's
 *    after a release, do not reload in the same second.
 *
 * A page that owns a host's connection for its browser (`askOwnsConnection`)
 * relays every tab's channels on it, and its reload drops them all while
 * another tab takes the connection over. It counts as busy while any of them
 * has carried data lately (`SharedDaemonConnection`), and it waits
 * `QUIET_RELOAD_OWNER_WAIT_MS` more than the others, so the stale tabs that
 * own nothing usually reload first and the connection passes to a tab a
 * person is looking at or one already on the new code: one drop for the
 * others, not one per stale tab.
 */

/** How long a page must have known it is behind the server's web build. */
export const QUIET_RELOAD_BEHIND_MS = 6 * 60 * 60_000;
/** How long a page must have been hidden, without a break. */
export const QUIET_RELOAD_HIDDEN_MS = 5 * 60_000;
/** The most a page waits, at random, before it acts. */
export const QUIET_RELOAD_SPREAD_MS = 5 * 60_000;
/** What a page that owns a host's connection waits before its random part:
 *  10 to 15 minutes in all, where the others wait 0 to 5. */
export const QUIET_RELOAD_OWNER_WAIT_MS = 10 * 60_000;
/** A wait that ends this much later than it was due ran across a page frozen
 *  in the background or a machine asleep (Chrome runs a hidden page's timers
 *  at most a minute late): it is waited again from now, rather than acted on
 *  at the moment of waking, when a person may be about to look. */
export const QUIET_RELOAD_LATE_MS = 2 * 60_000;

/** The reload latch: how long after a reload this page may still be the
 *  result of it. */
export const RELOAD_LATCH_WINDOW_MS = 2 * 60_000;
// Named for the forced path, which kept it first; the name stays so nothing
// about that path changes.
const RELOAD_LATCH_KEY = "spawn.release.forcedReload";
const BEHIND_SINCE_KEY = "spawn.release.behindSince";

export type SessionStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const ownership = new Map<object, () => boolean>();

/** A host connection says, while asked, whether this page owns it for its
 *  browser; until the returned function is called. */
export function askOwnsConnection(question: () => boolean): () => void {
  const token = {};
  ownership.set(token, question);
  return () => {
    ownership.delete(token);
  };
}

/** Whether this page owns any host's connection for its browser. */
export function ownsConnection(): boolean {
  for (const question of ownership.values()) if (question()) return true;
  return false;
}

/** This page's session storage, or null where it cannot be used. */
export function pageSessionStorage(): SessionStore | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Whether this page has been reloaded by the release watcher and came back
 * running the same build.
 *
 * Every reload the watcher makes, for whatever reason (the forced update's
 * countdown, a person's Reload, a quiet reload), first records the build it
 * leaves (`markReload`). When the reload does not actually change the build
 * (a service worker still serving the old bundle, a cache that will not
 * budge, a deploy that has not finished), reloading again changes nothing
 * and takes anything in flight with it each time: the forced path's refusal
 * repeats on the next page's very first socket, and would reload it every
 * ten seconds forever.
 *
 * The build id is what makes this precise rather than a guess: it is the
 * identity of the bundle executing. If the reload worked it has changed, the
 * latch does not match, and a later reason is free to reload again. The same
 * id within the window means the reload demonstrably did not take, and doing
 * it again will not help: stop, and leave it to the person.
 */
export function reloadDidNotTake(
  buildId: string | null,
  now: number,
  storage: SessionStore | null,
): boolean {
  try {
    const raw = storage?.getItem(RELOAD_LATCH_KEY);
    if (!raw) return false;
    const record: unknown = JSON.parse(raw);
    if (typeof record !== "object" || record === null) return false;
    const { buildId: left, at } = record as { buildId?: unknown; at?: unknown };
    return (
      left === buildId &&
      typeof at === "number" &&
      Number.isFinite(at) &&
      now - at < RELOAD_LATCH_WINDOW_MS
    );
  } catch {
    return false;
  }
}

/** Record that this page is about to reload from `buildId`. */
export function markReload(
  buildId: string | null,
  now: number,
  storage: SessionStore | null,
): void {
  try {
    storage?.setItem(RELOAD_LATCH_KEY, JSON.stringify({ buildId, at: now }));
  } catch {
    // A privacy mode may deny storage. Without the latch the reload still
    // happens; it just cannot be counted.
  }
}

export type QuietReloadInput = {
  now: number;
  /** Since when this page has known, without a break, that it is behind the
   *  server's web build; null when it does not know so. */
  behindSince: number | null;
  /** Since when the page has been hidden; null while it is visible. */
  hiddenSince: number | null;
  /** Something of this page's own is under way (`lib/in-flight.ts`). */
  busy: boolean;
  /** This page came from a reload that did not change its build. */
  reloadDidNotTake: boolean;
};

export type QuietReloadBlocker = "not_behind" | "looked_at" | "busy" | "reload_did_not_take";

/** The first of the conditions a page judges by itself (1, 2, 3 and 5) that
 *  stops a quiet reload now, or null when none does. The fresh release check
 *  and the spread are the scheduler's (`QuietReload`). */
export function quietReloadBlocker({
  now,
  behindSince,
  hiddenSince,
  busy,
  reloadDidNotTake,
}: QuietReloadInput): QuietReloadBlocker | null {
  if (behindSince === null || now - behindSince < QUIET_RELOAD_BEHIND_MS) return "not_behind";
  if (hiddenSince === null || now - hiddenSince < QUIET_RELOAD_HIDDEN_MS) return "looked_at";
  if (busy) return "busy";
  if (reloadDidNotTake) return "reload_did_not_take";
  return null;
}

type BehindRecord = { buildId: string; since: number };

function parseBehind(raw: string | null): BehindRecord | null {
  if (!raw) return null;
  try {
    const record: unknown = JSON.parse(raw);
    if (typeof record !== "object" || record === null) return null;
    const { buildId, since } = record as { buildId?: unknown; since?: unknown };
    if (typeof buildId !== "string" || typeof since !== "number" || !Number.isFinite(since))
      return null;
    return { buildId, since };
  } catch {
    return null;
  }
}

export interface QuietReloadDeps {
  /** The build this page runs (`clientBuildId`); without one it never acts. */
  buildId: string | null;
  /** This page came from a reload that did not change its build, as the
   *  latch read when the page started. */
  reloadDidNotTake: boolean;
  /** Whether the page is hidden now. */
  hidden(): boolean;
  /** Whether anything of the page's own is under way (`inFlight`). */
  busy(): boolean;
  /** Whether the page owns a host's connection (`ownsConnection`): it then
   *  waits `QUIET_RELOAD_OWNER_WAIT_MS` more. */
  ownsConnection?: () => boolean;
  /** A release check made for this decision: whether the server's web build
   *  is not this page's. Rejects when it cannot tell. */
  checkBehind(): Promise<boolean>;
  /** The reload itself (`reloadClient`). */
  reload(): void;
  /** Where "behind since" is kept for the page; null keeps it in memory. */
  storage: SessionStore | null;
  now?: () => number;
  /** In [0, 1), as `Math.random`. */
  random?: () => number;
}

/**
 * The scheduler of one page's quiet reload. The release watcher tells it what
 * each release check found (`observe`) and when the page is shown or hidden
 * (`visibilityChanged`); it reloads the page at most once.
 */
export class QuietReload {
  private hiddenSince: number | null;
  private kept: BehindRecord | null = null;
  private storageFailed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dueAt = 0;
  private drawnAsOwner = false;
  private deciding = false;
  private done = false;

  constructor(private readonly deps: QuietReloadDeps) {
    // A page that starts hidden (opened in the background, or reloaded
    // there) has been hidden since it started.
    this.hiddenSince = deps.hidden() ? this.now() : null;
  }

  /** What a release check found: whether the page is behind the server. */
  observe(behind: boolean): void {
    this.record(behind);
    this.consider();
  }

  /** The page was shown or hidden. Shown, it is never reloaded by this path:
   *  a pending reload is called off, and the person gets the release prompt. */
  visibilityChanged(): void {
    if (!this.deps.hidden()) {
      this.hiddenSince = null;
      this.cancel();
      return;
    }
    this.hiddenSince ??= this.now();
  }

  /** No more reloads from this scheduler. */
  stop(): void {
    this.done = true;
    this.cancel();
  }

  /** Since when the page has known it is behind, for its build; or null. */
  behindSince(): number | null {
    const buildId = this.deps.buildId;
    if (!buildId) return null;
    const record = this.read();
    return record?.buildId === buildId ? record.since : null;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private ownsConnection(): boolean {
    return this.deps.ownsConnection?.() ?? false;
  }

  private blocker(now: number): QuietReloadBlocker | null {
    return quietReloadBlocker({
      now,
      behindSince: this.behindSince(),
      // Asked as well as told: a page that reads as visible now is looked at,
      // whatever this scheduler last heard.
      hiddenSince: this.deps.hidden() ? this.hiddenSince : null,
      busy: this.deps.busy(),
      reloadDidNotTake: this.deps.reloadDidNotTake,
    });
  }

  /** Start the random wait, if every condition the page judges holds now. */
  private consider(): void {
    if (this.done || this.deciding || this.timer !== null) return;
    if (this.blocker(this.now()) !== null) return;
    this.drawnAsOwner = this.ownsConnection();
    const delay =
      (this.drawnAsOwner ? QUIET_RELOAD_OWNER_WAIT_MS : 0) +
      Math.floor((this.deps.random ?? Math.random)() * QUIET_RELOAD_SPREAD_MS);
    this.dueAt = this.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.decide();
    }, delay);
  }

  private async decide(): Promise<void> {
    if (this.done) return;
    const now = this.now();
    // Late, or the page has come to own a connection since its wait was
    // drawn (the owner before it reloaded): wait again, as it now must.
    if (now - this.dueAt > QUIET_RELOAD_LATE_MS || (!this.drawnAsOwner && this.ownsConnection())) {
      this.consider();
      return;
    }
    if (this.blocker(now) !== null) return;
    this.deciding = true;
    const behind = await this.deps.checkBehind().catch(() => null);
    this.deciding = false;
    if (this.done || behind === null) return;
    this.record(behind);
    // The check took time: the person may have looked, or begun something.
    if (!behind || this.blocker(this.now()) !== null) return;
    this.done = true;
    this.deps.reload();
  }

  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Behind: keep the moment it was first known, for this build. Not behind
   *  (current, or a server that names no build): forget it. */
  private record(behind: boolean): void {
    const buildId = this.deps.buildId;
    if (!behind || !buildId) {
      this.write(null);
      return;
    }
    if (this.behindSince() === null) this.write({ buildId, since: this.now() });
  }

  private read(): BehindRecord | null {
    const storage = this.deps.storage;
    if (!storage || this.storageFailed) return this.kept;
    try {
      return parseBehind(storage.getItem(BEHIND_SINCE_KEY));
    } catch {
      return this.kept;
    }
  }

  private write(record: BehindRecord | null): void {
    this.kept = record;
    const storage = this.deps.storage;
    if (!storage || this.storageFailed) return;
    try {
      if (record) storage.setItem(BEHIND_SINCE_KEY, JSON.stringify(record));
      else storage.removeItem(BEHIND_SINCE_KEY);
    } catch {
      // Storage refused it: memory keeps it for this page from now on. A
      // reload loses it, but a reload is what it is kept for.
      this.storageFailed = true;
    }
  }
}
