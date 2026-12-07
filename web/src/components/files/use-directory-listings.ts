"use client";

import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { type FolderPoller, LIVE_POLL_MS, startFolderPoller } from "@/lib/files/folder-poller";
import {
  createV1DrainSource,
  type DirectoryListing,
  type DirectorySource,
} from "@/lib/files/listing";
import type { TreeFolderState } from "@/lib/files/tree";
import { type HostControlClient, HostControlError } from "@/lib/hostControl";

/**
 * Folder listings for one browser, kept true to the disk at the cadence the
 * fleet can afford (docs: "Polling cadence" in the session-host plan).
 *
 * - A folder is drained once when it is first shown — every page, up to the
 *   host's 1,024 cap — so it can be sorted as a whole.
 * - While the tab is visible, page one of each folder on screen is re-read
 *   every 10 s while the folder is live and every 60 s otherwise, and never
 *   while the tab is hidden (`lib/files/folder-poller.ts`). One request a
 *   folder: a folder that fits on one page is replaced exactly; one bigger
 *   than a page whose first page moved is marked `changedOnHost` and says so
 *   ("This folder changed on <host>." with Refresh) instead of showing rows
 *   that may be gone as if they were live.
 * - A full read happens again on an explicit refresh, when the tab comes back
 *   into focus, and after this device's own changes.
 *
 * The old explorer re-listed every open folder every 3 s, which an idle tab
 * paid for forever.
 */

/** How long a folder read in full counts as fresh. */
export const VISIBLE_POLL_MS = LIVE_POLL_MS;
const alwaysShowing = () => true;
/** Focus and visibility both fire on a tab switch; one refresh answers both. */
const FOCUS_REFRESH_GAP_MS = 5_000;

/** Answers that will not change by asking again. */
const FINAL_LIST_ERRORS = new Set([
  "outside_root",
  "traversal_rejected",
  "not_found",
  "not_directory",
  "symlink_rejected",
  "permission_denied",
  "invalid_path",
]);

export function isFinalListError(error: unknown): boolean {
  return error instanceof HostControlError && FINAL_LIST_ERRORS.has(error.code);
}

/**
 * What a folder's query means on screen. A folder the host says is gone or
 * shut shows why, not the rows it used to have. Any other failed read keeps
 * them, and the browser says it could not read the folder again (the phone
 * does the same).
 */
export function folderState(
  result: { data?: DirectoryListing; error: unknown; isFetching: boolean } | undefined,
): TreeFolderState {
  const error = result?.error ?? null;
  return {
    listing: isFinalListError(error) ? undefined : result?.data,
    // Not `isLoading`: a query waiting on the channel is pending but not
    // fetching, and must still read as loading rather than empty.
    loading: !result?.data && !error,
    // Asked again, rows already on screen wait for the answer instead of
    // repeating the last failure over them.
    error: result?.data && result.isFetching ? null : error,
  };
}

export function listingKey(hostId: string, path: string) {
  return ["host-files", hostId, "dir", path] as const;
}

