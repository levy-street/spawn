import { detectOS, type PlatformOS } from "@/lib/platform";

/**
 * Who owns a chord: the shell inside the terminal, or the app around it.
 *
 * A terminal is a keyboard application running inside a keyboard application,
 * and on a Mac the two used to disagree about ⌥. Down there, ⌥←/⌥→ is how a
 * shell moves the cursor a word at a time. Up here, the grid bound bare
 * Alt+Arrow to pane focus on the document in the *capture* phase, so it took
 * those presses before the terminal could ever see them: moving back a word
 * moved the focus to the next pane instead, which is the one thing a person
 * doing it does not want.
 *
 * Windows and Linux have no such collision. There the word chord is
 * Ctrl+Arrow, Alt+Arrow is what Windows Terminal itself uses to move between
 * panes, and there is no ⌘ to reach for — the Windows key is taken by the OS
 * and never reaches the page. So this is a per-platform rule, not a universal
 * one:
 *
 *   macOS      ⌥+Arrow → shell    ⌃⌥ and ⌘⌥ +Arrow → app    Ctrl+Arrow → shell
 *   elsewhere  Alt+Arrow → app                              Ctrl+Arrow → shell
 *
 * On a Mac the bare ⌥+Arrow still moves the focus everywhere no terminal
 * wants it — the canvas, a file explorer pane — so the muscle memory survives;
 * ⌥ goes back to the shell only where a shell is listening. The chord that
 * always works is ⌃⌥, because ⌘⌥+Arrow is Chrome's and Safari's own tab
 * switcher and a page cannot reliably take it back. ⌘⌥ is accepted too: it is
 * what iTerm2 uses for the same job, and inside the desktop app — a window
 * with no tabs — nothing else wants it.
 *
 * Alt+1…9 stays the app's on every platform, terminal or not. The shell has a
 * real, universal binding for ⌥+Arrow and effectively none for ⌥+digit, and
 * reaching another workspace from inside a terminal — which is where the
 * keyboard nearly always is — is worth more than the digit argument it would
 * hand readline.
 */

/** The subset of a KeyboardEvent a chord is decided from. */
export interface Chord {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

export type GridShortcut =
  | { kind: "workspace"; position: number }
  | { kind: "focus"; forward: boolean };

/** Keyboards with a ⌘ beside the space bar, where ⌥ is the shell's word key. */
export function usesAppleModifiers(os: PlatformOS): boolean {
  return os === "macos" || os === "ios";
}

/** The same question of the live browser. SSR-safe; assumes not-Apple. */
export function detectAppleModifiers(): boolean {
  if (typeof navigator === "undefined") return false;
  return usesAppleModifiers(
    detectOS(navigator.platform, navigator.userAgent, navigator.maxTouchPoints),
  );
}

/**
 * Is this keystroke one a terminal — or any other text surface — is waiting
 * for? Read from the event's target rather than from the focused pane: a
 * press only reaches xterm when its helper textarea holds the focus, and that
 * is exactly what the target says.
 */
export function keystrokeBelongsToText(target: EventTarget | null): boolean {
  // `Element` is absent under the unit-test runner and on the server; a
  // keystroke there is nobody's, which is the honest answer either way.
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  if (target.closest(".xterm")) return true;
  const element = target as HTMLElement;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  return tag === "INPUT" || tag === "TEXTAREA";
}

/**
 * What the workspace grid should do with a press, or null to leave it alone.
 *
 * `textHasKey` is [`keystrokeBelongsToText`] of the event's target. It only
 * withholds the bare ⌥+Arrow chords on an Apple keyboard — the only ones a
 * shell also wants.
 */
export function gridShortcut(
  event: Chord,
  options: { apple: boolean; textHasKey: boolean },
): GridShortcut | null {
  if (!event.altKey || event.shiftKey) return null;
  // ⌃⌥ and ⌘⌥ are the Mac's app chords; both at once is nobody's. Elsewhere
  // Alt is the app's and Ctrl is the shell's, so neither may be held.
  if (options.apple ? event.ctrlKey && event.metaKey : event.ctrlKey || event.metaKey) {
    return null;
  }
  const digit = /^Digit([1-9])$/u.exec(event.code)?.[1];
  if (digit) return { kind: "workspace", position: Number(digit) };
  const bare = options.apple && !event.ctrlKey && !event.metaKey;
  if (bare && options.textHasKey) return null;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    return { kind: "focus", forward: true };
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    return { kind: "focus", forward: false };
  }
  return null;
}

