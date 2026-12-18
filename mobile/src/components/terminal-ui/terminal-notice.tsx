import { StyleSheet, View } from "react-native";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Text } from "@/components/ui/text";
import { layer, useTheme } from "@/theme";

export interface TerminalNoticeAction {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** What a screen reader says for the action, when the label is too short
   *  to name it on its own ("Restart" → "Restart Claude Code"). */
  accessibilityLabel?: string;
}

/**
 * A remark over the terminal. Most retire themselves and sit centred above
 * the bottom edge. One that can stay up for days — "the agent installed an
 * update" — is `compact`: a small chip in the top right corner, off the
 * agent's prompt and clear of the key bar, with its action at secondary
 * weight and a Dismiss (`onDismiss`), so the answer is a tap but never in the
 * way. Neither takes the keyboard.
 */
export function TerminalNotice({
  message,
  action,
  compact = false,
  onDismiss,
  accessibilityMessage,
}: {
  message: string | null;
  action?: TerminalNoticeAction | null;
  compact?: boolean;
  onDismiss?: () => void;
  /** The whole sentence behind a short `message`, for screen readers. */
  accessibilityMessage?: string;
}): React.JSX.Element | null {
  const theme = useTheme();
  if (!message) return null;
  return (
    <View
      accessibilityLiveRegion="polite"
      testID={compact ? "terminal-notice-compact" : "terminal-notice"}
      style={[
        styles.notice,
        compact
          ? {
              alignSelf: "flex-end",
              // Restart and Dismiss are 44 pt controls (Dismiss draws 36 pt)
              // and each Button reaches 4 pt past its edge (hitSlop), so a
              // 12 pt gap leaves 4 pt between their touch areas: no tap
              // can land on both.
              gap: theme.space(3),
              paddingLeft: theme.space(3),
              paddingRight: theme.space(1),
              paddingVertical: theme.space(1),
              right: theme.space(3),
              top: theme.space(3),
            }
          : {
              alignSelf: "center",
              bottom: theme.space(3),
              gap: theme.space(2),
              paddingHorizontal: theme.space(3),
              paddingVertical: theme.space(2),
            },
        {
          backgroundColor: theme.colors.popover,
          borderRadius: theme.radii.md,
          zIndex: layer.floatingChrome,
        },
      ]}
    >
      <Text
        {...(accessibilityMessage === undefined
          ? {}
          : { accessibilityLabel: accessibilityMessage })}
        color={compact ? "mutedForeground" : "foreground"}
        numberOfLines={compact ? 1 : 2}
        style={styles.message}
        variant="caption"
      >
        {message}
      </Text>
      {action ? (
        <Button
          {...(action.accessibilityLabel === undefined
            ? {}
            : { accessibilityLabel: action.accessibilityLabel })}
          disabled={action.disabled ?? false}
          onPress={action.onPress}
          size="sm"
          testID="terminal-notice-action"
          variant={compact ? "outline" : "default"}
        >
          {action.label}
        </Button>
      ) : null}
      {onDismiss ? (
        <IconButton
          accessibilityLabel="Dismiss"
          icon="X"
          onPress={onDismiss}
          size="sm"
          testID="terminal-notice-dismiss"
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  message: {
    flexShrink: 1,
  },
  notice: {
    alignItems: "center",
    flexDirection: "row",
    maxWidth: "90%",
    position: "absolute",
  },
});