export function useDirectoryListings({
  hostId,
  client,
  ready,
  paths,
  pollPaths,
  paused,
  showing = alwaysShowing,
}: {
  hostId: string;
  client: HostControlClient | null;
  ready: boolean;
  /** Every folder the view needs listed. */
  paths: readonly string[];
  /** The subset on screen, which polling and focus refresh keep current. */
  pollPaths: readonly string[];
  /** Hold polling while a list that shifts would pull a row out from under someone. */
  paused: boolean;
  /** Whether the browser is on screen at all (one can be mounted hidden by CSS). */
  showing?: () => boolean;
}) {
  const qc = useQueryClient();
  const source = useMemo<DirectorySource | null>(
    () =>
      client
        ? createV1DrainSource((path, cursor, signal) => client.listPage(path, cursor, { signal }))
        : null,
    [client],
  );
  const enabled = ready && source !== null;

  // Combined so an answer that changed nothing hands back the same map, and
  // nothing downstream re-sorts a thousand rows for a poll that moved nothing.
  const combine = useCallback(
    (results: Array<{ data?: DirectoryListing; error: unknown; isFetching: boolean }>) => {
      const folders = new Map<string, TreeFolderState>();
      paths.forEach((path, index) => {
        folders.set(path, folderState(results[index]));
      });
      return { folders, fetching: results.some((result) => result.isFetching) };
    },
    [paths],
  );

  const { folders, fetching } = useQueries({
    queries: paths.map((path) => ({
      queryKey: listingKey(hostId, path),
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        if (!source) throw new HostControlError("connection_closed", "Host is not connected");
        return source.drain(path, signal);
      },
      enabled,
      staleTime: VISIBLE_POLL_MS,
      gcTime: 60_000,
      refetchOnWindowFocus: false,
      retry: (failures: number, error: unknown) => !isFinalListError(error) && failures < 1,
    })),
    combine,
  });

  const latest = useRef({ pollPaths, paused, source, showing });
  latest.current = { pollPaths, paused, source, showing };

  const poller = useRef<FolderPoller | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const look = async () => {
      const { pollPaths: due, paused: held, source: current } = latest.current;
      if (held || !current) return false;
      let changed = false;
      for (const path of due) {
        if (stopped) return changed;
        const key = listingKey(hostId, path);
        const known = qc.getQueryData<DirectoryListing>(key);
        if (!known || qc.getQueryState(key)?.fetchStatus === "fetching") continue;
        try {
          const next = await current.poll(known);
          // A full read that landed meanwhile is fresher than this page.
          if (!stopped && next !== known && qc.getQueryData(key) === known) {
            qc.setQueryData(key, next);
            changed = true;
          }
        } catch (error) {
          // A folder that vanished or closed is shown as such by a full read.
          if (!stopped && isFinalListError(error)) {
            void qc.invalidateQueries({ queryKey: key, exact: true });
            changed = true;
          }
        }
      }
      return changed;
    };
    const started = startFolderPoller({
      look,
      hidden: () => document.visibilityState === "hidden",
      showing: () => latest.current.showing(),
    });
    poller.current = started;
    const onVisibility = () => started.visibilityChanged();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      started.stop();
      if (poller.current === started) poller.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, hostId, qc]);

  /** The person used the browser: its folders are looked at often again. */
  const noteUse = useCallback(() => poller.current?.noteUse(), []);

  useEffect(() => {
    if (!enabled) return;
    let last = Date.now();
    const onFocus = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - last < FOCUS_REFRESH_GAP_MS) return;
      last = now;
      const { pollPaths: due, paused: held, showing: drawn } = latest.current;
      if (held || !drawn()) return;
      for (const path of due) {
        void qc.invalidateQueries({ queryKey: listingKey(hostId, path), exact: true });
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [enabled, hostId, qc]);

  /** Read a folder again in full: after a change this device made, or on request. */
  const refresh = useCallback(
    (path: string) => qc.invalidateQueries({ queryKey: listingKey(hostId, path), exact: true }),
    [hostId, qc],
  );

  const refreshAll = useCallback(
    () => qc.invalidateQueries({ queryKey: ["host-files", hostId, "dir"] }),
    [hostId, qc],
  );

  /** List a folder before going there, so a refusal can be said in place. */
  const prefetch = useCallback(
    (path: string) => {
      if (!source) {
        return Promise.reject(new HostControlError("connection_closed", "Host is not connected"));
      }
      return qc.fetchQuery({
        queryKey: listingKey(hostId, path),
        queryFn: ({ signal }) => source.drain(path, signal),
        staleTime: VISIBLE_POLL_MS,
        retry: false,
      });
    },
    [hostId, qc, source],
  );

  return { folders, fetching, refresh, refreshAll, prefetch, noteUse };
}
