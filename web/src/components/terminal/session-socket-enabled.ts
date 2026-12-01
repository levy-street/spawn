import type { SessionStatus } from "@/lib/api";

/**
 * Whether a terminal's session socket attaches at all.
 *
 * Every field is required, so the terminal cannot leave one out: a session
 * the server has answered is gone (`sessionGone`, #189) is never attached to
 * again, and neither is one whose row says it exited or was killed.
 */
export function sessionSocketEnabled(terminal: {
  /** The terminal wants its channel (it has a size, or started without one). */
  wanted: boolean;
  /** The server has answered that the session does not exist. */
  sessionGone: boolean;
  /** The host's shared connection is known. */
  connected: boolean;
  /** The session's status, as its row says; undefined until the row loads. */
  status: SessionStatus | undefined;
}): boolean {
  return (
    terminal.wanted &&
    !terminal.sessionGone &&
    terminal.connected &&
    terminal.status !== "exited" &&
    terminal.status !== "killed"
  );
}
