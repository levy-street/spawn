"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { SessionConnectionInfo } from "@/components/terminal/ConnectionChip";
import { incarnationKey, openIntent } from "@/components/terminal/incarnation";
import { Terminal, type TerminalHandle } from "@/components/terminal/Terminal";
import { pendingLaunch } from "@/components/workspace/pending-launch";
import type { AgentNotice } from "@/lib/agent-notice";
import { ApiError, type Session, sessions } from "@/lib/api";
import { cachedListItem } from "@/lib/cached-list-item";
import type { DisplayControlState } from "@/lib/ws";

// Insert a prompt newline for mobile Return (same as the agent page/panes).
const MOBILE_PROMPT_NEWLINE = "\x1b[200~\n\x1b[201~";
// How many terminals stay warm (connected, rendered) in the background. The
// foreground one is never evicted; the least-recently-active parked ones go
// first once this is exceeded. Sized for the panes that can be on screen at
// once rather than for one grid's worth: a split window shows up to four
// workspaces side by side, and a pane that is on screen holds its terminal
// against eviction, so a pool sized for one grid would be entirely spoken for
// by what is visible and keep nothing warm behind it. Six for one grid, ten
// for two, and the same four a grid for each column after that.
const WARM_LIMIT = 18;

export type SessionLive = {
  connInfo: SessionConnectionInfo | null;
  displayState: DisplayControlState | null;
  /** What the agent's own status bar is saying, read off the live screen. */
  agentNotice: AgentNotice | null;
};

const EMPTY_SESSION_LIVE: SessionLive = {
  connInfo: null,
  displayState: null,
  agentNotice: null,
};

/** Stable actions — this context value never changes, so a placeholder's
 *  `attach` ref callback (which depends on it) never re-fires spuriously. */
type Actions = {
  claim: (sessionId: string, container: HTMLElement, token: symbol) => void;
  release: (sessionId: string, token: symbol) => void;
  getHandle: (sessionId: string) => TerminalHandle | null;
};
/** Reactive state — changes as terminals connect / move foreground. */
type State = {
  live: Record<string, SessionLive>;
  warm: Record<string, boolean>;
  claimed: Record<string, boolean>;
};

const ActionsCtx = createContext<Actions | null>(null);
const StateCtx = createContext<State>({ live: {}, warm: {}, claimed: {} });

type PoolEntry = {
  host: HTMLDivElement;
  handleRef: { current: TerminalHandle | null };
  token: symbol | null;
  lastAt: number;
  /** The server has answered that this session does not exist. */
  gone: boolean;
};

