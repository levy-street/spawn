import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TERMINAL_PATH_TAPS } from "@/terminal/transport/bridge";
import { TERMINAL_WORKER_HTML } from "@/terminal/worker/worker-html";
// The same cases the browser's terminal is held to (web/src/lib/terminal-paths.ts).
import vectors from "../../../../../proto/terminal-paths-vectors.json";

interface Match {
  start: number;
  end: number;
  path: string;
  line?: number;
  column?: number;
}

type Listener = (event: unknown) => void;

interface FakeTerm {
  cols: number;
  rows: number;
  element: { querySelector(selector: string): { getBoundingClientRect(): DOMRect } | null };
  buffer: { active: unknown };
  hasSelection(): boolean;
}

interface TerminalPaths {
  findTerminalPaths(text: string): Match[];
  pathAtCell(term: FakeTerm, x: number, y: number): string | null;
  installPathTaps(
    container: { addEventListener(type: string, listener: Listener): void },
    term: FakeTerm,
    onTap: (path: string) => void,
  ): void;
}

const source = readFileSync(resolve(__dirname, "../worker-paths.js"), "utf8");

function load(): TerminalPaths {
  const root = globalThis as unknown as { spawnTerminalPaths?: TerminalPaths };
  delete root.spawnTerminalPaths;
  new Function(source)();
  const loaded = root.spawnTerminalPaths;
  if (!loaded) throw new Error("worker-paths.js did not install itself");
  return loaded;
}

/** A terminal `cols` wide showing `rows` (each a full row; a row starting with "\u0001" is a soft wrap). */
function fakeTerm(lines: string[], cols = 40): FakeTerm {
  const rows = lines.map((raw) => ({
    wrapped: raw.startsWith("\u0001"),
    text: raw.replace("\u0001", ""),
  }));
  const cell = {
    chars: "",
    getWidth: () => 1,
    getChars() {
      return this.chars;
    },
  };
  const line = (index: number) => {
    const row = rows[index];
    if (!row) return undefined;
    return {
      length: cols,
      isWrapped: row.wrapped,
      getCell(x: number, target: typeof cell) {
        target.chars = row.text[x] ?? "";
        return target;
      },
    };
  };
  return {
    cols,
    rows: rows.length,
    // One pixel per cell, so a point is its cell.
    element: {
      querySelector: () => ({
        getBoundingClientRect: () =>
          ({ left: 0, top: 0, width: cols, height: rows.length }) as DOMRect,
      }),
    },
    buffer: { active: { viewportY: 0, getLine: line, getNullCell: () => cell } },
    hasSelection: () => false,
  };
}

describe("worker paths", () => {
  const paths = load();

  test.each(vectors.cases)("$text", ({ text, matches }) => {
    expect(paths.findTerminalPaths(text)).toEqual(matches);
  });

  test("is bundled into the worker ahead of the runtime that uses it", () => {
    const at = TERMINAL_WORKER_HTML.indexOf("globalThis.spawnTerminalPaths = {");
    const used = TERMINAL_WORKER_HTML.indexOf("globalThis.spawnTerminalPaths?.installPathTaps");
    expect(at).toBeGreaterThan(-1);
    expect(used).toBeGreaterThan(at);
    // A lookbehind is a syntax error on the oldest supported iOS and would kill the worker.
    expect(source).not.toMatch(/\(\?<[=!]/u);
  });

  test("the tap is installed only when init asks for it, and native does not yet", () => {
    const used = TERMINAL_WORKER_HTML.indexOf("globalThis.spawnTerminalPaths?.installPathTaps");
    const gate = TERMINAL_WORKER_HTML.lastIndexOf("if (message.pathTaps === true) {", used);
    expect(gate).toBeGreaterThan(-1);
    expect(TERMINAL_WORKER_HTML.slice(gate, used)).not.toContain("}");
    // Off until it has been run on a real phone.
    expect(TERMINAL_PATH_TAPS).toBe(false);
  });

  test("long lines are skipped or scanned in linear time", () => {
    const slowest = (text: string) => {
      let worst = 0;
      for (let run = 0; run < 5; run++) {
        const started = performance.now();
        paths.findTerminalPaths(text);
        worst = Math.max(worst, performance.now() - started);
      }
      return worst;
    };
    expect(paths.findTerminalPaths(`/home/user/a.ts ${"x".repeat(5000)}`)).toEqual([]);
    expect(slowest("x.aaaaaaaaaa".repeat(420))).toBeLessThan(5);
    for (const line of ["a".repeat(4096), "x.aaaaaaaaaa".repeat(341), "a:".repeat(2048)]) {
      expect(slowest(line)).toBeLessThan(25);
    }
  });

  test("names the path under a cell, across a soft wrap", () => {
    const term = fakeTerm(["see /home/user/pro", "\u0001ject/notes.md now", "and/or"], 18);
    expect(paths.pathAtCell(term, 5, 1)).toBe("/home/user/project/notes.md");
    expect(paths.pathAtCell(term, 3, 2)).toBe("/home/user/project/notes.md");
    expect(paths.pathAtCell(term, 2, 1)).toBeNull();
    expect(paths.pathAtCell(term, 16, 2)).toBeNull();
    expect(paths.pathAtCell(term, 2, 3)).toBeNull();
  });

  describe("taps", () => {
    function harness(term = fakeTerm(["open ./notes.md please"])) {
      const listeners = new Map<string, Listener>();
      const tapped: string[] = [];
      paths.installPathTaps(
        { addEventListener: (type, listener) => listeners.set(type, listener) },
        term,
        (path) => tapped.push(path),
      );
      const touch = (type: string, x: number, y: number, at: number, fingers = 1) =>
        listeners.get(type)?.({
          touches:
            type === "touchend"
              ? []
              : Array.from({ length: fingers }, () => ({ clientX: x, clientY: y })),
          timeStamp: at,
        });
      return { tapped, touch, term };
    }
    const settle = () => new Promise((done) => setTimeout(done, 0));

    test("a still, short tap on a path names it", async () => {
      const { tapped, touch } = harness();
      touch("touchstart", 7.5, 0.5, 0);
      touch("touchend", 7.5, 0.5, 120);
      await settle();
      expect(tapped).toEqual(["./notes.md"]);
    });

    test("a tap beside a path, a scroll, a long press, two fingers or a selection names nothing", async () => {
      const { tapped, touch, term } = harness();
      touch("touchstart", 1.5, 0.5, 0);
      touch("touchend", 1.5, 0.5, 100);
      touch("touchstart", 7.5, 0.5, 1_000);
      touch("touchmove", 7.5, 20, 1_050);
      touch("touchend", 7.5, 20, 1_100);
      touch("touchstart", 7.5, 0.5, 2_000);
      touch("touchend", 7.5, 0.5, 2_900);
      touch("touchstart", 7.5, 0.5, 3_000, 2);
      touch("touchend", 7.5, 0.5, 3_050);
      term.hasSelection = () => true;
      touch("touchstart", 7.5, 0.5, 4_000);
      touch("touchend", 7.5, 0.5, 4_050);
      await settle();
      expect(tapped).toEqual([]);
    });
  });
});
