import { describe, expect, test } from "bun:test";
import { findTerminalPaths, MAX_LINE, MAX_TOKEN, resolveTerminalPath } from "@/lib/terminal-paths";
// The same cases the phone's terminal worker is held to (mobile/src/terminal/worker/worker-paths.js).
import vectors from "../../../proto/terminal-paths-vectors.json";

describe("shared terminal path vectors", () => {
  for (const vector of vectors.cases) {
    test(vector.text, () => {
      expect(findTerminalPaths(vector.text)).toEqual(vector.matches);
    });
  }
});

describe("findTerminalPaths on long lines", () => {
  /** The slowest of a few runs, in milliseconds. */
  const slowest = (text: string) => {
    let worst = 0;
    for (let run = 0; run < 5; run++) {
      const started = performance.now();
      findTerminalPaths(text);
      worst = Math.max(worst, performance.now() - started);
    }
    return worst;
  };

  test("a line too long to scan is skipped outright", () => {
    const line = `/home/user/a.ts ${"x.aaaaaaaaaa".repeat(420)}`;
    expect(line.length).toBeGreaterThan(MAX_LINE);
    expect(findTerminalPaths(line)).toEqual([]);
    expect(slowest(line)).toBeLessThan(5);
  });

  test("the worst lines it does scan stay linear", () => {
    const cases = [
      "a".repeat(MAX_LINE),
      "x.aaaaaaaaaa".repeat(Math.floor(MAX_LINE / 12)),
      "a:".repeat(MAX_LINE / 2),
      "/a".repeat(MAX_LINE / 2),
      ".".repeat(MAX_LINE),
      `${"a".repeat(MAX_TOKEN)} `.repeat(Math.floor(MAX_LINE / (MAX_TOKEN + 1))),
      "https://".repeat(MAX_LINE / 8),
    ];
    for (const line of cases) {
      expect(line.length).toBeLessThanOrEqual(MAX_LINE);
      expect(slowest(line)).toBeLessThan(25);
    }
  });

  test("a token longer than a path anyone reads is not a path", () => {
    expect(findTerminalPaths(`/home/${"a".repeat(MAX_TOKEN)}.ts`)).toEqual([]);
    expect(findTerminalPaths(`/home/${"a".repeat(100)}.ts`)).toHaveLength(1);
  });
});

describe("resolveTerminalPath", () => {
  test("resolves relative paths against the working directory", () => {
    expect(resolveTerminalPath("src/a.ts", "/home/x/proj", "posix", null)).toBe(
      "/home/x/proj/src/a.ts",
    );
    expect(resolveTerminalPath("../b/c.ts", "/home/x/proj", "posix", null)).toBe("/home/x/b/c.ts");
    expect(resolveTerminalPath(String.raw`.\a.txt`, String.raw`C:\Users\x`, "windows", null)).toBe(
      String.raw`C:\Users\x\a.txt`,
    );
  });

  test("expands ~ against the host's home, and keeps absolute paths", () => {
    expect(resolveTerminalPath("~/a/b.md", "/tmp", "posix", "/home/x")).toBe("/home/x/a/b.md");
    expect(resolveTerminalPath("~", "/tmp", "posix", "/home/x")).toBe("/home/x");
    expect(resolveTerminalPath("/etc/hosts", null, "posix", null)).toBe("/etc/hosts");
  });

  test("cannot place a relative path without a folder, or ~ without a home", () => {
    expect(resolveTerminalPath("src/a.ts", null, "posix", "/home/x")).toBeNull();
    expect(resolveTerminalPath("~/a.md", "/home/x", "posix", null)).toBeNull();
  });

  test("never asks the host about network paths, devices or NUL bytes", () => {
    expect(resolveTerminalPath(String.raw`\\server\share\a.txt`, null, "windows", null)).toBeNull();
    expect(resolveTerminalPath("//server/share/a.txt", "/home/x", "posix", null)).toBeNull();
    expect(resolveTerminalPath(String.raw`C:\x\NUL`, null, "windows", null)).toBeNull();
    expect(resolveTerminalPath(String.raw`C:\x\com1.txt`, null, "windows", null)).toBeNull();
    expect(resolveTerminalPath(String.raw`C:\con\a.txt`, null, "windows", null)).toBeNull();
    expect(resolveTerminalPath("a\0b.txt", "/home/x", "posix", null)).toBeNull();
    // A file merely named like a device is fine where devices are not names.
    expect(resolveTerminalPath("/home/x/con.txt", null, "posix", null)).toBe("/home/x/con.txt");
  });
});