export function LiveTerminalProvider({ children }: { children: ReactNode }) {
  const entriesRef = useRef<Map<string, PoolEntry>>(new Map());
  const parkRef = useRef<HTMLDivElement | null>(null);
  const [warmIds, setWarmIds] = useState<string[]>([]);
  const [claimed, setClaimed] = useState<Record<string, boolean>>({});
  const [live, setLive] = useState<Record<string, SessionLive>>({});
  // Monotonic clock without Date.now in render; bumped per claim for LRU order.
  const clockRef = useRef(0);
  const nextClock = useCallback(() => {
    clockRef.current += 1;
    return clockRef.current;
  }, []);

  const evict = useCallback((sessionId: string) => {
    const entry = entriesRef.current.get(sessionId);
    if (!entry || entry.token !== null) return; // never evict a claimed terminal
    entriesRef.current.delete(sessionId);
    entry.host.parentElement?.removeChild(entry.host);
    setWarmIds((ids) => ids.filter((id) => id !== sessionId));
    setClaimed((m) => {
      if (!(sessionId in m)) return m;
      const { [sessionId]: _drop, ...rest } = m;
      return rest;
    });
    setLive((m) => {
      if (!(sessionId in m)) return m;
      const { [sessionId]: _drop, ...rest } = m;
      return rest;
    });
  }, []);

  const enforceLimit = useCallback(() => {
    const entries = [...entriesRef.current.entries()];
    let over = entries.length - WARM_LIMIT;
    if (over <= 0) return;
    const parked = entries
      .filter(([, e]) => e.token === null)
      .sort((a, b) => a[1].lastAt - b[1].lastAt);
    for (const [id] of parked) {
      if (over <= 0) break;
      evict(id);
      over -= 1;
    }
  }, [evict]);

  const claim = useCallback(
    (sessionId: string, container: HTMLElement, token: symbol) => {
      let entry = entriesRef.current.get(sessionId);
      if (!entry) {
        const host = document.createElement("div");
        host.style.display = "contents";
        entry = { host, handleRef: { current: null }, token, lastAt: nextClock(), gone: false };
        entriesRef.current.set(sessionId, entry);
        setWarmIds((ids) => (ids.includes(sessionId) ? ids : [...ids, sessionId]));
      }
      entry.token = token;
      entry.lastAt = nextClock();
      if (entry.host.parentElement !== container) container.appendChild(entry.host);
      setClaimed((m) => (m[sessionId] ? m : { ...m, [sessionId]: true }));
      enforceLimit();
    },
    [enforceLimit, nextClock],
  );

  const release = useCallback(
    (sessionId: string, token: symbol) => {
      const entry = entriesRef.current.get(sessionId);
      if (!entry || entry.token !== token) return; // superseded by a newer claim
      entry.token = null;
      // A session the server no longer has is not kept warm: there is
      // nothing anywhere for it to reconnect to.
      if (entry.gone) {
        evict(sessionId);
        return;
      }
      const park = parkRef.current;
      if (park && entry.host.parentElement !== park) park.appendChild(entry.host);
      setClaimed((m) => (m[sessionId] ? { ...m, [sessionId]: false } : m));
    },
    [evict],
  );

  // The session was deleted, here or on another device (#189). A parked
  // terminal goes now; one a pane still shows has stopped attaching and goes
  // when that pane lets go of it.
  const onGone = useCallback(
    (sessionId: string) => {
      const entry = entriesRef.current.get(sessionId);
      if (!entry) return;
      entry.gone = true;
      evict(sessionId);
    },
    [evict],
  );

  const getHandle = useCallback(
    (sessionId: string) => entriesRef.current.get(sessionId)?.handleRef.current ?? null,
    [],
  );

  const onInfo = useCallback((sessionId: string, connInfo: SessionConnectionInfo) => {
    setLive((m) => ({
      ...m,
      [sessionId]: { ...EMPTY_SESSION_LIVE, ...m[sessionId], connInfo },
    }));
  }, []);
  const onDisplay = useCallback((sessionId: string, displayState: DisplayControlState) => {
    setLive((m) => ({
      ...m,
      [sessionId]: { ...EMPTY_SESSION_LIVE, ...m[sessionId], displayState },
    }));
  }, []);
  const onAgentNotice = useCallback((sessionId: string, agentNotice: AgentNotice | null) => {
    setLive((m) => ({
      ...m,
      [sessionId]: { ...EMPTY_SESSION_LIVE, ...m[sessionId], agentNotice },
    }));
  }, []);
  // What an incarnation reported dies with it: an "open" transport, a display
  // lease, an agent's update notice — all facts about a worker that is gone.
  const onIncarnationEnd = useCallback((sessionId: string) => {
    setLive((m) => {
      if (!(sessionId in m)) return m;
      const { [sessionId]: _drop, ...rest } = m;
      return rest;
    });
  }, []);
  const actions = useMemo<Actions>(
    () => ({ claim, release, getHandle }),
    [claim, release, getHandle],
  );
  const warm = useMemo(() => Object.fromEntries(warmIds.map((id) => [id, true])), [warmIds]);
  const state = useMemo<State>(() => ({ live, warm, claimed }), [live, warm, claimed]);

  return (
    <ActionsCtx.Provider value={actions}>
      <StateCtx.Provider value={state}>
        {children}
        {/* Offscreen park: parked hosts live here, staying connected + warm.
            Given a real size so xterm has a valid container (parked instances
            don't fit anyway — see Terminal's `active` guard). */}
        <div
          ref={parkRef}
          aria-hidden
          style={{
            position: "fixed",
            left: "-99999px",
            top: 0,
            width: "1024px",
            height: "768px",
            overflow: "hidden",
            visibility: "hidden",
            pointerEvents: "none",
          }}
        />
        {warmIds.map((id) => {
          const entry = entriesRef.current.get(id);
          if (!entry) return null;
          return (
            <PooledTerminal
              key={id}
              sessionId={id}
              active={!!claimed[id]}
              host={entry.host}
              handleRef={entry.handleRef}
              onInfo={onInfo}
              onDisplay={onDisplay}
              onAgentNotice={onAgentNotice}
              onIncarnationEnd={onIncarnationEnd}
              onGone={onGone}
            />
          );
        })}
      </StateCtx.Provider>
    </ActionsCtx.Provider>
  );
}

