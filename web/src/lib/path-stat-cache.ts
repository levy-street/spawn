/**
 * The host's answers about paths a terminal has asked after, so pointing at
 * output does not turn into a burst of requests.
 *
 * - One lookup per path: a second ask while the first is in flight shares it.
 * - At most `maxInFlight` lookups at once; more wait their turn, and when the
 *   queue is full the oldest waiter gets "cannot tell" rather than a slot.
 * - Answers live `ttlMs`; the cache holds at most `maxEntries`, oldest out first.
 * - "Cannot tell" (`ok: null`: no channel yet, a timeout) is never kept, so a
 *   path asked about before the host answered is asked again next time.
 *
 * The phone keeps the same rules (`mobile/src/components/terminal-ui/path-stat-cache.ts`).
 */

export interface PathAnswer<T> {
  /** What the host said is there; null when it said nothing usable. */
  stat: T | null;
  /** true: there; false: not openable (no link); null: cannot tell. */
  ok: boolean | null;
}

export interface PathStatCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxInFlight?: number;
  maxQueued?: number;
  now?: () => number;
}

interface Entry<T> {
  answer: Promise<PathAnswer<T>>;
  at: number;
}

export class PathStatCache<T> {
  readonly #lookup: (path: string) => Promise<PathAnswer<T>>;
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #maxInFlight: number;
  readonly #maxQueued: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry<T>>();
  readonly #queue: Array<{ run: () => void; drop: () => void }> = [];
  #running = 0;
  #generation = 0;

  constructor(
    lookup: (path: string) => Promise<PathAnswer<T>>,
    options: PathStatCacheOptions = {},
  ) {
    this.#lookup = lookup;
    this.#ttlMs = options.ttlMs ?? 30_000;
    this.#maxEntries = options.maxEntries ?? 500;
    this.#maxInFlight = options.maxInFlight ?? 4;
    this.#maxQueued = options.maxQueued ?? 64;
    this.#now = options.now ?? Date.now;
  }

  get(path: string): Promise<PathAnswer<T>> {
    const known = this.#entries.get(path);
    if (known && this.#now() - known.at < this.#ttlMs) return known.answer;
    if (known) this.#entries.delete(path);
    const generation = this.#generation;
    const answer = this.#schedule(path);
    const entry: Entry<T> = { answer, at: this.#now() };
    this.#entries.set(path, entry);
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    void answer.then((settled) => {
      // A "cannot tell" is asked again next time; a cleared cache keeps nothing.
      if (
        (settled.ok === null || generation !== this.#generation) &&
        this.#entries.get(path) === entry
      ) {
        this.#entries.delete(path);
      }
    });
    return answer;
  }

  /**
   * Counts `clear()` calls: an answer asked for under one generation and
   * settled under another is about a filesystem no longer in front of anyone.
   */
  get generation(): number {
    return this.#generation;
  }

  /**
   * Forgets everything: a different host is a different filesystem. Lookups
   * still waiting for a slot are dropped ("cannot tell") rather than run
   * against whatever host comes next; ones already running finish but are
   * not kept.
   */
  clear(): void {
    this.#generation++;
    this.#entries.clear();
    for (const waiter of this.#queue.splice(0)) waiter.drop();
  }

  #schedule(path: string): Promise<PathAnswer<T>> {
    return new Promise((resolve) => {
      const run = () => {
        this.#running++;
        this.#lookup(path)
          .catch((): PathAnswer<T> => ({ stat: null, ok: null }))
          .then((answer) => {
            this.#running--;
            this.#queue.shift()?.run();
            resolve(answer);
          });
      };
      if (this.#running < this.#maxInFlight) {
        run();
        return;
      }
      this.#queue.push({ run, drop: () => resolve({ stat: null, ok: null }) });
      // The oldest waiter is the row the pointer left longest ago.
      if (this.#queue.length > this.#maxQueued) this.#queue.shift()?.drop();
    });
  }
}
