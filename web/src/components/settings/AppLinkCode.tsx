"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError, account } from "@/lib/api";

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function AppLinkCode() {
  const [open, setOpen] = useState(false);
  const [domain, setDomain] = useState("");
  const [note, setNote] = useState("");
  const audience = domain
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/$/, "");
  const valid = audience.length <= 253 && DOMAIN.test(audience);
  const { data, error, mutate, isPending, reset } = useMutation({
    mutationFn: account.createIdentityCode,
    retry: false,
    gcTime: 0,
    networkMode: "always",
  });
  useEffect(() => {
    if (!data) return;
    const timeout = setTimeout(() => {
      reset();
      setNote("Code expired. Create a new one to continue.");
    }, data.expires_in * 1000);
    return () => clearTimeout(timeout);
  }, [data, reset]);
  function close() {
    setOpen(false);
    setDomain("");
    setNote("");
    reset();
  }
  async function copy() {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.code);
      setNote("Code copied.");
    } catch {
      setNote("Select the code and copy it manually.");
    }
  }
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div>
        <p className="text-sm font-medium">Account linking</p>
        <p className="text-sm text-muted-foreground">
          Let another app identify you across your hosts. The app gets an ID unique to its domain
          and no access to your terminals or files.
        </p>
      </div>
      {!open ? (
        <Button type="button" variant="secondary" onClick={() => setOpen(true)}>
          Link an app
        </Button>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid || isPending || data) return;
            setNote("");
            mutate(audience);
          }}
        >
          {data ? (
            <>
              <p className="text-sm">
                Paste this code only into <strong>{audience}</strong>. It works once and expires in
                five minutes.
              </p>
              <code className="block select-all break-all rounded bg-muted p-2 text-sm">
                {data.code}
              </code>
            </>
          ) : (
            <div className="space-y-2">
              <Label htmlFor="app-domain">App domain</Label>
              <Input
                id="app-domain"
                value={domain}
                onChange={(e) => {
                  setDomain(e.target.value);
                  setNote("");
                  if (error) reset();
                }}
                disabled={isPending}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder="app.example.com"
                inputMode="url"
                maxLength={262}
              />
              <p className="text-xs text-muted-foreground">
                {domain.trim() && !valid
                  ? "Enter a domain such as app.example.com, without a path."
                  : "Use the domain shown by the app you want to link."}
              </p>
            </div>
          )}
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error instanceof ApiError && error.status === 404
                ? "This server does not support account linking yet."
                : error instanceof ApiError && error.status === 403
                  ? "Confirm your email before linking an app."
                  : "Could not create a code. Try again."}
            </p>
          )}
          {note && (
            <p className="text-sm text-muted-foreground" role="status">
              {note}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {data ? (
              <Button key="copy" type="button" onClick={() => void copy()}>
                Copy code
              </Button>
            ) : (
              <Button key="create" type="submit" disabled={!valid || isPending}>
                {isPending ? "Creating…" : "Create code"}
              </Button>
            )}
            <Button type="button" onClick={close} variant="secondary">
              {data ? "Done" : "Cancel"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