/**
 * Where a warm terminal's window runs, as this tab knows it.
 *
 * Read from the window's own row (`["session", id]`), the one the terminal
 * also reads its status from. Nothing polls that row, though, while the
 * session list is polled wherever windows are shown — so when the list has
 * heard of a move the row has not (its data frame lost to a dropped alert
 * socket, say), the row is refetched rather than trusted for ever. Only
 * refetched: a list response that left the server before the move can arrive
 * after it, and must never send a terminal back to the host it left. A newer
 * list without the session at all is refetched for too: the session was
 * deleted while this tab missed the data frame that said so, and only the
 * row's own lookup can say it is gone (#189). A list that is merely behind
 * costs one lookup that answers 200.
 *
 * `gone` is the row's lookup giving the server's own answer that the session
 * does not exist, read from the first failed attempt rather than after the
 * retry. A lookup that fails any other way — a network error, a 5xx, a 404
 * from anything but the sessions route — says nothing about the session and
 * is not `gone`.
 */
function useIncarnationHost(sessionId: string): { hostId: string | null; gone: boolean } {
  const queryClient = useQueryClient();
  const row = useQuery({
    queryKey: ["session", sessionId],
    queryFn: () => sessions.get(sessionId),
    staleTime: 30_000,
    ...cachedListItem<Session>(queryClient, ["sessions"], sessionId),
  });
  // Observes the list without fetching it: the screens that show windows own
  // its polling.
  const list = useQuery({
    queryKey: ["sessions"],
    queryFn: () => sessions.list(),
    enabled: false,
  });
  const hostId = row.data?.host_id ?? null;
  const listed = list.data?.some((item) => item.id === sessionId) ?? true;
  const listedHostId = list.data?.find((item) => item.id === sessionId)?.host_id ?? null;
  const listIsNewer = list.dataUpdatedAt > row.dataUpdatedAt;
  useEffect(() => {
    if (!listIsNewer || hostId === null) return;
    if (listed && (listedHostId === null || listedHostId === hostId)) return;
    void queryClient.invalidateQueries({ queryKey: ["session", sessionId], exact: true });
  }, [hostId, listIsNewer, listed, listedHostId, queryClient, sessionId]);
  return { hostId, gone: answeredGone(row.error) || answeredGone(row.failureReason) };
}

/** The sessions route's answer for a session it does not have, or that is
 *  not this account's: `HTTPException(404, detail="session not found")` in
 *  `server/spawn_server/routes/sessions.py`, which `api()` keeps as
 *  `ApiError.detail`. */
const SESSION_NOT_FOUND = "session not found";

function answeredGone(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.detail === SESSION_NOT_FOUND;
}

