"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { usePageVisible } from "@/hooks/useInView";
import { type Session, sessions as sessionsApi } from "@/lib/api";
import { sessionNeedsAttention } from "@/lib/sessions";

/**
 * Tell the server the owner has these windows in front of them, so their
 * attention badges clear here and on every other device.
 *
 * Asks only for a window that would wear a badge right now, and only while
 * the page is the tab in front: a window that goes quiet while you watch it is
 * not waiting on you. One ask per state of the window, so a failure is not
 * retried until the window does something new.
 */
export function useMarkSessionsSeen(onScreen: readonly (Session | undefined)[]): void {
  const queryClient = useQueryClient();
  const pageVisible = usePageVisible();
  const askedRef = useRef(new Map<string, string>());

  useEffect(() => {
    if (!pageVisible) return;
    for (const session of onScreen) {
      if (!session || sessionNeedsAttention(session) === null) continue;
      const key = [
        session.status,
        session.exited_at,
        session.last_output_at,
        session.attention_seen_at,
      ].join("|");
      if (askedRef.current.get(session.id) === key) continue;
      askedRef.current.set(session.id, key);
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
  }, [onScreen, pageVisible, queryClient]);
}
