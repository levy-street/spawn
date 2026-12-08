import type { IBufferLine, IDisposable, ILink, Terminal as XTerm } from "@xterm/xterm";
import { findTerminalPaths, MAX_LINE, type TerminalPathMatch } from "@/lib/terminal-paths";

/** Longest logical line (in rows) scanned for paths; a wrapped wall of output stops here. */
const MAX_WRAPPED_ROWS = 16;

interface CellPosition {
  /** 1-based column, as xterm's link ranges want it. */
  x: number;
  /** 1-based buffer row. */
  y: number;
}

/**
 * Reads the logical line around buffer row `y` (1-based), joining soft-wrapped
 * rows, with the cell position of every code unit so a match in the string
 * maps back onto the screen even past wide characters. Null for a line too
 * long to scan (`MAX_LINE`), which is then not read past that point.
 */
function readLogicalLine(term: XTerm, y: number): { text: string; cells: CellPosition[] } | null {
  const buffer = term.buffer.active;
  let first = y - 1;
  while (first > 0 && y - 1 - first < MAX_WRAPPED_ROWS && buffer.getLine(first)?.isWrapped) first--;
  let last = y - 1;
  while (last - first < MAX_WRAPPED_ROWS && buffer.getLine(last + 1)?.isWrapped) last++;

  let text = "";
  const cells: CellPosition[] = [];
  const cell = buffer.getNullCell();
  for (let row = first; row <= last; row++) {
    const line: IBufferLine | undefined = buffer.getLine(row);
    if (!line) break;
    for (let x = 0; x < line.length; x++) {
      line.getCell(x, cell);
      if (cell.getWidth() === 0) continue; // the trailing half of a wide character
      const chars = cell.getChars() || " ";
      for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: row + 1 });
      text += chars;
    }
    if (text.length > MAX_LINE) return null;
  }
  return { text, cells };
}

export interface PathLinkTarget extends TerminalPathMatch {
  /** The text as it appears on screen, location suffix included. */
  text: string;
  /** The absolute host path the printed one resolved to. */
  resolved: string;
}

/**
 * Whether a click on a path link is a request to open it: the main button,
 * with ⌘ on a Mac keyboard or Ctrl elsewhere, and no text selected. A plain
 * click is the terminal's (focusing it, placing a selection, a program's own
 * mouse handling), and a shell prompt's own folder is a path on every line;
 * a right-click, a middle-click and the end of a drag-select never open one.
 */
export function isOpenClick(
  event: Pick<MouseEvent, "button" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
  term: Pick<XTerm, "hasSelection">,
  appleModifiers: boolean,
): boolean {
  if (event.button !== 0 || term.hasSelection()) return false;
  if (event.altKey || event.shiftKey) return false;
  return appleModifiers ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** What the pointer says over a path link. */
export function openHint(appleModifiers: boolean): string {
  return appleModifiers ? "⌘-click to open" : "Ctrl+click to open";
}

/**
 * Underlines file paths in the terminal and hands one clicked as
 * `isOpenClick` describes to `onOpen`.
 *
 * `resolve` turns a printed path into an absolute host path (null: it cannot
 * be placed, so it is not a link). `exists` asks the host, and only paths it
 * confirms are underlined: a link that opens "no such file" is worse than
 * none. It may answer null (cannot tell), which links the path unchecked.
 */
export function registerPathLinks(
  term: XTerm,
  {
    resolve,
    exists,
    onOpen,
    appleModifiers,
  }: {
    resolve: (path: string) => Promise<string | null>;
    exists: (path: string) => Promise<boolean | null>;
    onOpen: (target: PathLinkTarget) => void;
    appleModifiers: boolean;
  },
): IDisposable {
  const hint = openHint(appleModifiers);
  const showHint = (shown: boolean) => {
    const element = term.element;
    if (!element) return;
    if (shown) element.title = hint;
    else if (element.title === hint) element.removeAttribute("title");
  };
  return term.registerLinkProvider({
    provideLinks(y, callback) {
      const line = readLogicalLine(term, y);
      if (!line) {
        callback(undefined);
        return;
      }
      const { text, cells } = line;
      const candidates = findTerminalPaths(text).flatMap((match) => {
        const start = cells[match.start];
        const end = cells[match.end - 1];
        // Only links that touch this row: xterm asks row by row.
        if (!start || !end || start.y > y || end.y < y) return [];
        return [{ match, start, end, shown: text.slice(match.start, match.end) }];
      });
      if (candidates.length === 0) {
        callback(undefined);
        return;
      }
      void Promise.all(
        candidates.map(async ({ match, start, end, shown }): Promise<ILink | null> => {
          const resolved = await resolve(match.path).catch(() => null);
          if (!resolved) return null;
          if ((await exists(resolved).catch(() => null)) === false) return null;
          return {
            range: { start, end },
            text: shown,
            decorations: { underline: true, pointerCursor: true },
            hover: () => showHint(true),
            leave: () => showHint(false),
            activate: (event) => {
              if (isOpenClick(event, term, appleModifiers)) {
                onOpen({ ...match, text: shown, resolved });
              }
            },
          };
        }),
      ).then((links) => {
        const found = links.filter((link): link is ILink => link !== null);
        callback(found.length ? found : undefined);
      });
    },
  });
}
