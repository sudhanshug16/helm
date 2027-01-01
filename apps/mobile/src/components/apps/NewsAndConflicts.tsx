import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { AppNewsBannerDto, Conflict, ConflictResolutionAnswer } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Button, Chip, Feedback, useUi } from "../ui";
import { displayValue, shortClockTime } from "./types";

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
 * Quiet one-line update news inside an app:
 * "New: a priority filter. Your phone column stayed.  See · Go back"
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

  if (news.dismissedAt) return null;

  return (
    <View
      accessibilityRole="alert"
      style={{
        backgroundColor: c.accentSoft,
        borderColor: c.accent + "55",
        borderWidth: 1,
        borderRadius: 14,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.accent, marginTop: 6 }} />
        <Pressable style={{ flex: 1 }} onPress={() => setExpanded((v) => !v)}>
          <Text numberOfLines={expanded ? undefined : 2} style={{ color: c.text, fontSize: 13, lineHeight: 19 }}>
            <Text style={{ fontWeight: "800", color: c.accent }}>New: </Text>
            {news.words}
          </Text>
          {expanded ? (
            <Text style={[s.muted, { marginTop: 2 }]}>Updated {shortClockTime(news.at)}</Text>
          ) : null}
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss news" hitSlop={8} onPress={onDismiss}>
          <Text style={{ color: c.muted, fontSize: 15, fontWeight: "700" }}>✕</Text>
        </Pressable>
      </View>

      <View style={s.actions}>
        <Button size="sm" tone="ghost" label="See history" onPress={onSeeHistory} />
        <Button size="sm" label="Go back" disabled={offline} onPress={onGoBack} />
      </View>
    </View>
  );
}

/**
 * Plain-English question card when both you and a company update changed the same thing.
 * The rest of the app keeps working meanwhile; answering remembers the choice so it is never asked twice.
 */
export function QuestionsCard({
  conflicts,
  offline,
  onAnswer,
}: {
  conflicts: readonly Conflict[];
  offline: boolean;
  onAnswer: (answer: ConflictResolutionAnswer) => Promise<void>;
}) {
  const s = useUi();
  const c = useThemeColors();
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

  return (
    <View style={{ gap: 10 }}>
      {conflicts.map((conflict, idx) => (
        <View
          key={conflict.id}
          accessibilityRole="alert"
          style={{
            backgroundColor: c.panel,
            borderColor: c.gold + "88",
            borderWidth: 1,
            borderRadius: 16,
            padding: 14,
            gap: 10,
          }}
        >
          <View style={s.spread}>
            <Chip label={conflicts.length > 1 ? `Question ${idx + 1} of ${conflicts.length}` : "Question"} tone="gold" selected />
            <Text style={s.muted} numberOfLines={1}>{conflict.label}</Text>
          </View>

          <Text style={{ color: c.text, fontSize: 15, fontWeight: "700", lineHeight: 21 }}>
            {conflict.question}
          </Text>

          {/* Compact plain-English comparison of mine vs theirs */}
          {(conflict.mine !== undefined || conflict.theirs !== undefined) ? (
            <View style={{ gap: 6, backgroundColor: c.panelAlt, borderRadius: 12, padding: 10 }}>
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
                tone={opt.id === "theirs" ? "primary" : opt.id === "combine" ? "violet" : "normal"}
                label={opt.label}
                disabled={offline || Boolean(busyId)}
                loading={busyId === `${conflict.id}:${opt.id}`}
                onPress={() => void pick(conflict, opt.id)}
              />
            ))}
          </View>

          {offline ? (
            <Text style={[s.muted, { color: c.gold }]}>You're offline. Answer this once your computer is back online — your version stays meanwhile.</Text>
          ) : null}
        </View>
      ))}

      <Feedback text={error} error />
    </View>
  );
}
