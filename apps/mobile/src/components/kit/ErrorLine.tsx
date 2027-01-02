import { useState } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { copyText } from "../../lib/clipboard";
import { plainError } from "../../lib/plain-error";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Icon } from "./Icon";
import { Text } from "./Text";

export interface ErrorLineProps {
  /** Error object, string, or PlainError. Renders nothing when empty/nullish. */
  error: unknown;
  subject?: string;
  isHub?: boolean;
  onRetry?: () => void;
  retrying?: boolean;
  onDismiss?: () => void;
  style?: StyleProp<ViewStyle>;
}

/**
 * Single shared error presentation: one short line in plain words,
 * with quiet "Try again" and "Details" actions. Never shows raw JSON.
 */
export function ErrorLine({
  error,
  subject,
  isHub,
  onRetry,
  retrying = false,
  onDismiss,
  style,
}: ErrorLineProps) {
  const c = useThemeColors();
  const [showDetails, setShowDetails] = useState(false);
  const [copied, setCopied] = useState(false);

  if (error === undefined || error === null || error === "") return null;

  const resolved = plainError(error, { subject, isHub });

  return (
    <View accessibilityRole="alert" style={[styles.wrap, { backgroundColor: c.dangerSoft, borderRadius: radius.sm }, style]}>
      <View style={styles.topRow}>
        <View style={styles.iconWrap}>
          <Icon name="alert-circle" size={16} color={c.danger} />
        </View>
        <View style={styles.content}>
          <Text variant="meta" numberOfLines={2}>
            {resolved.message}
          </Text>
          {(onRetry || resolved.details || onDismiss) ? (
            <View style={styles.actions}>
              {onRetry ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Try again"
                  disabled={retrying}
                  hitSlop={8}
                  onPress={onRetry}
                >
                  <Text variant="meta" weight="medium" tone="accent" style={retrying ? styles.dim : undefined}>
                    {retrying ? "Trying…" : "Try again"}
                  </Text>
                </Pressable>
              ) : null}
              {resolved.details ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={showDetails ? "Hide details" : "Details"}
                  hitSlop={8}
                  onPress={() => setShowDetails((prev) => !prev)}
                >
                  <Text variant="meta" tone="muted">
                    {showDetails ? "Hide details" : "Details"}
                  </Text>
                </Pressable>
              ) : null}
              {onDismiss ? (
                <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={8} onPress={onDismiss}>
                  <Text variant="meta" tone="muted">
                    Dismiss
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      </View>

      {showDetails && resolved.details ? (
        <View style={[styles.detailsBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
          <Text variant="caption" tone="muted" mono selectable>
            {resolved.details}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy details"
            hitSlop={8}
            onPress={async () => {
              const ok = await copyText(resolved.details!);
              if (ok) {
                setCopied(true);
                setTimeout(() => setCopied(false), 1800);
              }
            }}
            style={styles.copyBtn}
          >
            <Text variant="caption" weight="medium" tone="accent">
              {copied ? "Copied" : "Copy details"}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: space.md,
    paddingVertical: 10,
    gap: space.sm,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm,
  },
  iconWrap: {
    paddingTop: 1,
  },
  content: {
    flex: 1,
    minWidth: 0,
    gap: space.xs,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.gutter,
  },
  dim: {
    opacity: 0.5,
  },
  detailsBox: {
    padding: 10,
    gap: space.sm,
  },
  copyBtn: {
    alignSelf: "flex-start",
  },
});
