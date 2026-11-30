import { CANNOT_OPEN_MESSAGE, REBUILDING_MESSAGE } from "./channel-watch";
import type { DaemonSnapshot } from "./daemon-connection";

export type HostLiveTone = "active" | "warning" | "offline";

export type HostLiveStatus = {
  tone: HostLiveTone;
  /** Short, for a tooltip or a dot's label. */
  label: string;
  /** Set when the connection needs attention rather than just time. */
  problem: string | null;
  /** True while this device is not connected to a host the server sees online. */
  reconnecting: boolean;
};

/**
 * What a host's dot says, from what this device can actually reach rather
 * than only what the server last heard. The server's word decides offline;
 * this device's connection decides whether an online host is reachable from
 * here right now, which is what a person typing into it needs to know.
 */
export function hostLiveStatus(
  host: { name: string; status: string },
  snapshot: Pick<DaemonSnapshot, "state" | "error" | "rebuilding" | "cannotOpen"> | null,
): HostLiveStatus {
  if (host.status !== "online") {
    return {
      tone: "offline",
      label: `${host.name} is offline`,
      problem: null,
      reconnecting: false,
    };
  }
  // Three replacements in a row have not given this host a connection that
  // works: say so, with Retry, even while it reads as ready, since a ready
  // peer can still open nothing. A verdict to show still comes first.
  if (snapshot?.cannotOpen && !snapshot.error && snapshot.state !== "unauthorized") {
    return {
      tone: "warning",
      label: CANNOT_OPEN_MESSAGE,
      problem: CANNOT_OPEN_MESSAGE,
      reconnecting: true,
    };
  }
  if (!snapshot || snapshot.state === "ready") {
    return {
      tone: "active",
      label: `Connected to ${host.name}`,
      problem: null,
      reconnecting: false,
    };
  }
  if (snapshot.error || snapshot.state === "error" || snapshot.state === "unauthorized") {
    const problem = snapshot.error ?? `Can't reach ${host.name} from this device.`;
    return { tone: "warning", label: problem, problem, reconnecting: true };
  }
  // Being replaced because nothing new opened on it (channel-watch.ts): the
  // row says why, as the phone's host card does.
  if (snapshot.rebuilding) {
    return {
      tone: "warning",
      label: REBUILDING_MESSAGE,
      problem: REBUILDING_MESSAGE,
      reconnecting: true,
    };
  }
  return {
    tone: "warning",
    label: `Reconnecting to ${host.name}…`,
    problem: null,
    reconnecting: true,
  };
}
