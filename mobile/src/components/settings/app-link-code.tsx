import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Text } from "@/components/ui/text";
import { ApiError } from "@/data/api/client";
import { useIdentityCode } from "@/data/queries/identity-code";
import { spacing } from "@/theme";

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function AppLinkCode(): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [domain, setDomain] = useState("");
  const [note, setNote] = useState("");
  const audience = domain
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/$/, "");
  const valid = audience.length <= 253 && DOMAIN.test(audience);
  const { data, error, mutate, isPending, reset } = useIdentityCode();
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
    const copied = await Clipboard.setStringAsync(data.code).catch(() => false);
    setNote(copied ? "Code copied." : "Select the code and copy it manually.");
  }
  return (
    <Card variant="flat">
      <View style={styles.container}>
        <Text variant="label">Account linking</Text>
        <Text color="mutedForeground" variant="body">
          Let another app identify you across your hosts. The app gets an ID unique to its domain
          and no access to your terminals or files.
        </Text>
        {!open ? (
          <Button variant="secondary" onPress={() => setOpen(true)}>
            Link an app
          </Button>
        ) : (
          <>
            {data ? (
              <>
                <Text variant="body">
                  Paste this code only into {audience}. It works once and expires in five minutes.
                </Text>
                <Text variant="mono" selectable>
                  {data.code}
                </Text>
              </>
            ) : (
              <>
                <Field label="App domain">
                  <Input
                    purpose="url"
                    placeholder="app.example.com"
                    value={domain}
                    editable={!isPending}
                    maxLength={262}
                    onChangeText={(text) => {
                      setDomain(text);
                      setNote("");
                      if (error) reset();
                    }}
                  />
                </Field>
                <Text variant="caption" color="mutedForeground">
                  {domain.trim() && !valid
                    ? "Enter a domain such as app.example.com, without a path."
                    : "Use the domain shown by the app you want to link."}
                </Text>
              </>
            )}
            {error ? (
              <Text color="destructive" accessibilityRole="alert">
                {error instanceof ApiError && error.status === 404
                  ? "This server does not support account linking yet."
                  : error instanceof ApiError && error.status === 403
                    ? "Confirm your email before linking an app."
                    : "Could not create a code. Try again."}
              </Text>
            ) : null}
            {note ? (
              <Text color="mutedForeground" accessibilityLiveRegion="polite">
                {note}
              </Text>
            ) : null}
            {data ? (
              <Button onPress={() => void copy()}>Copy code</Button>
            ) : (
              <Button
                disabled={!valid || isPending}
                loading={isPending}
                onPress={() => {
                  setNote("");
                  mutate(audience);
                }}
              >
                {isPending ? "Creating…" : "Create code"}
              </Button>
            )}
            <Button variant="secondary" onPress={close}>
              {data ? "Done" : "Cancel"}
            </Button>
          </>
        )}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({ container: { gap: spacing[3] } });
