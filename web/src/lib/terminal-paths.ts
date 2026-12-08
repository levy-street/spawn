/**
 * Finds file paths in a line of terminal output, so a path a program printed
 * can be opened from the host's files, from whatever machine the terminal is
 * being watched on.
 *
 * Deliberately conservative: a terminal is full of slashes that are not paths
 * (dates, fractions, `and/or`), and a false link is worse than a missing one.
 * What counts:
 *
 * - absolute paths: `/home/x/a.ts`, `~/notes/todo.md`, `C:\Users\x\a.txt`
 * - explicitly relative paths: `./a`, `../b/c`
 * - relative paths with a separator whose last segment has an extension:
 *   `src/lib/paths.ts` (but not `and/or` or `24/7`)
 * - a bare file name only with a location suffix: `paths.ts:12`, `a.py:3:5`
 *
 * A trailing `:line` or `:line:col` (also `(line,col)`) is split off and kept.
 * Anything inside a URL is left to the URL linker.
 *
 * It runs on every row the pointer crosses, so it is a single linear pass
 * with no backtracking expressions: a long minified or base64 line must not
 * stall the terminal. Lines longer than `MAX_LINE` and tokens longer than
 * `MAX_TOKEN` are not scanned at all. The phone's terminal worker runs the
 * same scanner (`mobile/src/terminal/worker/worker-paths.js`); both are held
 * to `proto/terminal-paths-vectors.json`.
 */

import { isAbsolutePath, joinPath, normalizeAbsolutePath, type PathFlavor } from "@/lib/paths";

export interface TerminalPathMatch {
  /** Index of the first character of the link in the line (code units). */
  start: number;
  /** Index one past the last character of the link, location suffix included. */
  end: number;
  /** The path as printed, without its location suffix. */
  path: string;
  line?: number;
  column?: number;
}

/** A logical line longer than this is not scanned. */
export const MAX_LINE = 4096;
/** A run of path characters longer than this is not a path anyone printed to be read. */
export const MAX_TOKEN = 1024;

const SEPARATORS = new Set([..."'\"`<>()[]{}|;,*?"]);
const TRAILING = new Set([...".,:;!'\"$#>%"]);
const SPACE = /\s/u;

const isSeparator = (c: string) => SEPARATORS.has(c) || SPACE.test(c);
const isDigit = (c: string) => c >= "0" && c <= "9";
const isLetter = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
const isAlnum = (c: string) => isLetter(c) || isDigit(c);
const isWord = (c: string) => isAlnum(c) || c === "_";
const isSchemeChar = (c: string) => isAlnum(c) || c === "+" || c === "." || c === "-";
/** What a relative path's first segment, or a bare file name, is made of. */
const isNameChar = (c: string) => isWord(c) || c === "@" || c === "." || c === "+" || c === "-";
const isSlash = (c: string | undefined) => c === "/" || c === "\\";

