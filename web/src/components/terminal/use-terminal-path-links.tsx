"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { FileViewerDialog } from "@/components/files/file-viewer-dialog";
import { useHostControl } from "@/hooks/useHostControl";
import { handOffFolder, handOffReturn } from "@/lib/files/folder-handoff";
import { HostControlError, type HostDirEntry, type HostFileStat } from "@/lib/hostControl";
import { type PathAnswer, PathStatCache } from "@/lib/path-stat-cache";
import { pathFlavorForHostOS } from "@/lib/paths";
import { deriveFileCapabilities } from "@/lib/preview/capabilities";
import { resolveTerminalPath } from "@/lib/terminal-paths";

/** How long a first hover waits for the host's file channel before linking unchecked. */
const CONNECT_WAIT_MS = 4_000;
/** Answers that mean the path cannot be opened, so it is not a link. The phone keeps the same list. */
export const NOT_OPENABLE: ReadonlySet<string> = new Set([
  "not_found",
  "outside_root",
  "permission_denied",
  "symlink_rejected",
  "traversal_rejected",
  "not_directory",
  "invalid_path",
]);

export interface TerminalPathLinks {
  /** A printed path as an absolute host path, or null when it cannot be placed. */
  resolve(path: string): Promise<string | null>;
  /** Whether the host has it: false hides the link, null (cannot tell) shows it. */
  exists(path: string): Promise<boolean | null>;
  /** Opens an absolute host path: a file in the viewer, a folder in Files. */
  open(path: string): void;
}

/**
 * What a terminal needs to turn printed paths into links that open on its
 * host. The file channel to the host is opened only once someone hovers
 * something path-like, so a grid of terminals does not each hold one for a
 * feature nobody is using; what the host says is cached (`PathStatCache`).
 *
 * A file opens in the viewer over the terminal, so reading it never leaves
 * the session; a folder opens in the host's Files page, whose back arrow
 * comes back here. `links` is stable for the terminal's life and reads the
 * latest session and host state when called; `viewer` is rendered by the
 * terminal.
 */
export function useTerminalPathLinks({
  hostId,
  cwd,
  os,
  online,
}: {
  hostId: string | null;
  cwd: string | null;
  os: string | null;
  online: boolean;
}): { links: TerminalPathLinks; viewer: ReactNode } {
  const router = useRouter();
  const [wanted, setWanted] = useState(false);
  const { client, state, capabilities } = useHostControl(hostId, wanted && online);
  const caps = useMemo(() => deriveFileCapabilities(capabilities, os), [capabilities, os]);
  const [viewing, setViewing] = useState<HostDirEntry | null>(null);

  const live = useRef({ hostId, cwd, os, online, client, state, capabilities, router });
  live.current = { hostId, cwd, os, online, client, state, capabilities, router };

  const waiters = useRef<Array<() => void>>([]);
  useEffect(() => {
    if (state === "ready" || state === "error" || state === "unauthorized") {
      for (const wake of waiters.current.splice(0)) wake();
    }
  }, [state]);

  const home = useRef<Promise<string | null> | null>(null);

  const { links, stats } = useMemo(() => {
    const isReady = () => live.current.state === "ready";
    const ready = async (): Promise<boolean> => {
      if (isReady()) return true;
      setWanted(true);
      await new Promise<void>((wake) => {
        waiters.current.push(wake);
        setTimeout(wake, CONNECT_WAIT_MS);
      });
      return isReady();
    };

    const homeDir = (): Promise<string | null> => {
      if (!home.current) {
        const dir = ready()
          .then(async (ok) => {
            const c = live.current.client;
            if (!ok || !c) return null;
            return (await c.home()).home_dir;
          })
          .catch(() => null);
        // A failed lookup is asked again next time rather than remembered.
        void dir.then((value) => {
          if (value === null && home.current === dir) home.current = null;
        });
        home.current = dir;
      }
      return home.current;
    };

    const stats = new PathStatCache<HostFileStat>(
      async (path): Promise<PathAnswer<HostFileStat>> => {
        if (!(await ready())) return { stat: null, ok: null };
        const { client: c, capabilities: hostCaps } = live.current;
        if (!c || !hostCaps.has("fs.stat")) return { stat: null, ok: null };
        try {
          return { stat: await c.stat(path), ok: true };
        } catch (error) {
          const closed = error instanceof HostControlError && NOT_OPENABLE.has(error.code);
          return { stat: null, ok: closed ? false : null };
        }
      },
    );

    const openFolder = (path: string) => {
      const target = live.current.hostId;
      if (!target) return;
      // In memory, never in the URL: a host path is protected content.
      handOffFolder(target, path);
      // The page's back arrow returns to this session rather than the host.
      handOffReturn(target, `${window.location.pathname}${window.location.search}`);
      live.current.router.push(`/hosts/${target}/files`);
    };

    const links: TerminalPathLinks = {
      async resolve(path) {
        const { hostId: current, online: up, cwd: dir, os: hostOs } = live.current;
        if (!current || !up) return null;
        const needsHome = /^~(?:[\\/]|$)/u.test(path);
        const homePath = needsHome ? await homeDir() : null;
        return resolveTerminalPath(path, dir, pathFlavorForHostOS(hostOs), homePath);
      },

      async exists(path) {
        return (await stats.get(path)).ok;
      },

      open(path) {
        // A host change before the answer clears the cache; the path was the
        // previous host's, so it is not opened on the next one.
        const generation = stats.generation;
        void stats.get(path).then(({ stat }) => {
          if (stats.generation !== generation) return;
          if (stat && stat.kind !== "directory") {
            setViewing({
              name: stat.name,
              path: stat.path,
              kind: stat.kind,
              is_dir: false,
              size: stat.size ?? null,
              modified_at: stat.modified_at ?? null,
            });
            return;
          }
          // A folder, or a host that cannot say: the Files page sorts it out.
          openFolder(path);
        });
      },
    };
    return { links, stats };
  }, []);

  // A new host is a new filesystem: nothing known about the old one carries over.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset keyed on the host only
  useEffect(() => {
    stats.clear();
    home.current = null;
    setViewing(null);
  }, [hostId]);

  // Nothing still queued runs after the terminal has gone.
  useEffect(() => () => stats.clear(), [stats]);

  const viewer =
    hostId && viewing ? (
      <FileViewerDialog
        open
        hostId={hostId}
        entry={viewing}
        client={client}
        caps={caps}
        hasPrev={false}
        hasNext={false}
        relativePath={viewing.path}
        onNavigate={() => {}}
        onClose={() => setViewing(null)}
        onDownload={() => void client?.saveFileToBrowser(viewing.path, viewing.name)}
        onReveal={() => void client?.reveal(viewing.path)}
        onOpenExternal={() => void client?.openDefault(viewing.path)}
        onCopyPath={() => void navigator.clipboard?.writeText(viewing.path)}
      />
    ) : null;

  return { links, viewer };
}
