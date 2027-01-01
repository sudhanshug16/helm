import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { AppNewsBannerDto, AppOrigin, Conflict, ConflictResolutionAnswer } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Button, Feedback, useUi } from "../ui";
import { ChevronRightIcon, CloseIcon } from "../Icons";
import { displayValue, formatUpdateDate, isRealUpdateWords } from "./types";

/** Quiet banner shown when the person went back from a company release R. */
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
      style={{
        backgroundColor: c.panel,
        borderColor: c.line,
        borderWidth: 1,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 8,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
      }}
    >
      <Text style={{ flex: 1, color: c.text, fontSize: 13, lineHeight: 18 }}>{text}</Text>
      <Button size="sm" label="Update" disabled={offline} onPress={onUpdate} />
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
  const s = useUi();
  const c = useThemeColors();
  const [expanded, setExpanded] = useState(false);

  if (news.dismissedAt || !isRealUpdateWords(news.words)) return null;

  return (
    <View
      accessibilityRole="alert"
      style={{
        backgroundColor: c.accentSoft,
        borderColor: c.accent + "44",
        borderWidth: 1,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: expanded ? 10 : 8,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.accent }} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`New: ${news.words}`}
          style={{ flex: 1, minWidth: 0, minHeight: 44, justifyContent: "center" }}
          onPress={() => setExpanded((v) => !v)}
        >
          <Text numberOfLines={expanded ? undefined : 1} style={{ color: c.text, fontSize: 13, lineHeight: 18 }}>
            <Text style={{ fontWeight: "800", color: c.accent }}>New: </Text>
            {news.words}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss news"
          hitSlop={6}
          onPress={onDismiss}
          style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", marginRight: -10 }}
        >
          <CloseIcon size={14} color={c.muted} />
        </Pressable>
      </View>

      {expanded ? (
        <View style={{ gap: 8 }}>
          <Text style={s.muted}>Updated {formatUpdateDate(news.at)}</Text>
          <View style={s.actions}>
            <Button size="sm" tone="ghost" label="See history" onPress={onSeeHistory} />
            <Button size="sm" label="Go back" disabled={offline} onPress={onGoBack} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Compact one-line question prompt above the page ("1 question about the update"),
 * opened by a tap so orders stay above the fold. When open:
 * - Single question renders directly inside the card (no box-in-a-box).
 * - Safe answer ("Keep mine") is always the strong primary button.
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
  const s = useUi();
  const c = useThemeColors();
  const [open, setOpen] = useState(defaultOpen);
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState<string>();

  if (conflicts.length === 0) return null;

  async function pick(conflict: Conflict, optionId: "mine" | "theirs" | "combine") {
    if (offline || busyId) return;
    setBusyId(`${conflict.id}:${optionId}`);
    setError(undefined);
    try {
      const choice: ConflictResolutionAnswer["choice"] = optionId === "combine" ? "both" : optionId;
      await onAnswer({ conflictId: conflict.id, choice });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't save your choice.");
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
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 44,
          backgroundColor: c.panel,
          borderColor: c.gold + "88",
          borderWidth: 1,
          borderRadius: 12,
          paddingHorizontal: 12,
          paddingVertical: 8,
        }}
      >
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.gold }} />
        <Text numberOfLines={1} style={{ flex: 1, color: c.text, fontSize: 13, fontWeight: "700" }}>
          {summaryTitle}
        </Text>
        <ChevronRightIcon size={15} color={c.muted} />
      </Pressable>
    );
  }

  return (
    <View
      accessibilityRole="alert"
      style={{
        backgroundColor: c.panel,
        borderColor: c.gold + "88",
        borderWidth: 1,
        borderRadius: 14,
        padding: 14,
        gap: 12,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Hide ${summaryTitle}`}
        onPress={() => setOpen(false)}
        style={s.spread}
      >
        <Text style={{ color: c.gold, fontSize: 12, fontWeight: "800" }}>{summaryTitle}</Text>
        <Text style={s.muted}>Hide</Text>
      </Pressable>

      {conflicts.map((conflict, idx) => (
        <View
          key={conflict.id}
          style={[
            { gap: 10 },
            idx > 0 ? { borderTopWidth: 1, borderTopColor: c.line, paddingTop: 12 } : null,
          ]}
        >
          <Text style={{ color: c.text, fontSize: 15, fontWeight: "700", lineHeight: 21 }}>
            {conflict.question}
          </Text>

          {(conflict.mine !== undefined || conflict.theirs !== undefined) ? (
            <View style={{ gap: 6, backgroundColor: c.panelAlt, borderRadius: 10, padding: 10 }}>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Text style={[s.muted, { width: 64, fontWeight: "700" }]}>Yours</Text>
                <Text style={[s.body, { fontSize: 13, flex: 1 }]} numberOfLines={2}>
                  {summarizeValue(conflict.mine)}
                </Text>
              </View>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Text style={[s.muted, { width: 64, fontWeight: "700" }]}>Update</Text>
                <Text style={[s.body, { fontSize: 13, flex: 1 }]} numberOfLines={2}>
                  {summarizeValue(conflict.theirs)}
                </Text>
              </View>
            </View>
          ) : null}

          <View style={s.actions}>
            {conflict.options.map((opt) => (
              <Button
                key={opt.id}
                size="sm"
                tone={opt.id === "mine" ? "primary" : "normal"}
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
        <Text style={[s.muted, { color: c.gold }]}>
          You're offline. Answer this once your computer is back online — your version stays meanwhile.
        </Text>
      ) : null}

      <Feedback text={error} error />
    </View>
  );
}
