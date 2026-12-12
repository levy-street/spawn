import { useState } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Menu, type MenuEntry } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { useSetSessionFlag } from "@/data/queries/terminal";
import {
  SESSION_FLAG_LABEL,
  SESSION_FLAG_MARKED_LABEL,
  SESSION_FLAGS,
  type SessionFlag,
} from "@/data/selectors/session";
import type { Session } from "@/data/types/domain";
import { type Colors, useTheme } from "@/theme";
import { sizing } from "@/theme/sizing";

/**
 * The owner's marks are solid dots, and the automatic attention badges are
 * soft number plates: the same three hues, told apart by shape. The browser
 * draws them the same way (web components/session/session-flag-orb.tsx).
 */
const FLAG_COLOR: Record<SessionFlag, keyof Colors> = {
  fine: "success",
  attention: "warning",
  urgent: "destructive",
};

const DOT_SIZE = 10;

/** A solid dot in a mark's colour: on the orb, in its menu, on a tab. */
export function FlagDot({
  flag,
  accessibilityLabel,
  size = DOT_SIZE,
  style,
  testID,
}: {
  flag: SessionFlag;
  /** Says what the dot means where it stands alone; omitted inside a labelled control. */
  accessibilityLabel?: string;
  size?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}): React.JSX.Element {
  const theme = useTheme();
  return (
    <View
      accessibilityLabel={accessibilityLabel}
      accessibilityRole={accessibilityLabel ? "image" : undefined}
      accessible={accessibilityLabel !== undefined}
      style={[
        { backgroundColor: theme.colors[FLAG_COLOR[flag]], borderRadius: size / 2, height: size },
        { width: size },
        style,
      ]}
      testID={testID}
    />
  );
}

/**
 * The orb on a window's header: the owner's own mark on it — fine, needs
 * attention, urgent — or a hollow ring when there is none. Marking a window
 * fine also clears its automatic badge until it does something new.
 */
export function SessionFlagOrb({
  session,
  onMenuVisibilityChange,
}: {
  session: Session;
  /** Reported so the terminal can stand the keyboard down under the menu. */
  onMenuVisibilityChange?: (visible: boolean) => void;
}): React.JSX.Element {
  const theme = useTheme();
  const toast = useToast();
  const setFlag = useSetSessionFlag(session.id);
  const [menuVisible, setMenuVisible] = useState(false);
  // Show the choice at once; the server's answer replaces it.
  const flag = setFlag.isPending ? (setFlag.variables ?? null) : session.flag;
  const label = flag ? SESSION_FLAG_MARKED_LABEL[flag] : "Not marked";

  const showMenu = (visible: boolean): void => {
    setMenuVisible(visible);
    onMenuVisibilityChange?.(visible);
  };
  const choose = (next: SessionFlag | null): void => {
    showMenu(false);
    setFlag.mutate(next, {
      onError: (error) =>
        toast.error("Could not mark this window", {
          detail: error instanceof Error ? error.message : "The server did not answer.",
        }),
    });
  };

  const entries: MenuEntry[] = SESSION_FLAGS.map((option) => ({
    id: `flag-${option}`,
    label: SESSION_FLAG_LABEL[option],
    ...(flag === option ? { detail: "Current mark" } : {}),
    icon: (
      <View style={styles.menuIcon}>
        <FlagDot flag={option} />
      </View>
    ),
    onPress: () => choose(option),
  }));
  if (flag) {
    entries.push(
      { id: "flag-separator", type: "separator" },
      {
        id: "flag-clear",
        label: "Clear mark",
        icon: <Icon color="popoverForeground" name="X" size={sizing.control.icon} />,
        onPress: () => choose(null),
      },
    );
  }

  return (
    <>
      <Button
        accessibilityHint="Mark this window fine, needing attention or urgent"
        accessibilityLabel={label}
        onPress={() => showMenu(true)}
        size="lg"
        style={styles.orb}
        testID={`session-flag-orb-${session.id}`}
        variant="ghost"
      >
        {flag ? (
          <FlagDot flag={flag} size={12} testID={`session-flag-orb-${session.id}-${flag}`} />
        ) : (
          <View
            style={[styles.ring, { borderColor: theme.colors.mutedForeground }]}
            testID={`session-flag-orb-${session.id}-none`}
          />
        )}
      </Button>
      <Menu
        accessibilityLabel="Mark this window"
        entries={entries}
        onDismiss={() => showMenu(false)}
        visible={menuVisible}
      />
    </>
  );
}

const styles = StyleSheet.create({
  menuIcon: {
    alignItems: "center",
    height: sizing.control.icon,
    justifyContent: "center",
    width: sizing.control.icon,
  },
  orb: {
    height: sizing.control.minimumTouchTarget,
    paddingHorizontal: 0,
    width: sizing.control.minimumTouchTarget,
  },
  ring: {
    borderRadius: 6,
    borderWidth: 1.5,
    height: 12,
    opacity: 0.6,
    width: 12,
  },
});
