import { describe, expect, test } from "bun:test";
import { isOpenClick, openHint } from "@/components/terminal/terminal-path-links";

const click = (overrides: Partial<Parameters<typeof isOpenClick>[0]> = {}) => ({
  button: 0,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...overrides,
});
const term = (selected = false) => ({ hasSelection: () => selected });

describe("isOpenClick", () => {
  test("opens on ⌘-click on a Mac keyboard and Ctrl+click elsewhere", () => {
    expect(isOpenClick(click({ metaKey: true }), term(), true)).toBe(true);
    expect(isOpenClick(click({ ctrlKey: true }), term(), false)).toBe(true);
    // The other platform's modifier is not it: Ctrl-click is a right-click on a Mac.
    expect(isOpenClick(click({ ctrlKey: true }), term(), true)).toBe(false);
    expect(isOpenClick(click({ metaKey: true }), term(), false)).toBe(false);
  });

  test("a plain click is the terminal's, so the prompt's own folder never navigates", () => {
    expect(isOpenClick(click(), term(), true)).toBe(false);
    expect(isOpenClick(click(), term(), false)).toBe(false);
  });

  test("right and middle clicks, extra modifiers and the end of a selection never open", () => {
    expect(isOpenClick(click({ button: 2, ctrlKey: true }), term(), false)).toBe(false);
    expect(isOpenClick(click({ button: 1, ctrlKey: true }), term(), false)).toBe(false);
    expect(isOpenClick(click({ ctrlKey: true, shiftKey: true }), term(), false)).toBe(false);
    expect(isOpenClick(click({ ctrlKey: true, altKey: true }), term(), false)).toBe(false);
    expect(isOpenClick(click({ ctrlKey: true }), term(true), false)).toBe(false);
  });

  test("the hover hint names the platform's modifier", () => {
    expect(openHint(true)).toBe("⌘-click to open");
    expect(openHint(false)).toBe("Ctrl+click to open");
  });
});
