import { resolveTerminalPath } from "@/components/terminal-ui/terminal-paths";

describe("resolveTerminalPath", () => {
  test("resolves relative paths against the session's folder", () => {
    expect(resolveTerminalPath("src/a.ts", "/home/x/proj", "posix", "/home/x")).toBe(
      "/home/x/proj/src/a.ts",
    );
    expect(resolveTerminalPath("../b/c.ts", "/home/x/proj", "posix", null)).toBe("/home/x/b/c.ts");
    expect(resolveTerminalPath(".\\a.txt", "C:\\Users\\x", "windows", null)).toBe(
      "C:\\Users\\x\\a.txt",
    );
  });

  test("expands ~ against the host's home, and keeps absolute paths", () => {
    expect(resolveTerminalPath("~/a/b.md", "/tmp", "posix", "/home/x")).toBe("/home/x/a/b.md");
    expect(resolveTerminalPath("~", "/tmp", "posix", "/home/x")).toBe("/home/x");
    expect(resolveTerminalPath("/etc/../etc/hosts", null, "posix", null)).toBe("/etc/hosts");
    expect(resolveTerminalPath("C:\\x\\a.cs", null, "windows", null)).toBe("C:\\x\\a.cs");
  });

  test("cannot place a relative path without a folder, or ~ without a home", () => {
    expect(resolveTerminalPath("src/a.ts", null, "posix", "/home/x")).toBeNull();
    expect(resolveTerminalPath("~/a.md", "/tmp", "posix", null)).toBeNull();
  });

  test("never asks the host about network paths, devices or NUL bytes", () => {
    expect(resolveTerminalPath("\\\\server\\share\\a.txt", null, "windows", null)).toBeNull();
    expect(resolveTerminalPath("//server/share/a.txt", "/home/x", "posix", null)).toBeNull();
    expect(resolveTerminalPath("C:\\x\\NUL", null, "windows", null)).toBeNull();
    expect(resolveTerminalPath("C:\\x\\com1.txt", null, "windows", null)).toBeNull();
    expect(resolveTerminalPath("C:\\con\\a.txt", null, "windows", null)).toBeNull();
    expect(resolveTerminalPath("a\0b.txt", "/home/x", "posix", null)).toBeNull();
    expect(resolveTerminalPath("/home/x/con.txt", null, "posix", null)).toBe("/home/x/con.txt");
  });
});
