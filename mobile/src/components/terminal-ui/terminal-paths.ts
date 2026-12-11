import { joinDirectory, normalizeAbsolutePath, type PathFlavor } from "@/components/files/paths";

/**
 * Where a path printed in a terminal points on the session's host: the
 * browser's `resolveTerminalPath` (`web/src/lib/terminal-paths.ts`). Finding
 * the paths in the output is the terminal worker's
 * (`terminal/worker/worker-paths.js`).
 */

/** Windows names that are devices, not files, whatever the folder or extension. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(?:\..*)?$/iu;

function isAbsolute(path: string, flavor: PathFlavor): boolean {
  if (flavor === "windows") return /^[A-Za-z]:[\\/]/u.test(path);
  return path.startsWith("/");
}

/**
 * A printed path as an absolute host path: `~` against the host's home, a
 * relative one against the session's folder. Null when it cannot be placed
 * (no folder, or `~` with no home yet) or should never be asked about: a
 * network (UNC) path, a Windows device name, or a NUL byte.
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
    resolved = rest ? joinDirectory(home, rest, flavor) : normalizeAbsolutePath(home, flavor);
  } else if (/^[\\/]{2}/u.test(path)) {
    return null;
  } else if (isAbsolute(path, flavor)) {
    resolved = normalizeAbsolutePath(path, flavor);
  } else {
    if (!cwd) return null;
    resolved = joinDirectory(cwd, path, flavor);
  }
  if (/^[\\/]{2}/u.test(resolved)) return null;
  if (flavor === "windows" && resolved.split(/[\\/]/u).some((part) => WINDOWS_DEVICE.test(part))) {
    return null;
  }
  return resolved;
}
