import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { AppDoc, AppId, AppVersionId, AppVersionSummaryDto } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Banner, Button, Chip, EmptyState, Feedback, ModalSheet, useUi, type Tone } from "../ui";
import { shortClockTime, timeAgo } from "./types";

function authorLabel(by: AppVersionSummaryDto["by"]): { label: string; tone: Tone } {
  switch (by) {
    case "company": return { label: "Company", tone: "accent" };
    case "helm": return { label: "Helm", tone: "violet" };
    default: return { label: "You", tone: "green" };
  }
}

/**
 * Plain-English history sheet:
 * - Lists every saved state with who changed it, when, and plain words.
 * - Tapping any older state opens a readable preview of its pages & parts before restoring.
 * - "Go back to this" restores cleanly without losing history; "Undo last change" reverts one step.
 */
export function HistorySheet({
  visible,
  appId,
  currentVersionId,
  offline,
  loadHistory,
  loadVersion,
  onGoBack,
  onUndo,
  onClose,
}: {
  visible: boolean;
  appId: AppId;
  currentVersionId: AppVersionId | null;
  offline: boolean;
  loadHistory: (appId: AppId) => Promise<AppVersionSummaryDto[]>;
  loadVersion: (appId: AppId, versionId: AppVersionId) => Promise<{ version: AppVersionSummaryDto; doc: AppDoc }>;
  onGoBack: (versionId: AppVersionId, words?: string) => Promise<void>;
  onUndo: () => Promise<void>;
  onClose: () => void;
}) {
  const s = useUi();
  const c = useThemeColors();
  const [items, setItems] = useState<AppVersionSummaryDto[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<{ version: AppVersionSummaryDto; doc: AppDoc }>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);

  // The page behind makes a new function each time it draws. Only what is shown may start this over, or what the person has open goes away.
  const load = useRef(loadHistory);
  load.current = loadHistory;
  const refresh = useCallback(async () => {
    if (offline) return;
    setLoading(true);
    setError(undefined);
    try {
      setItems(await load.current(appId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't load history.");
    } finally {
      setLoading(false);
    }
  }, [appId, offline]);

  useEffect(() => {
    if (visible) {
      setPreview(undefined);
      void refresh();
    }
  }, [refresh, visible]);

  async function inspect(version: AppVersionSummaryDto) {
    if (offline || previewLoading) return;
    setPreviewLoading(true);
    setError(undefined);
    try {
      setPreview(await loadVersion(appId, version.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't preview that version.");
    } finally {
      setPreviewLoading(false);
    }
  }

  async function restore(version: AppVersionSummaryDto) {
    if (offline || restoring) return;
    setRestoring(true);
    setError(undefined);
    try {
      await onGoBack(version.id, `Went back to: ${version.words}`);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't go back to that version.");
    } finally {
      setRestoring(false);
    }
  }

  async function undoLast() {
    if (offline || restoring) return;
    setRestoring(true);
    setError(undefined);
    try {
      await onUndo();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Nothing to undo.");
    } finally {
      setRestoring(false);
    }
  }

  const previewPages = preview ? Object.values(preview.doc.pages) : [];

  return (
    <ModalSheet
      visible={visible}
      onClose={onClose}
      title={preview ? "Look at this version" : "History"}
      footer={
        preview ? (
          <View style={[s.actions, { justifyContent: "space-between" }]}>
            <Button label="‹ Back to list" disabled={restoring} onPress={() => setPreview(undefined)} />
            {preview.version.id !== currentVersionId ? (
              <Button
                tone="primary"
                label="Go back to this"
                loading={restoring}
                disabled={offline}
                onPress={() => void restore(preview.version)}
              />
            ) : (
              <Chip label="Current version" tone="green" selected />
            )}
          </View>
        ) : items && items.length > 1 ? (
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button
              label="Undo last change"
              loading={restoring}
              disabled={offline}
              onPress={() => void undoLast()}
            />
          </View>
        ) : undefined
      }
    >
      {offline ? (
        <Banner tone="gold" title="You're offline" body="History and going back need your computer online." />
      ) : null}
      <Feedback text={error} error />

      {preview ? (
        <View style={{ gap: 12 }}>
          <View style={[s.panelClear, { padding: 14, gap: 6 }]}>
            <View style={s.spread}>
              <Chip {...authorLabel(preview.version.by)} selected />
              <Text style={s.muted}>{shortClockTime(preview.version.at)}</Text>
            </View>
            <Text style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>{preview.version.words || "Saved change"}</Text>
            <Text style={s.muted}>
              {preview.doc.name} · {previewPages.length} {previewPages.length === 1 ? "page" : "pages"} · {Object.keys(preview.doc.components).length} parts
            </Text>
          </View>

          <View style={{ gap: 8 }}>
            <Text style={s.label}>Pages in this version</Text>
            {previewPages.map((pg, idx) => (
              <View key={idx} style={[s.panelClear, { padding: 12, gap: 4 }]}>
                <Text style={s.label}>{pg.name}</Text>
                <Text style={s.muted}>
                  {pg.components.length} {pg.components.length === 1 ? "part" : "parts"}
                </Text>
              </View>
            ))}
          </View>
        </View>
      ) : loading || previewLoading ? (
        <View style={[s.row, { paddingVertical: 16, justifyContent: "center" }]}>
          <ActivityIndicator color={c.accent} />
          <Text style={s.muted}>{previewLoading ? "Opening version…" : "Loading history…"}</Text>
        </View>
      ) : !items || items.length === 0 ? (
        <EmptyState title="No history yet" body="Changes to this app will show up here so you can always go back." />
      ) : (
        <View style={{ gap: 8 }}>
          {items.map((entry) => {
            const current = entry.id === currentVersionId;
            const who = authorLabel(entry.by);
            return (
              <Pressable
                key={entry.id}
                accessibilityRole="button"
                accessibilityLabel={entry.words || "Saved version"}
                onPress={() => void inspect(entry)}
              >
                {({ pressed }) => (
                  <View
                    style={[
                      s.panelClear,
                      {
                        padding: 12,
                        gap: 6,
                        backgroundColor: pressed ? c.panelAlt : current ? c.accentSoft : c.bg,
                        borderColor: current ? c.accent + "66" : c.line,
                      },
                    ]}
                  >
                    <View style={s.spread}>
                      <View style={s.row}>
                        <Chip label={who.label} tone={who.tone} selected />
                        {current ? <Chip label="Now" tone="green" selected /> : null}
                      </View>
                      <Text style={s.muted}>{timeAgo(entry.at)}</Text>
                    </View>
                    <View style={s.spread}>
                      <Text style={[s.body, { flex: 1, fontSize: 14 }]} numberOfLines={2}>
                        {entry.words || "Saved change"}
                      </Text>
                      <Text style={{ color: c.muted, fontSize: 18 }}>›</Text>
                    </View>
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>
      )}
    </ModalSheet>
  );
}
