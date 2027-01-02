import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { AppNewsBannerDto, AppOrigin, Conflict, ConflictResolutionAnswer } from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, ErrorLine, Icon, IconButton, StatusDot, Text } from "../kit";
import { displayValue, formatUpdateDate, isRealUpdateWords } from "./types";

/** Quiet strip shown when the person went back from a company release R. */
export function AppHeldBackBanner({
  origin,
  offline,
  onUpdate,
}: {
  origin: AppOrigin;
  offline: boolean;
  onUpdate: () => void;
}) {
  const c = useThemeColors();
  const heldBackR = origin.heldBackFromRelease;
  if (heldBackR === undefined) return null;
  const offeredR = origin.offeredRelease;
  const text =
    offeredR && offeredR > heldBackR
      ? `You went back from version ${heldBackR}. Version ${offeredR} is available.`
      : `You went back from version ${heldBackR}.`;

  return (
    <View
      accessibilityRole="alert"
      style={[styles.heldBack, { backgroundColor: c.surface, borderRadius: radius.sm }]}
    >
      <Text variant="meta" style={styles.flex1}>{text}</Text>
      <Button size="sm" tone="secondary" label="Update" disabled={offline} onPress={onUpdate} />
    </View>
  );
}

function summarizeValue(val: unknown): string {
  if (val === undefined) return "Removed";
  if (val === null) return "Empty";
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return displayValue(val);
  }
  if (Array.isArray(val)) return `${val.length} item${val.length === 1 ? "" : "s"}`;
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    const named = rec.label ?? rec.title ?? rec.name ?? rec.text;
    if (typeof named === "string" && named.trim()) return named.trim();
    const keys = Object.keys(rec).slice(0, 3);
    return keys.length ? keys.join(", ") : "Updated";
  }
  return String(val);
}

/**
 * Compact one-line update news above the page:
 * "New: a priority filter" — tap to expand details, "See history", or "Go back".
 */