function PooledTerminal({
  sessionId,
  active,
  host,
  handleRef,
  onInfo,
  onDisplay,
  onAgentNotice,
  onIncarnationEnd,
  onGone,
}: {
  sessionId: string;
  active: boolean;
  host: HTMLDivElement;
  handleRef: { current: TerminalHandle | null };
  onInfo: (sessionId: string, info: SessionConnectionInfo) => void;
  onDisplay: (sessionId: string, state: DisplayControlState) => void;
  onAgentNotice: (sessionId: string, notice: AgentNotice | null) => void;
  onIncarnationEnd: (sessionId: string) => void;
  onGone: (sessionId: string) => void;
}) {
  const { hostId, gone: answeredGoneNow } = useIncarnationHost(sessionId);
  // Latched: a refetch of a row that has no data clears its error while it
  // runs, and a deleted session never comes back.
  const [gone, setGone] = useState(answeredGoneNow);
  if (answeredGoneNow && !gone) setGone(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: host re-runs it for each pool entry this terminal is drawn into — one let go of and claimed again in the same render is a new entry under the same key, which this component and its latch outlive
  useEffect(() => {
    if (gone) onGone(sessionId);
  }, [gone, host, onGone, sessionId]);
  // The incarnation this pool entry shows. Learning the first host is not a
  // move — the terminal mounted before the row loaded keeps going — but each
  // change from one known host to another is: a new generation, a new
  // Terminal, a new attachment over that host's connection.
  const [incarnation, setIncarnation] = useState({ hostId, generation: 0 });
  if (hostId !== null && hostId !== incarnation.hostId) {
    setIncarnation({
      hostId,
      generation: incarnation.hostId === null ? incarnation.generation : incarnation.generation + 1,
    });
  }
  // Only an incarnation the window moved to changes anything; the first one's
  // host changes only as it is learned.
  const movedTo = incarnation.generation > 0 ? incarnation.hostId : null;
  // The first incarnation is however this terminal was opened. A later one is
  // a reconnect on every device but the one that moved the window there.
  const claimDisplayOnOpen = movedTo === null || openIntent.has(incarnationKey(sessionId, movedTo));
  useEffect(() => {
    if (movedTo !== null) {
      openIntent.clear(incarnationKey(sessionId, movedTo));
      // A launch queued for the window as it ran on another host belongs to
      // an incarnation that has gone. Dropped here, where the warm terminal
      // follows the window even with no pane on screen to type it.
      pendingLaunch.observe(sessionId, movedTo);
    }
    // Cleanups run before the next incarnation's terminal reports, so this
    // clears the old one's facts without touching the new one's.
    return () => onIncarnationEnd(sessionId);
  }, [movedTo, onIncarnationEnd, sessionId]);
  return createPortal(
    <div className="size-full @container/term">
      <Terminal
        key={incarnation.generation}
        ref={handleRef}
        sessionId={sessionId}
        hostId={incarnation.hostId}
        claimDisplayOnOpen={claimDisplayOnOpen}
        rawInput
        mobileReturnMode="newline"
        mobileReturnBytes={MOBILE_PROMPT_NEWLINE}
        imagePasteMode="bracketed-path"
        active={active}
        sessionGone={gone}
        onConnectionInfo={(info) => onInfo(sessionId, info)}
        onDisplayControl={(state) => onDisplay(sessionId, state)}
        onAgentNotice={(notice) => onAgentNotice(sessionId, notice)}
      />
    </div>,
    host,
  );
}

/**
 * Which sessions currently have a pane on screen.
 *
 * A session is "claimed" while a placeholder holds its terminal, and the grid
 * only renders the active tab's tiles — so this is the honest answer to "can
 * the user already see this happening?", which is what an alert needs before
 * deciding it has anything to tell them.
 */
export function useClaimedSessions(): Record<string, boolean> {
  return useContext(StateCtx).claimed;
}

/**
 * Reach any live terminal by id, from outside its pane.
 *
 * The pool already keys handles by session, so a surface that is not a pane —
 * an alert asking to be taken to the session it is about — can focus the right
 * terminal without the workspace grid having to route the request. Returns
 * null for a session with no live terminal yet, so callers retry rather than
 * assume.
 */
export function useTerminalHandles(): (sessionId: string) => TerminalHandle | null {
  const actions = useContext(ActionsCtx);
  if (!actions) throw new Error("useTerminalHandles must be used within LiveTerminalProvider");
  return actions.getHandle;
}

/** Claim the shared warm terminal for `sessionId` into a placeholder. Attach the
 *  returned `attach` ref to the div where the terminal body should render. */
export function useLiveTerminal(sessionId: string | null) {
  const actions = useContext(ActionsCtx);
  if (!actions) throw new Error("useLiveTerminal must be used within LiveTerminalProvider");
  const tokenRef = useRef<symbol | null>(null);
  if (!tokenRef.current) tokenRef.current = Symbol("live-terminal");
  const containerRef = useRef<HTMLElement | null>(null);

  const attach = useCallback(
    (el: HTMLElement | null) => {
      containerRef.current = el;
      if (el && sessionId) actions.claim(sessionId, el, tokenRef.current as symbol);
    },
    [sessionId, actions],
  );

  useEffect(() => {
    if (sessionId && containerRef.current) {
      actions.claim(sessionId, containerRef.current, tokenRef.current as symbol);
    }
    return () => {
      if (sessionId) actions.release(sessionId, tokenRef.current as symbol);
    };
  }, [sessionId, actions]);

  const info = useSessionLive(sessionId);
  return {
    attach,
    getHandle: useCallback(
      () => (sessionId ? actions.getHandle(sessionId) : null),
      [sessionId, actions],
    ),
    connInfo: info.connInfo,
    displayState: info.displayState,
    agentNotice: info.agentNotice,
  };
}

/** Reactive live info for one session (connInfo/displayState/agentNotice); empty if not warm. */
export function useSessionLive(sessionId: string | null): SessionLive {
  const { live } = useContext(StateCtx);
  return (sessionId ? live[sessionId] : null) ?? EMPTY_SESSION_LIVE;
}

/** Connection state for a session, for indicators. */
export type SessionConnState = "connected" | "connecting" | "warm" | "off";
export function useSessionConnState(sessionId: string | null): SessionConnState {
  const { live, warm, claimed } = useContext(StateCtx);
  if (!sessionId || !warm[sessionId]) return "off";
  const sock = live[sessionId]?.connInfo?.socketState;
  if (sock === "open") return claimed[sessionId] ? "connected" : "warm";
  return "connecting";
}
