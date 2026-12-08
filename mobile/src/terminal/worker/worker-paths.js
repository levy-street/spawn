// biome-ignore-all lint: This source executes inside WKWebView, not the React Native runtime.
/**
 * File paths in terminal output, opened on the session's host by tapping
 * them. The scanner is the browser's `web/src/lib/terminal-paths.ts` as the
 * worker's plain script; `proto/terminal-paths-vectors.json` holds both to
 * the same answers. It is one linear pass with no backtracking expressions
 * and no lookbehind (a lookbehind is a syntax error on the oldest iOS this
 * runs on, and would take the whole worker down with it).
 *
 * The worker cannot see the host, so a tap only names the path under the
 * finger (`path-tap`); native checks it with the host and asks before
 * opening it. There is no hover on a phone, and a link that only exists
 * after a round trip to the host would not exist yet when the finger lands.
 */
(() => {
  "use strict";

  /** A logical line longer than this is not scanned. */
  const MAX_LINE = 4096;
  /** A run of path characters longer than this is not a path anyone printed to be read. */
  const MAX_TOKEN = 1024;
  /** Longest logical line (in rows) read around a tap. */
  const MAX_WRAPPED_ROWS = 16;
  /** Travel, in pixels, before a touch is a scroll rather than a tap. */
  const TAP_SLOP_PX = 6;
  /** Held longer than this, a touch is the system's long press (selection), not a tap. */
  const TAP_MAX_MS = 450;

  const SEPARATORS = new Set([..."'\"`<>()[]{}|;,*?"]);
  const TRAILING = new Set([...".,:;!'\"$#>%"]);
  const SPACE = /\s/u;

  const isSeparator = (c) => SEPARATORS.has(c) || SPACE.test(c);
  const isDigit = (c) => c >= "0" && c <= "9";
  const isLetter = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
  const isAlnum = (c) => isLetter(c) || isDigit(c);
  const isWord = (c) => isAlnum(c) || c === "_";
  const isSchemeChar = (c) => isAlnum(c) || c === "+" || c === "." || c === "-";
  const isNameChar = (c) => isWord(c) || c === "@" || c === "." || c === "+" || c === "-";
  const isSlash = (c) => c === "/" || c === "\\";

  function urlMask(text) {
    const mask = new Uint8Array(text.length);
    let from = 0;
    for (;;) {
      const at = text.indexOf("://", from);
      if (at < 0) break;
      from = at + 3;
      let start = at;
      while (start > 0 && isSchemeChar(text[start - 1] ?? "")) start--;
      while (start < at && !isLetter(text[start] ?? "")) start++;
      if (start === at || (start > 0 && isWord(text[start - 1] ?? ""))) continue;
      let end = at + 3;
      while (end < text.length && !SPACE.test(text[end] ?? "")) end++;
      mask.fill(1, start, end);
      from = end;
    }
    return mask;
  }

  function candidateEnd(text, p, tokenEnd) {
    const c = text[p] ?? "";
    if (isLetter(c) && text[p + 1] === ":" && isSlash(text[p + 2])) return tokenEnd;
    let q = p;
    if (c === "~") q++;
    else if (c === ".") q += text[p + 1] === "." ? 2 : 1;
    if (text[q] === "/" || (q > p && c === "." && text[q] === "\\")) {
      return q + 1 < tokenEnd ? tokenEnd : -1;
    }
    let r = p;
    while (r < tokenEnd && isNameChar(text[r] ?? "")) r++;
    if (r > p && isSlash(text[r]) && r + 1 < tokenEnd) return tokenEnd;
    if (r > p && c !== "." && text[r] === ":" && isDigit(text[r + 1] ?? "")) {
      const dot = text.lastIndexOf(".", r - 1);
      const extension = r - dot - 1;
      if (dot > p && extension >= 1 && extension <= 10) {
        for (let i = dot + 1; i < r; i++) if (!isAlnum(text[i] ?? "")) return -1;
        let end = r;
        while (text[end] === ":" && isDigit(text[end + 1] ?? "")) {
          end++;
          while (isDigit(text[end] ?? "")) end++;
        }
        return end;
      }
    }
    return -1;
  }

  function trimTrailing(text, start, end) {
    while (end > start && TRAILING.has(text[end - 1] ?? "")) end--;
    return end;
  }

  function parenLocationLength(text, at) {
    if (text[at] !== "(") return 0;
    let i = at + 1;
    const digits = i;
    while (isDigit(text[i] ?? "")) i++;
    if (i === digits) return 0;
    if (text[i] === ",") {
      i++;
      while (text[i] === " " || text[i] === "\t") i++;
      const more = i;
      while (isDigit(text[i] ?? "")) i++;
      if (i === more) return 0;
    }
    return text[i] === ")" ? i + 1 - at : 0;
  }

  function splitLocation(raw) {
    if (raw.endsWith(")")) {
      const open = raw.lastIndexOf("(");
      if (open > 0 && parenLocationLength(raw, open) === raw.length - open) {
        const parts = raw
          .slice(open + 1, -1)
          .split(",")
          .map((part) => Number(part.trim()));
        const located = { path: raw.slice(0, open) };
        if (parts[0] !== undefined) located.line = parts[0];
        if (parts[1] !== undefined) located.column = parts[1];
        return located;
      }
      return { path: raw };
    }
    const numberBefore = (end) => {
      let i = end;
      while (i > 0 && isDigit(raw[i - 1] ?? "")) i--;
      return i < end && i > 0 && raw[i - 1] === ":" ? i - 1 : -1;
    };
    const last = numberBefore(raw.length);
    if (last < 0) return { path: raw };
    const previous = numberBefore(last);
    if (previous >= 0) {
      return {
        path: raw.slice(0, previous),
        line: Number(raw.slice(previous + 1, last)),
        column: Number(raw.slice(last + 1)),
      };
    }
    return { path: raw.slice(0, last), line: Number(raw.slice(last + 1)) };
  }

  function hasExtension(name) {
    const dot = name.lastIndexOf(".");
    const length = name.length - dot - 1;
    if (dot < 0 || length < 1 || length > 10) return false;
    for (let i = dot + 1; i < name.length; i++) if (!isAlnum(name[i] ?? "")) return false;
    return true;
  }

  function isLikelyPath(path, hasLocation) {
    if (path.length < 2) return false;
    if (isLetter(path[0] ?? "") && path[1] === ":" && isSlash(path[2])) return path.length > 3;
    if (/^(?:~|\.{1,2})[\\/]/u.test(path)) return path.length > 2;
    if (path.startsWith("/")) {
      const body = path.slice(1);
      if (!body || body.startsWith("/")) return false;
      return body.includes("/") || hasExtension(body);
    }
    const segments = path.split(/[\\/]/u);
    const lastSegment = segments[segments.length - 1] ?? "";
    if (segments.length > 1) {
      if (segments.every((segment) => /^\d+$/u.test(segment))) return false;
      return hasExtension(lastSegment) && !/^\d+\.\d+$/u.test(lastSegment);
    }
    return hasLocation && hasExtension(lastSegment) && !/^[\d.]+$/u.test(lastSegment);
  }

  function findTerminalPaths(text) {
    if (text.length > MAX_LINE) return [];
    const inUrl = urlMask(text);
    const matches = [];
    let tokenStart = 0;
    while (tokenStart < text.length) {
      while (tokenStart < text.length && isSeparator(text[tokenStart] ?? "")) tokenStart++;
      let tokenEnd = tokenStart;
      while (tokenEnd < text.length && !isSeparator(text[tokenEnd] ?? "")) tokenEnd++;
      if (tokenEnd - tokenStart <= MAX_TOKEN) {
        let p = tokenStart;
        while (p < tokenEnd) {
          const previous = text[p - 1] ?? "";
          const startable = p === tokenStart || !(isNameChar(previous) || isSlash(previous));
          const end = startable && !inUrl[p] ? candidateEnd(text, p, tokenEnd) : -1;
          if (end < 0) {
            p++;
            continue;
          }
          let rawEnd = trimTrailing(text, p, end);
          if (rawEnd === end) rawEnd += parenLocationLength(text, end);
          const located = splitLocation(text.slice(p, rawEnd));
          const path = located.path.slice(0, trimTrailing(located.path, 0, located.path.length));
          if (isLikelyPath(path, located.line !== undefined)) {
            const match = { start: p, end: rawEnd, path };
            if (located.line !== undefined) match.line = located.line;
            if (located.column !== undefined) match.column = located.column;
            matches.push(match);
          }
          p = Math.max(end, rawEnd);
        }
      }
      tokenStart = tokenEnd;
    }
    return matches;
  }

  /** The logical line around buffer row `y` (1-based), soft wraps joined, with each code unit's cell. */
  function readLogicalLine(term, y) {
    const buffer = term.buffer.active;
    let first = y - 1;
    while (first > 0 && y - 1 - first < MAX_WRAPPED_ROWS && buffer.getLine(first)?.isWrapped) {
      first--;
    }
    let last = y - 1;
    while (last - first < MAX_WRAPPED_ROWS && buffer.getLine(last + 1)?.isWrapped) last++;
    let text = "";
    const cells = [];
    const cell = buffer.getNullCell();
    for (let row = first; row <= last; row++) {
      const line = buffer.getLine(row);
      if (!line) break;
      for (let x = 0; x < line.length; x++) {
        line.getCell(x, cell);
        if (cell.getWidth() === 0) continue;
        const chars = cell.getChars() || " ";
        for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: row + 1 });
        text += chars;
      }
      if (text.length > MAX_LINE) return null;
    }
    return { text, cells };
  }

  /** The printed path covering cell (x, y), both 1-based in the buffer, or null. */
  function pathAtCell(term, x, y) {
    const line = readLogicalLine(term, y);
    if (!line) return null;
    const at = (cell) => cell.y < y || (cell.y === y && cell.x <= x);
    for (const match of findTerminalPaths(line.text)) {
      const start = line.cells[match.start];
      const end = line.cells[match.end - 1];
      if (start && end && at(start) && (end.y > y || (end.y === y && end.x >= x))) {
        return match.path;
      }
    }
    return null;
  }

  /** The buffer cell (1-based) under a point on screen, or null off the grid. */
  function cellAtPoint(term, clientX, clientY) {
    const screen = term.element?.querySelector(".xterm-screen");
    if (!screen || !term.cols || !term.rows) return null;
    const rect = screen.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const column = Math.floor(((clientX - rect.left) / rect.width) * term.cols);
    const row = Math.floor(((clientY - rect.top) / rect.height) * term.rows);
    if (column < 0 || column >= term.cols || row < 0 || row >= term.rows) return null;
    return { x: column + 1, y: term.buffer.active.viewportY + row + 1 };
  }

  function hasSelection(term) {
    if (term.hasSelection?.()) return true;
    const selection = globalThis.getSelection?.();
    return Boolean(selection && !selection.isCollapsed && selection.toString());
  }

  /**
   * Calls `onTap(path)` for a tap on a printed path: one finger, down and up
   * within `TAP_SLOP_PX` and `TAP_MAX_MS`, nothing selected after it. Every
   * other touch (a scroll, a long press, a selection handle) is not a tap.
   * The tap still reaches the terminal as before; this only listens.
   */
  function installPathTaps(container, term, onTap) {
    let down = null;
    container.addEventListener(
      "touchstart",
      (event) => {
        down =
          event.touches.length === 1
            ? { x: event.touches[0].clientX, y: event.touches[0].clientY, at: event.timeStamp }
            : null;
      },
      { capture: true, passive: true },
    );
    container.addEventListener(
      "touchmove",
      (event) => {
        if (!down) return;
        const touch = event.touches[0];
        if (
          event.touches.length !== 1 ||
          !touch ||
          Math.abs(touch.clientX - down.x) > TAP_SLOP_PX ||
          Math.abs(touch.clientY - down.y) > TAP_SLOP_PX
        ) {
          down = null;
        }
      },
      { capture: true, passive: true },
    );
    container.addEventListener("touchcancel", () => (down = null), {
      capture: true,
      passive: true,
    });
    container.addEventListener(
      "touchend",
      (event) => {
        const tap = down;
        down = null;
        if (!tap || event.touches.length !== 0 || event.timeStamp - tap.at > TAP_MAX_MS) return;
        // After the terminal has had the touch: a tap that left a selection was not ours.
        setTimeout(() => {
          if (hasSelection(term)) return;
          const cell = cellAtPoint(term, tap.x, tap.y);
          const path = cell ? pathAtCell(term, cell.x, cell.y) : null;
          if (path) onTap(path);
        }, 0);
      },
      { capture: true, passive: true },
    );
  }

  globalThis.spawnTerminalPaths = { findTerminalPaths, pathAtCell, installPathTaps };
})();
