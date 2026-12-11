import { useRouter } from "expo-router";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fileErrorCode } from "@/components/files/errors";
import { FileViewer } from "@/components/files/file-viewer";
import { pathFlavorForHostOS } from "@/components/files/paths";
import type { HostDirEntry, HostEntryKind } from "@/components/files/types";
import { type PathAnswer, PathStatCache } from "@/components/terminal-ui/path-stat-cache";
import { resolveTerminalPath } from "@/components/terminal-ui/terminal-paths";
import { Confirm } from "@/components/ui/confirm";
import { HostTransportSurface } from "@/terminal/HostTransportSurface";
import type { HostTransport, TransportState } from "@/terminal/transport/types";

/** How long a first tap waits for the host channel before giving up on it. */
const CONNECT_WAIT_MS = 6_000;
/** Answers that mean the path cannot be opened. The browser keeps the same list. */
const NOT_OPENABLE: ReadonlySet<string> = new Set([
  "not_found",
  "outside_root",
  "permission_denied",
  "symlink_rejected",
  "traversal_rejected",
  "not_directory",
  "invalid_path",
]);

interface HostStat {
  path: string;
  name: string;
  kind: HostEntryKind;
  size?: number | null;
  modified_at?: number | null;
}

/**
 * File paths printed in a terminal, opened on the session's host: the
 * phone's side of the browser's `useTerminalPathLinks`
 * (`web/src/components/terminal/`).
 *
 * The worker names the path under a tap (`TerminalSurface.onPathTap`). It is
 * placed (`~` against the host's home, a relative one against the session's
 * folder) and looked up on the host; only a path the host has is offered,
 * and only after asking: a tap is also how a terminal is focused, and the
 * prompt's own folder is a path on every line, so a tap never navigates by
 * itself. A file then opens in the viewer over the terminal; a folder pushes
 * the host's Files screen, whose back returns here.
 *
 * The host channel (a `HostTransportSurface`, like the transcripts sheet's)
 * opens on the first tap on a path and stays for the terminal's life. One
 * tap is looked into at a time; another while it runs is ignored.
 *
 * `surface`, `viewer` and `confirm` are rendered by the terminal screen.
 *
 * Off for now (`TERMINAL_PATH_TAPS`): the worker installs no tap listener and
 * the terminal screen passes no `onPathTap`, until this has been run on a
 * real phone.
 */
export function useTerminalPathLinks({
  hostId,
  hostIdentityPublicKey,
  hostOS,
  online,
  cwd,
}: {
  hostId: string;
  hostIdentityPublicKey: string | null;
  hostOS: string | null;
  online: boolean;
  cwd: string | null;
}): { onPathTap: (path: string) => void; surface: ReactNode; overlays: ReactNode } {
  const router = useRouter();
  const [wanted, setWanted] = useState(false);
  const [transport, setTransport] = useState<HostTransport | null>(null);
  const [state, setState] = useState<TransportState>("idle");
  const [offered, setOffered] = useState<HostStat | null>(null);
  const [viewing, setViewing] = useState<HostDirEntry | null>(null);

  const live = useRef({ hostId, hostOS, online, cwd, transport, state, router });
  live.current = { hostId, hostOS, online, cwd, transport, state, router };

  const waiters = useRef<Array<() => void>>([]);
  useEffect(() => {
    if (state === "ready" || state === "failed" || state === "closed") {
      for (const wake of waiters.current.splice(0)) wake();
    }
  }, [state]);

  const home = useRef<Promise<string | null> | null>(null);
  const busy = useRef(false);

  const { onPathTap, stats } = useMemo(() => {
    const ready = async (): Promise<HostTransport | null> => {
      const current = live.current;
      if (current.state === "ready" && current.transport) return current.transport;
      if (!current.online || !hostIdentityPublicKey) return null;
      setWanted(true);
      await new Promise<void>((wake) => {
        waiters.current.push(wake);
        setTimeout(wake, CONNECT_WAIT_MS);
      });
      const after = live.current;
      return after.state === "ready" ? after.transport : null;
    };

    const homeDir = (): Promise<string | null> => {
      if (!home.current) {
        const dir = ready()
          .then(async (t) =>
            t ? (await t.request<{ home_dir: string }>("fs.home")).home_dir : null,
          )
          .catch(() => null);
        // A failed lookup is asked again next time rather than remembered.
        void dir.then((value) => {
          if (value === null && home.current === dir) home.current = null;
        });
        home.current = dir;
      }
      return home.current;
    };

    const stats = new PathStatCache<HostStat>(async (path): Promise<PathAnswer<HostStat>> => {
      const t = await ready();
      if (!t || !(t.hasCapability?.("fs.stat") ?? true)) return { stat: null, ok: null };
      try {
        return { stat: await t.request<HostStat>("fs.stat", { path }), ok: true };
      } catch (error) {
        const code = fileErrorCode(error);
        return { stat: null, ok: code !== null && NOT_OPENABLE.has(code) ? false : null };
      }
    });

    const onPathTap = (printed: string) => {
      if (busy.current || !live.current.online) return;
      busy.current = true;
      // A host change while this runs clears the cache; its answer is then
      // about the previous host and is not offered.
      const generation = stats.generation;
      void (async () => {
        try {
          const { cwd: dir, hostOS: os } = live.current;
          const needsHome = /^~(?:[\\/]|$)/u.test(printed);
          const homePath = needsHome ? await homeDir() : null;
          const resolved = resolveTerminalPath(printed, dir, pathFlavorForHostOS(os), homePath);
          if (!resolved) return;
          const { stat, ok } = await stats.get(resolved);
          if (ok && stat && stats.generation === generation) setOffered(stat);
        } finally {
          busy.current = false;
        }
      })();
    };
    return { onPathTap, stats };
  }, [hostIdentityPublicKey]);

  // A new host is a new filesystem: nothing known about the old one carries over.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset keyed on the host only
  useEffect(() => {
    stats.clear();
    home.current = null;
    setOffered(null);
    setViewing(null);
  }, [hostId, stats]);

  // Nothing still queued runs after the terminal has gone.
  useEffect(() => () => stats.clear(), [stats]);

  const open = useCallback(() => {
    const target = offered;
    setOffered(null);
    if (!target) return;
    if (target.kind === "directory") {
      live.current.router.push({
        pathname: "/host/[id]/files",
        params: { id: live.current.hostId, path: target.path },
      });
      return;
    }
    setViewing({
      name: target.name,
      path: target.path,
      kind: target.kind,
      is_dir: false,
      size: target.size ?? null,
      modified_at: target.modified_at ?? null,
    });
  }, [offered]);

  const onTransport = useCallback((next: HostTransport) => setTransport(next), []);
  const surface =
    wanted && online && hostIdentityPublicKey ? (
      <HostTransportSurface
        hostId={hostId}
        hostIdentityPublicKey={hostIdentityPublicKey}
        onStateChange={setState}
        onTransport={onTransport}
      />
    ) : null;

  const overlays = (
    <>
      <Confirm
        confirmLabel="Open"
        description={offered?.path}
        onCancel={() => setOffered(null)}
        onConfirm={open}
        title={
          offered?.kind === "directory"
            ? `Open the ${offered.name} folder?`
            : `Open ${offered?.name ?? ""}?`
        }
        visible={offered !== null}
      />
      {viewing ? (
        <FileViewer entry={viewing} onDismiss={() => setViewing(null)} transport={transport} />
      ) : null}
    </>
  );

  return { onPathTap, surface, overlays };
}
