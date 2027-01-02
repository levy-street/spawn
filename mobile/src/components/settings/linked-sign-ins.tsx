import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { SettingsInfoRow } from "@/components/settings/settings-row";
import { SettingsSection } from "@/components/settings/settings-section";
import { Button } from "@/components/ui/button";
import { Confirm } from "@/components/ui/confirm";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Text } from "@/components/ui/text";
import { useToast } from "@/components/ui/toast";
import { ApiError } from "@/data/api/client";
import type { LinkedSignIn } from "@/data/api/schemas/auth";
import {
  useLinkedSignInsQuery,
  useRemoveLinkedSignInMutation,
} from "@/data/queries/linked-sign-ins";
import { spacing } from "@/theme";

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
}): React.JSX.Element {
  const toast = useToast();
  const linked = useLinkedSignInsQuery(accountId);
  const remove = useRemoveLinkedSignInMutation(accountId);
  // Kept after the answer, so the closing sheet still has its words.
  const [target, setTarget] = useState<LinkedSignIn | null>(null);
  const [confirming, setConfirming] = useState(false);
  // The row the server wants the password for, and why, in its words.
  const [asking, setAsking] = useState<{ row: LinkedSignIn; reason: string } | null>(null);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  const stopAsking = () => {
    setAsking(null);
    setPassword("");
    setError(null);
  };

  const removeRow = async (row: LinkedSignIn, withPassword?: string) => {
    setConfirming(false);
    setError(null);
    try {
      await remove.mutateAsync({
        id: row.id,
        ...(withPassword === undefined ? {} : { password: withPassword }),
      });
      stopAsking();
      toast.success(`${row.name} sign-in removed.`, { detail: "Other devices were signed out." });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Try again.";
      if (cause instanceof ApiError && cause.code === "password_required") {
        setAsking({ row, reason: message });
        return;
      }
      const gone = cause instanceof ApiError && cause.status === 404;
      if (gone) stopAsking();
      if (gone || withPassword === undefined) {
        toast.error("Could not remove this sign-in", { detail: message });
      } else {
        setError(message);
      }
    }
  };

  const unavailable = linked.error instanceof ApiError && linked.error.status === 404;

  return (
    <View>
      <SettingsSection
        description="Accounts at Google, Apple, GitHub or Microsoft that can sign in to this account."
        testID="linked-sign-ins"
        title="Linked sign-ins"
      >
        {linked.data?.map((row) => (
          <SettingsInfoRow
            hint={`${row.email}\n${usage(row)}`}
            key={row.id}
            label={row.name}
            trailing={
              <Button
                accessibilityLabel={`Remove ${row.name} ${row.email}`}
                disabled={remove.isPending}
                loading={remove.isPending && remove.variables.id === row.id}
                onPress={() => {
                  stopAsking();
                  setTarget(row);
                  setConfirming(true);
                }}
                size="sm"
                variant="secondary"
              >
                Remove
              </Button>
            }
          />
        ))}
        {linked.data?.length === 0 ? (
          <Text color="mutedForeground">No linked sign-ins.</Text>
        ) : null}
        {linked.data === undefined && unavailable ? (
          <Text color="mutedForeground">Not available on this server yet.</Text>
        ) : null}
        {linked.data === undefined && linked.isError && !unavailable ? (
          <View style={styles.form}>
            <Text accessibilityRole="alert" color="destructive">
              Could not load linked sign-ins.
            </Text>
            <Button
              loading={linked.isFetching}
              onPress={() => void linked.refetch()}
              size="sm"
              variant="secondary"
            >
              Try again
            </Button>
          </View>
        ) : null}
        {linked.isPending ? (
          <Skeleton style={styles.skeleton} testID="linked-sign-ins-loading" />
        ) : null}
        {asking !== null ? (
          <View style={styles.form} testID="linked-sign-in-password">
            <Text accessibilityLiveRegion="polite">{asking.reason}</Text>
            <Field error={error} label="Account password">
              <Input
                autoFocus
                editable={!remove.isPending}
                onChangeText={setPassword}
                purpose="password"
                value={password}
              />
            </Field>
            <View style={styles.actions}>
              <Button
                disabled={password === ""}
                loading={remove.isPending}
                onPress={() => void removeRow(asking.row, password)}
                variant="destructive"
              >
                {`Remove ${asking.row.name} sign-in`}
              </Button>
              <Button disabled={remove.isPending} onPress={stopAsking} variant="secondary">
                Cancel
              </Button>
            </View>
          </View>
        ) : null}
      </SettingsSection>
      <Confirm
        confirmLabel="Remove"
        description={target === null ? "" : removalWarning(target, accountEmail)}
        destructive
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          if (target !== null) void removeRow(target);
        }}
        title={`Remove ${target?.name} sign-in?`}
        visible={confirming}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing[2],
  },
  form: {
    gap: spacing[3],
  },
  skeleton: {
    height: spacing[12],
  },
});
