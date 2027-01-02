"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { confirm as confirmAction } from "@/components/ui/confirm";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { ApiError, auth, type LinkedSignIn } from "@/lib/api";

function usage(row: LinkedSignIn): string {
  const added = `added ${new Date(row.created_at).toLocaleDateString()}`;
  return row.last_login_at === null
    ? added
    : `${added} · last used ${new Date(row.last_login_at).toLocaleDateString()}`;
}

function removalWarning(row: LinkedSignIn, accountEmail: string): string {
  const ownAddress =
    row.email.toLowerCase() === accountEmail.toLowerCase()
      ? ` It uses this account's own email address, so removing it does not keep it out: signing in with ${row.name} can link it again.`
      : "";
  return `${row.email} will be unlinked from this account.${ownAddress} Every other browser and phone signed in to this account will be signed out. This one stays signed in.`;
}

/** Provider accounts that can sign in to this one, each with a way to end that. */
export function LinkedSignIns({
  accountId,
  accountEmail,
}: {
  accountId: string;
  accountEmail: string;
}) {
  const queryClient = useQueryClient();
  const queryKey = ["linked-sign-ins", accountId];
  const linked = useQuery({
    queryKey,
    queryFn: () => auth.linkedSignIns(),
    retry: false,
    refetchOnMount: "always",
  });
  // The row the server wants the password for, and why, in its words.
  const [asking, setAsking] = useState<{ row: LinkedSignIn; reason: string } | null>(null);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  const stopAsking = () => {
    setAsking(null);
    setPassword("");
    setError(null);
  };

  const remove = useMutation({
    mutationFn: ({ row, password }: { row: LinkedSignIn; password?: string }) =>
      auth.removeLinkedSignIn(row.id, password),
    onSuccess: (_result, { row }) => {
      stopAsking();
      toast(`${row.name} sign-in removed.`, { detail: "Other devices were signed out." });
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (cause, { row, password }) => {
      const message = cause instanceof ApiError ? cause.message : "Could not remove this sign-in.";
      if (cause instanceof ApiError && cause.code === "password_required") {
        setAsking({ row, reason: message });
        return;
      }
      // Already removed from somewhere else.
      const gone = cause instanceof ApiError && cause.status === 404;
      if (gone) {
        stopAsking();
        void queryClient.invalidateQueries({ queryKey });
      }
      if (gone || password === undefined) toast.error(message);
      else setError(message);
    },
  });

  const requestRemove = async (row: LinkedSignIn) => {
    stopAsking();
    const accepted = await confirmAction({
      title: `Remove ${row.name} sign-in?`,
      body: removalWarning(row, accountEmail),
      confirmLabel: "Remove",
      cancelLabel: "Cancel",
      destructive: true,
    });
    if (accepted) remove.mutate({ row });
  };

  const unavailable = linked.error instanceof ApiError && linked.error.status === 404;

  return (
    <div className="space-y-3 rounded-md border border-border p-3" data-testid="linked-sign-ins">
      <div>
        <p className="text-sm font-medium">Linked sign-ins</p>
        <p className="text-sm text-muted-foreground">
          Accounts at Google, Apple, GitHub or Microsoft that can sign in to this account.
        </p>
      </div>
      {linked.data !== undefined ? (
        linked.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No linked sign-ins.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {linked.data.map((row) => (
              <li key={row.id} className="flex items-center justify-between gap-2 text-sm">
                <span className="min-w-0">
                  <span className="block truncate">
                    {row.name} <span className="text-muted-foreground">{row.email}</span>
                  </span>
                  <span className="block text-xs text-muted-foreground">{usage(row)}</span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="shrink-0"
                  aria-label={`Remove ${row.name} ${row.email}`}
                  disabled={remove.isPending}
                  onClick={() => void requestRemove(row)}
                >
                  {remove.isPending && remove.variables.row.id === row.id ? "Removing…" : "Remove"}
                </Button>
              </li>
            ))}
          </ul>
        )
      ) : unavailable ? (
        <p className="text-sm text-muted-foreground">Not available on this server yet.</p>
      ) : linked.isError ? (
        <div className="flex items-center gap-2">
          <p className="text-sm text-destructive" role="alert">
            Could not load linked sign-ins.
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={linked.isFetching}
            onClick={() => void linked.refetch()}
          >
            Try again
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      )}
      {asking !== null && (
        <form
          className="space-y-3"
          data-testid="linked-sign-in-password"
          onSubmit={(event) => {
            event.preventDefault();
            setError(null);
            remove.mutate({ row: asking.row, password });
          }}
        >
          <p className="text-sm" role="status">
            {asking.reason}
          </p>
          <div className="space-y-1">
            <Label htmlFor="linked-sign-in-password">Account password</Label>
            <Input
              id="linked-sign-in-password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={remove.isPending}
            />
          </div>
          {error !== null && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              variant="destructive"
              disabled={password === "" || remove.isPending}
            >
              {remove.isPending ? "Removing…" : `Remove ${asking.row.name} sign-in`}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={remove.isPending}
              onClick={stopAsking}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
