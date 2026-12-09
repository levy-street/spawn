import { describe, expect, test } from "bun:test";
import { revealScrollLeft } from "./tab-strip-reveal";

// A strip 400px wide over a row of 100px tabs, 12px of fade at either end.
const view = (scrollLeft: number) => ({ scrollLeft, width: 400 });
const tab = (index: number) => ({ left: index * 100, width: 100 });

describe("bringing the tab in front into view", () => {
  test("a tab already in full view leaves the strip where it is", () => {
    expect(revealScrollLeft(view(0), tab(1), 12)).toBeNull();
    expect(revealScrollLeft(view(1000), tab(11), 12)).toBeNull();
  });

  test("a tab past the right edge is brought in just clear of the fade", () => {
    // The thirtieth tab, made active while the strip shows the first four.
    expect(revealScrollLeft(view(0), tab(29), 12)).toBe(29 * 100 + 100 + 12 - 400);
    // Half hidden under the right-hand fade.
    expect(revealScrollLeft(view(0), tab(3), 12)).toBe(12);
  });

  test("a tab past the left edge is brought in just clear of the fade", () => {
    expect(revealScrollLeft(view(2000), tab(5), 12)).toBe(500 - 12);
    expect(revealScrollLeft(view(50), tab(0), 12)).toBe(0);
  });

  test("a tab wider than the strip is shown from its start", () => {
    expect(revealScrollLeft({ scrollLeft: 0, width: 80 }, tab(3), 12)).toBe(288);
    expect(revealScrollLeft({ scrollLeft: 288, width: 80 }, tab(3), 12)).toBeNull();
  });
});
