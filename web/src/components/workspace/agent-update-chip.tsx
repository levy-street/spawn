"use client";

import { RotateCcw, X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { agentDisplayName } from "@/components/icons/AgentIcon";
import type { AgentNotice } from "@/lib/agent-notice";
import {
  agentUpdateDismissalsVersion,
  agentUpdateRunKey,
  dismissAgentUpdate,
  isAgentUpdateDismissed,
  subscribeAgentUpdateDismissals,
} from "@/lib/agent-update-dismissals";
import type { Session } from "@/lib/api";
import { sessionAtShell } from "@/lib/sessions";

/**
 * The agent's own status bar says it has updated itself and needs
 * relaunching. Agents keep that line up for as long as they run, which for a
 * long-running one is days, so this is a small chip in the terminal's top
 * right corner rather than a call to action across it: "Update installed", a
 * quiet Restart (one press: quit, relaunch on the new version, resume the
 * conversation) and a Dismiss. In a pane too narrow for the words it is the
 * two icon buttons. Kept off the bottom rows, where the agent's prompt and
 * that status bar live, and laid over the terminal without moving it. Only
 * while an agent holds the foreground of a running session: a notice left on
 * screen by one that has quit names nothing to restart.
 *
 * It sits one row down from the corner: the terminal's own status chip
 * ("reconnecting…", an upload) owns `right-2 top-2`, and whether it is
 * showing is the terminal's to know, not this pane's.
 *
 * Dismiss hides it for this run of the agent in this window and nothing more
 * (`lib/agent-update-dismissals.ts` says why per run). The window's menu
 * still has Restart.
 */
export function AgentUpdateChip({
  session,
  agentNotice,
  restarting,
  onRestart,
}: {
  session: Session;
  agentNotice: AgentNotice | null;
  restarting: boolean;
  onRestart: () => void;
}) {
  useSyncExternalStore(
    subscribeAgentUpdateDismissals,
    agentUpdateDismissalsVersion,
    agentUpdateDismissalsVersion,
  );
  if (agentNotice !== "update_installed") return null;
  if (session.status !== "running" || sessionAtShell(session)) return null;
  const run = agentUpdateRunKey(session.id, session.started_at);
  if (isAgentUpdateDismissed(run)) return null;
  const agent = agentDisplayName(session.foreground_command);
  const sentence = `${agent} installed an update.`;
  return (
    <div
      role="status"
      title={sentence}
      data-testid="agent-update-chip"
      className="absolute right-2 top-9 z-20 flex max-w-[calc(100%-1rem)] items-center gap-1 rounded-md border border-border bg-popover py-0.5 pr-0.5 pl-1 text-xs shadow-sm @xs/term:pl-2"
    >
      <span className="sr-only">{sentence}</span>
      <span aria-hidden className="hidden truncate text-muted-foreground @xs/term:inline">
        Update installed
      </span>
      <button
        type="button"
        aria-label={restarting ? "Restarting…" : `Restart ${agent}`}
        disabled={restarting}
        onClick={onRestart}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-foreground transition-colors hover:bg-accent disabled:opacity-50"
      >
        <RotateCcw className="size-3.5" aria-hidden />
        <span aria-hidden className="hidden @xs/term:inline">
          {restarting ? "Restarting…" : "Restart"}
        </span>
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        // Leaves keyboard focus in the terminal.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => dismissAgentUpdate(run)}
        className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}
