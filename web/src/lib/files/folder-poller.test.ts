import { describe, expect, test } from "bun:test";

import { IDLE_POLL_MS, LIVE_POLL_MS, type PollClock, startFolderPoller } from "./folder-poller";

/** A clock the test owns: nothing global is replaced. */
function fakeClock() {
  let now = 1_000_000;
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: PollClock = {
    now: () => now,
    setTimeout: (run, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    clock,
    pending: () => [...timers.values()].map((timer) => timer.at - now),
    /** Moves the clock on, running each timer that falls due and what it awaits. */
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      }
      now = until;
    },
  };
}

function poller(options: { hidden?: () => boolean; showing?: () => boolean; changed?: boolean[] }) {
  const time = fakeClock();
  const looks: number[] = [];
  const answers = [...(options.changed ?? [])];
  const started = startFolderPoller({
    look: async () => {
      looks.push(time.clock.now());
      return answers.shift() ?? false;
    },
    hidden: options.hidden ?? (() => false),
    showing: options.showing,
    clock: time.clock,
  });
  const gaps = () => looks.map((at, i) => at - (i === 0 ? start : (looks[i - 1] as number)));
  const start = time.clock.now();
  return { time, looks, gaps, started };
}

describe("when the folders on screen are looked at again", () => {
  test("never while the page is hidden; shown again, the looks start over", async () => {
    let hidden = true;
    const { time, looks, started } = poller({ hidden: () => hidden });
    expect(time.pending()).toEqual([]);
    await time.advance(10 * IDLE_POLL_MS);
    expect(looks).toEqual([]);

    hidden = false;
    started.visibilityChanged();
    expect(time.pending()).toEqual([IDLE_POLL_MS]);
    hidden = true;
    started.visibilityChanged();
    expect(time.pending()).toEqual([]);
    started.stop();
  });

  test("every 10 s just after it opens, then every 60 s once nobody uses it", async () => {
    const { time, gaps, started } = poller({});
    await time.advance(3 * IDLE_POLL_MS);
    // Opened at 0: looks at 10, 20 … 60 s are live; after that a minute apart.
    expect(gaps().slice(0, 6)).toEqual(Array(6).fill(LIVE_POLL_MS));
    expect(gaps().slice(6)).toEqual([IDLE_POLL_MS, IDLE_POLL_MS]);
    started.stop();
  });

  test("a person using the browser brings the next look within 10 s, and keeps it so", async () => {
    const { time, looks, started } = poller({});
    await time.advance(2 * IDLE_POLL_MS);
    expect(time.pending()).toEqual([IDLE_POLL_MS]);
    const before = looks.length;
    started.noteUse();
    expect(time.pending()).toEqual([LIVE_POLL_MS]);
    await time.advance(LIVE_POLL_MS);
    expect(looks.length).toBe(before + 1);
    expect(time.pending()).toEqual([LIVE_POLL_MS]);
    started.stop();
  });

  test("a look that finds a change keeps the folder live for a minute", async () => {
    // Idle first, then one look finds something new.
    const { time, gaps, started } = poller({
      changed: [false, false, false, false, false, false, false, true],
    });
    await time.advance(4 * IDLE_POLL_MS);
    const seen = gaps();
    // Six live looks, an idle one, then the one that found a change …
    expect(seen.slice(6, 8)).toEqual([IDLE_POLL_MS, IDLE_POLL_MS]);
    // … after which they come every 10 s again, for a minute.
    expect(seen.slice(8, 14)).toEqual(Array(6).fill(LIVE_POLL_MS));
    started.stop();
  });

  test("a browser hidden by its page asks nothing, and checks again at the slow cadence", async () => {
    let showing = false;
    const { time, looks, started } = poller({ showing: () => showing });
    expect(time.pending()).toEqual([IDLE_POLL_MS]);
    await time.advance(3 * IDLE_POLL_MS);
    expect(looks).toEqual([]);
    showing = true;
    started.noteUse();
    await time.advance(LIVE_POLL_MS);
    expect(looks.length).toBe(1);
    started.stop();
  });

  test("stopped, nothing is left waiting", async () => {
    const { time, looks, started } = poller({});
    started.stop();
    expect(time.pending()).toEqual([]);
    await time.advance(IDLE_POLL_MS);
    expect(looks).toEqual([]);
  });
});