/** Marks every index that lies inside a `scheme://…` URL. */
function urlMask(text: string): Uint8Array {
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

/** Where a candidate starting at `p` ends in a token ending at `tokenEnd`, or -1. */
function candidateEnd(text: string, p: number, tokenEnd: number): number {
  const c = text[p] ?? "";
  // A Windows drive path, to the end of the token.
  if (isLetter(c) && text[p + 1] === ":" && isSlash(text[p + 2])) return tokenEnd;
  // ~/, ./, ../ (and .\, ..\), or a bare / : at least one character after the slash.
  let q = p;
  if (c === "~") q++;
  else if (c === ".") q += text[p + 1] === "." ? 2 : 1;
  if (text[q] === "/" || (q > p && c === "." && text[q] === "\\")) {
    return q + 1 < tokenEnd ? tokenEnd : -1;
  }
  // A name run: a relative path (it reaches a separator) or a bare name with a location.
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

function trimTrailing(text: string, start: number, end: number): number {
  while (end > start && TRAILING.has(text[end - 1] ?? "")) end--;
  return end;
}

/** `(12)` or `(12,5)` (with spaces after the comma) right at `at`: its length, or 0. */
function parenLocationLength(text: string, at: number): number {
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

/** Splits a trailing `:line[:col]` or `(line[,col])` off `raw`. */
function splitLocation(raw: string): { path: string; line?: number; column?: number } {
  if (raw.endsWith(")")) {
    const open = raw.lastIndexOf("(");
    if (open > 0 && parenLocationLength(raw, open) === raw.length - open) {
      const [line, column] = raw
        .slice(open + 1, -1)
        .split(",")
        .map((part) => Number(part.trim()));
      return {
        path: raw.slice(0, open),
        ...(line !== undefined ? { line } : {}),
        ...(column !== undefined ? { column } : {}),
      };
    }
    return { path: raw };
  }
  const numberBefore = (end: number): number => {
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

function hasExtension(name: string): boolean {
  const dot = name.lastIndexOf(".");
  const length = name.length - dot - 1;
  if (dot < 0 || length < 1 || length > 10) return false;
  for (let i = dot + 1; i < name.length; i++) if (!isAlnum(name[i] ?? "")) return false;
  return true;
}

function isLikelyPath(path: string, hasLocation: boolean): boolean {
  if (path.length < 2) return false;
  if (isLetter(path[0] ?? "") && path[1] === ":" && isSlash(path[2])) return path.length > 3;
  if (/^(?:~|\.{1,2})[\\/]/u.test(path)) return path.length > 2;
  if (path.startsWith("/")) {
    // `/` alone, `//`, and single short words like `/s` or `/dev` flags are noise;
    // a real absolute path has a second segment or an extension.
    const body = path.slice(1);
    if (!body || body.startsWith("/")) return false;
    return body.includes("/") || hasExtension(body);
  }
  const segments = path.split(/[\\/]/u);
  const lastSegment = segments[segments.length - 1] ?? "";
  if (segments.length > 1) {
    // `and/or`, `24/7`, `1/2`: no extension on the last segment, so not ours.
    if (segments.every((segment) => /^\d+$/u.test(segment))) return false;
    return hasExtension(lastSegment) && !/^\d+\.\d+$/u.test(lastSegment);
  }
  // A bare name is a path only when a location says so, and isn't a version number.
  return hasLocation && hasExtension(lastSegment) && !/^[\d.]+$/u.test(lastSegment);
}

export function findTerminalPaths(text: string): TerminalPathMatch[] {
  if (text.length > MAX_LINE) return [];
  const inUrl = urlMask(text);
  const matches: TerminalPathMatch[] = [];
  let tokenStart = 0;
  while (tokenStart < text.length) {
    while (tokenStart < text.length && isSeparator(text[tokenStart] ?? "")) tokenStart++;
    let tokenEnd = tokenStart;
    while (tokenEnd < text.length && !isSeparator(text[tokenEnd] ?? "")) tokenEnd++;
    if (tokenEnd - tokenStart <= MAX_TOKEN) {
      let p = tokenStart;
      while (p < tokenEnd) {
        // A candidate starts a token, or follows something that cannot be part
        // of a name (`=` in `--out=dist/a.js`, `:` in `user@box:~/dir`).
        const previous = text[p - 1] ?? "";
        const startable = p === tokenStart || !(isNameChar(previous) || isSlash(previous));
        const end = startable && !inUrl[p] ? candidateEnd(text, p, tokenEnd) : -1;
        if (end < 0) {
          p++;
          continue;
        }
        let rawEnd = trimTrailing(text, p, end);
        if (rawEnd === end) rawEnd += parenLocationLength(text, end);
        const raw = text.slice(p, rawEnd);
        const located = splitLocation(raw);
        const path = located.path.slice(0, trimTrailing(located.path, 0, located.path.length));
        if (isLikelyPath(path, located.line !== undefined)) {
          matches.push({
            start: p,
            end: rawEnd,
            path,
            ...(located.line !== undefined ? { line: located.line } : {}),
            ...(located.column !== undefined ? { column: located.column } : {}),
          });
        }
        p = Math.max(end, rawEnd);
      }
    }
    tokenStart = tokenEnd;
  }
  return matches;
}

/** Windows names that are devices, not files, whatever the folder or extension. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(?:\..*)?$/iu;

/**
 * Resolves a printed path to an absolute host path: `~` against the host's
 * home, a relative one against the session's folder. Null when it cannot be
 * placed (no folder, or `~` with no home yet) or should never be asked about:
 * a network (UNC) path, a Windows device name, or a NUL byte.
 */
export function resolveTerminalPath(
  path: string,
  cwd: string | null | undefined,
  flavor: PathFlavor,
  home: string | null | undefined,
): string | null {
  if (path.includes("\0")) return null;
  let resolved: string;
  if (/^~(?:[\\/]|$)/u.test(path)) {
    if (!home) return null;
    const rest = path.slice(2);
    resolved = normalizeAbsolutePath(rest ? joinPath(home, rest, flavor) : home, flavor);
  } else if (/^[\\/]{2}/u.test(path)) {
    return null;
  } else if (isAbsolutePath(path, flavor)) {
    resolved = normalizeAbsolutePath(path, flavor);
  } else {
    if (!cwd) return null;
    resolved = normalizeAbsolutePath(joinPath(cwd, path, flavor), flavor);
  }
  if (/^[\\/]{2}/u.test(resolved)) return null;
  if (flavor === "windows" && resolved.split(/[\\/]/u).some((part) => WINDOWS_DEVICE.test(part))) {
    return null;
  }
  return resolved;
}