export function AppNewsBanner({
  news,
  offline,
  onSeeHistory,
  onGoBack,
  onDismiss,
}: {
  news: AppNewsBannerDto;
  offline: boolean;
  onSeeHistory: () => void;
  onGoBack: () => void;
  onDismiss: () => void;
}) {
  const c = useThemeColors();
  const [expanded, setExpanded] = useState(false);

  if (news.dismissedAt || !isRealUpdateWords(news.words)) return null;

  return (
    <View
      accessibilityRole="alert"
      style={[styles.newsBox, { backgroundColor: c.accentSoft, borderRadius: radius.sm }]}
    >
      <View style={styles.newsHead}>
        <StatusDot tone="accent" size={7} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`New: ${news.words}`}
          style={styles.newsTap}
          onPress={() => setExpanded((v) => !v)}
        >
          <Text variant="meta" numberOfLines={expanded ? undefined : 1}>
            <Text variant="meta" weight="semibold" tone="accent">New: </Text>
            {news.words}
          </Text>
        </Pressable>
        <IconButton
          icon="close"
          size="sm"
          iconSize={15}
          color={c.subtle}
          accessibilityLabel="Dismiss news"
          onPress={onDismiss}
        />
      </View>

      {expanded ? (
        <View style={styles.newsExpanded}>
          <Text variant="caption" tone="muted">Updated {formatUpdateDate(news.at)}</Text>
          <View style={styles.actions}>
            <Button size="sm" tone="ghost" label="See history" onPress={onSeeHistory} />
            <Button size="sm" tone="secondary" label="Go back" disabled={offline} onPress={onGoBack} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Compact one-line question prompt above the page ("1 question about the update"),
 * opened by a tap so records stay above the fold.
 */
export function QuestionsCard({
  conflicts,
  offline,
  onAnswer,
  defaultOpen = false,
}: {
  conflicts: readonly Conflict[];
  offline: boolean;
  onAnswer: (answer: ConflictResolutionAnswer) => Promise<void>;
  defaultOpen?: boolean;
}) {
  const c = useThemeColors();
  const [open, setOpen] = useState(defaultOpen);
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState<unknown>();

  if (conflicts.length === 0) return null;

  async function pick(conflict: Conflict, optionId: "mine" | "theirs" | "combine") {
    if (offline || busyId) return;
    setBusyId(`${conflict.id}:${optionId}`);
    setError(undefined);
    try {
      const choice: ConflictResolutionAnswer["choice"] = optionId === "combine" ? "both" : optionId;
      await onAnswer({ conflictId: conflict.id, choice });
    } catch (cause) {
      setError(cause);
    } finally {
      setBusyId(undefined);
    }
  }

  const summaryTitle =
    conflicts.length === 1
      ? "1 question about the update"
      : `${conflicts.length} questions about the update`;

  if (!open) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={summaryTitle}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.collapsedQuestion,
          { backgroundColor: pressed ? c.press : c.warnSoft, borderRadius: radius.sm },
        ]}
      >
        <StatusDot tone="warn" size={7} />
        <Text variant="meta" weight="medium" numberOfLines={1} style={styles.flex1}>
          {summaryTitle}
        </Text>
        <Icon name="chevron-right" size={16} color={c.subtle} />
      </Pressable>
    );
  }

  return (
    <View
      accessibilityRole="alert"
      style={[styles.openQuestion, { backgroundColor: c.surface, borderRadius: radius.md }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Hide ${summaryTitle}`}
        onPress={() => setOpen(false)}
        style={styles.spread}
      >
        <View style={styles.inlineTitle}>
          <StatusDot tone="warn" size={7} />
          <Text variant="meta" weight="medium" tone="warn">{summaryTitle}</Text>
        </View>
        <Text variant="meta" tone="muted">Hide</Text>
      </Pressable>

      {conflicts.map((conflict, idx) => (
        <View
          key={conflict.id}
          style={[
            styles.conflictBlock,
            idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line, paddingTop: space.md } : null,
          ]}
        >
          <Text variant="body" weight="medium">
            {conflict.question}
          </Text>

          {(conflict.mine !== undefined || conflict.theirs !== undefined) ? (
            <View style={[styles.diffList, { borderLeftColor: c.lineStrong }]}>
              <View style={styles.diffRow}>
                <Text variant="caption" weight="medium" tone="subtle" style={styles.diffKey}>Yours</Text>
                <Text variant="meta" style={styles.flex1} numberOfLines={2}>
                  {summarizeValue(conflict.mine)}
                </Text>
              </View>
              <View style={styles.diffRow}>
                <Text variant="caption" weight="medium" tone="subtle" style={styles.diffKey}>Update</Text>
                <Text variant="meta" style={styles.flex1} numberOfLines={2}>
                  {summarizeValue(conflict.theirs)}
                </Text>
              </View>
            </View>
          ) : null}

          <View style={styles.actions}>
            {conflict.options.map((opt) => (
              <Button
                key={opt.id}
                size="sm"
                tone={opt.id === "mine" ? "primary" : "secondary"}
                label={opt.label}
                disabled={offline || Boolean(busyId)}
                loading={busyId === `${conflict.id}:${opt.id}`}
                onPress={() => void pick(conflict, opt.id)}
              />
            ))}
          </View>
        </View>
      ))}

      {offline ? (
        <Text variant="caption" tone="warn">
          You&apos;re offline. Answer this once your computer is back online — your version stays meanwhile.
        </Text>
      ) : null}

      <ErrorLine error={error} />
    </View>
  );
}

const styles = StyleSheet.create({
  heldBack: {
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  newsBox: {
    paddingLeft: space.md,
    paddingRight: space.xs,
    paddingVertical: space.xxs,
    gap: space.xs,
  },
  newsHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 40,
  },
  newsTap: {
    flex: 1,
    minWidth: 0,
    minHeight: 40,
    justifyContent: "center",
  },
  newsExpanded: {
    paddingBottom: space.sm,
    paddingRight: space.sm,
    gap: space.sm,
  },
  collapsedQuestion: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 44,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  openQuestion: {
    padding: space.gutter,
    gap: space.md,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  inlineTitle: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  conflictBlock: {
    gap: space.sm,
  },
  diffList: {
    borderLeftWidth: 2,
    paddingLeft: space.md,
    gap: space.xs,
  },
  diffRow: {
    flexDirection: "row",
    gap: space.sm,
  },
  diffKey: {
    width: 56,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
  },
});