/**
 * Is this ⌘S, which opens and closes the sidebar on a keyboard with a ⌘?
 *
 * Nothing is taken from a terminal: on a Mac ⌘ is the app's and never the
 * shell's, so a program in one never receives ⌘S, and the browser's own use
 * of it is a Save dialog for this page. Elsewhere the same key with Ctrl is
 * XOFF, the shell's flow control, so off Apple keyboards there is no chord.
 * Read by layout (`typesLetter`), as the browser's own ⌘S is.
 */
export function isSidebarToggleChord(event: Chord, options: { apple: boolean }): boolean {
  if (!options.apple) return false;
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  return typesLetter(event, "s");
}

/**
 * Is this a press the terminal should leave to the browser's paste, on a
 * keyboard without a ⌘: Ctrl+Shift+V there, and on Windows Ctrl+V as well?
 *
 * Left to xterm.js, Ctrl+V becomes a raw ^V and the press is cancelled, so
 * the browser never fires `paste`: the program on the host read the
 * *host's* clipboard, not what was copied on this machine. On Windows that
 * is the paste people press, and Windows Terminal gives it the same way, so
 * there it goes through the browser to the terminal's own paste handling,
 * as ⌘V does on a Mac. The cost there is the ^V a program would have read
 * from it: vim's visual block and literal insert, emacs's page down, nano's
 * next page, readline's quoted insert. On Linux every common terminal
 * pastes on Ctrl+Shift+V and leaves Ctrl+V to the program, so it stays the
 * program's here too. Ctrl+Shift+V is named for both, though xterm.js sends
 * nothing for it and cancels nothing, so the browser pasted it already. On
 * a Mac this is never asked: ⌃V there is still the shell's.
 *
 * Alt or the Windows key held with it is somebody else's chord (AltGr is
 * Ctrl+Alt), and read by layout like ⌘S above.
 */
export function isPasteChord(event: Chord, options: { apple: boolean; windows: boolean }): boolean {
  if (options.apple) return false;
  if (!event.ctrlKey || event.altKey || event.metaKey) return false;
  if (!event.shiftKey && !options.windows) return false;
  return typesLetter(event, "v");
}

/**
 * Does this press type `letter`, as a shortcut would read it? The character
 * the layout types decides, as the browser's own shortcuts do, and the
 * physical key only when the layout's letters are not Latin ones.
 */
function typesLetter(event: Chord, letter: string): boolean {
  if (event.key.toLowerCase() === letter) return true;
  return event.code === `Key${letter.toUpperCase()}` && !/^[a-z]$/iu.test(event.key);
}

/**
 * The bytes a Mac's ⌥ or ⌘ arrow owes the shell, or null.
 *
 * Both halves of Mac text navigation are stated here rather than left to
 * xterm.js, because xterm decides the ⌥ half from its own `isMac` — and
 * `isMac` is wrong in this bundle. Its platform module reads
 * `typeof process !== "undefined"` to tell a browser from Node, and the
 * bundler hands every module a `process` shim, so xterm concludes it is
 * running in Node, `isMac` is false, and ⌥← comes out as `ESC [1;5D`: the
 * Windows spelling of the chord, which zsh does not bind at all. `ESC b` /
 * `ESC f` is the spelling readline, zsh, fish and the TUI prompts people run
 * here all understand.
 *
 * The ⌘ half xterm never had: `metaKey` breaks out of its arrow handling
 * before a sequence is chosen, so ⌘←/⌘→ did nothing whatsoever in a terminal
 * that is otherwise a faithful one. Every Mac terminal people arrive from
 * binds them to the ends of the line — iTerm2's "Natural Text Editing" preset
 * and Ghostty's defaults both send Ctrl-A and Ctrl-E.
 *
 * Only one modifier at a time, and never with ⇧ or ⌃: ⌃⌥ and ⌘⌥ belong to the
 * grid, and the grid takes them in the capture phase before this is asked.
 */
export function appleArrowBytes(event: Chord): string | null {
  if (event.ctrlKey || event.shiftKey || event.altKey === event.metaKey) return null;
  if (event.altKey) {
    if (event.key === "ArrowLeft") return "\x1bb";
    if (event.key === "ArrowRight") return "\x1bf";
    return null;
  }
  if (event.key === "ArrowLeft") return "\x01";
  if (event.key === "ArrowRight") return "\x05";
  return null;
}
