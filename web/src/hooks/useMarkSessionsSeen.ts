"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { usePageFocused, usePageVisible } from "@/hooks/useInView";
import { type Session, sessions as sessionsApi } from "@/lib/api";
import { sessionsToMarkSeen } from "@/lib/sessions";

/**
 * Tell the server the owner has these windows in front of them, so their
 * attention badges clear here and on every other device.
 *
 * Asks only for a window that would wear a badge right now, and only while
 * the page is the tab in front *and* its browser window has focus: a tab left
 * showing on a second screen while you work in another app is visible, not
 * seen, and its badge is the only cue left (toasts and sounds are already
 * held back for a pane on screen). A window that goes quiet while you watch
 * it is not waiting on you. One ask per state of the window
 * (`sessionsToMarkSeen`), so neither a failure nor an answer that leaves the
 * badge up is retried until the window does something new.
 */
export function useMarkSessionsSeen(onScreen: readonly (Session | undefined)[]): void {
  const queryClient = useQueryClient();
  const pageVisible = usePageVisible();
  const pageFocused = usePageFocused();
  const askedRef = useRef(new Map<string, string>());

  useEffect(() => {
    if (!pageVisible || !pageFocused) return;
    for (const session of sessionsToMarkSeen(onScreen, askedRef.current)) {
      sessionsApi
        .seen(session.id)
        .then((fresh) => {
          // Only the stamp: the rest of the answer may be older than a poll
          // that landed while it was in flight.
          const stamp = (item: Session): Session =>
            item.id === fresh.id ? { ...item, attention_seen_at: fresh.attention_seen_at } : item;
          queryClient.setQueryData<Session[]>(["sessions"], (list) => list?.map(stamp));
          queryClient.setQueryData<Session>(["session", fresh.id], (item) =>
            item ? stamp(item) : item,
          );
        })
        .catch(() => {
          // Nothing to show: the badge simply stays until the next look.
        });
    }
  }, [onScreen, pageFocused, pageVisible, queryClient]);
}
