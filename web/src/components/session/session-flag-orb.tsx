"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, X } from "lucide-react";

import {
  DROPDOWN_ITEM_CLASS,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { type Session, sessions } from "@/lib/api";
import {
  SESSION_FLAG_LABEL,
  SESSION_FLAG_MARKED_LABEL,
  SESSION_FLAGS,
  type SessionFlag,
} from "@/lib/sessions";
import { cn } from "@/lib/utils";

/**
 * The owner's marks are solid dots, and the automatic attention badges are
 * soft number pills: the same three hues, told apart by shape.
 */
const FLAG_DOT_CLASS: Record<SessionFlag, string> = {
  fine: "bg-success",
  attention: "bg-warning",
  urgent: "bg-destructive",
};

/** A solid dot in a mark's colour: on the orb, in its menu, on a tab. */
export function FlagDot({
  flag,
  label,
  className,
}: {
  flag: SessionFlag;
  /** Says what the dot means where it stands alone; omitted inside a labelled control. */
  label?: string;
  className?: string;
}) {
  const classes = cn("inline-block size-2 shrink-0 rounded-full", FLAG_DOT_CLASS[flag], className);
  return label ? (
    <span role="img" aria-label={label} title={label} className={classes} />
  ) : (
    <span aria-hidden className={classes} />
  );
}

/** What a tab or sidebar row says about the worst mark behind it. */
export function flagSummaryLabel(flag: Exclude<SessionFlag, "fine">): string {
  return flag === "urgent"
    ? "A window is marked urgent"
    : "A window is marked as needing attention";
}

/**
 * The orb on a window's header: the owner's own mark on it — fine, needs
 * attention, urgent — or a hollow ring when there is none. Marking a window
 * fine also clears its automatic badge until it does something new.
 */
export function SessionFlagOrb({
  session,
  onError,
  inPaneHeader = false,
}: {
  session: Session;
  onError?: (message: string | null) => void;
  /**
   * On a grid pane's header (`@container/pane-header`). A pane at its
   * narrowest has about 130 to 170 px for the whole bar, so below 240 px the
   * empty ring stands down for the name and a mark shrinks to its dot.
   */
  inPaneHeader?: boolean;
}) {
  const queryClient = useQueryClient();
  const flagM = useMutation({
    mutationFn: (flag: SessionFlag | null) => sessions.update(session.id, { flag }),
    onSuccess: (saved) => {
      queryClient.setQueryData(["session", saved.id], saved);
      queryClient.setQueryData<Session[]>(["sessions"], (current) =>
        current?.map((item) => (item.id === saved.id ? saved : item)),
      );
      onError?.(null);
    },
    onError: (error) => onError?.(`Could not mark this window: ${String(error)}`),
  });
  // Show the choice at once; the server's answer replaces it.
  const flag = flagM.isPending ? (flagM.variables ?? null) : session.flag;
  const label = flag ? SESSION_FLAG_MARKED_LABEL[flag] : "Not marked";

  return (
    <DropdownMenu
      align="end"
      className={cn(
        "shrink-0",
        inPaneHeader &&
          (flag ? "@max-[240px]/pane-header:-mx-1" : "@max-[240px]/pane-header:hidden"),
      )}
      renderTrigger={(props) => (
        <button
          {...props}
          type="button"
          aria-label={`${label}. Change mark`}
          title={`${label} · Mark this window`}
          className={cn(
            "group/orb grid size-7 shrink-0 place-items-center rounded-md transition-colors hover:bg-accent",
            inPaneHeader && "@max-[240px]/pane-header:w-4",
          )}
        >
          {flag ? (
            <FlagDot flag={flag} className="size-2.5" />
          ) : (
            <span
              aria-hidden
              className="size-2.5 rounded-full border border-muted-foreground/50 transition-colors group-hover/orb:border-foreground"
            />
          )}
        </button>
      )}
    >
      {/* One of three, so radios: the shared item only draws checkboxes, and
          its row shape is exported for an item like this. The menu closes on
          any click inside it. */}
      {SESSION_FLAGS.map((option) => (
        <button
          key={option}
          type="button"
          role="menuitemradio"
          aria-checked={flag === option}
          onClick={() => flagM.mutate(option)}
          className={DROPDOWN_ITEM_CLASS}
        >
          <span className="grid size-4 place-items-center" aria-hidden>
            <FlagDot flag={option} className="size-2.5" />
          </span>
          {SESSION_FLAG_LABEL[option]}
          {flag === option && <Check className="ml-auto size-4" aria-hidden />}
        </button>
      ))}
      {flag && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => flagM.mutate(null)}>
            <X className="size-4" aria-hidden />
            Clear mark
          </DropdownMenuItem>
        </>
      )}
    </DropdownMenu>
  );
}
