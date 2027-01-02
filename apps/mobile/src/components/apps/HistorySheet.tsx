import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import type { AppDoc, AppId, AppVersionId, AppVersionSummaryDto } from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, DelayedSpinner, EmptyState, ErrorLine, Row, Sheet, StatusDot, Text } from "../kit";
import { shortClockTime, timeAgo } from "./types";

function authorLabel(by: AppVersionSummaryDto["by"]): string {
  switch (by) {
    case "company": return "Company";
    case "helm": return "Helm";
    default: return "You";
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
  const c = useThemeColors();
  const [items, setItems] = useState<AppVersionSummaryDto[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>();
  const [preview, setPreview] = useState<{ version: AppVersionSummaryDto; doc: AppDoc }>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const load = useRef(loadHistory);
  load.current = loadHistory;
  const refresh = useCallback(async () => {
    if (offline) return;
    setLoading(true);
    setError(undefined);
    try {
      setItems(await load.current(appId));
    } catch (cause) {
      setError(cause);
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
      setError(cause);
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
      setError(cause);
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
      setError(cause);
    } finally {
      setRestoring(false);
    }
  }

  const previewPages = preview ? Object.values(preview.doc.pages) : [];

  return (
    <Sheet
      open={visible}
      onClose={onClose}
      title={preview ? "Look at this version" : "History"}
      footer={
        preview ? (
          <View style={styles.footerBetween}>
            <Button label="‹ Back to list" tone="ghost" disabled={restoring} onPress={() => setPreview(undefined)} />
            {preview.version.id !== currentVersionId ? (
              <Button
                tone="primary"
                label="Go back to this"
                loading={restoring}
                disabled={offline}
                onPress={() => void restore(preview.version)}
              />
            ) : (
              <View style={styles.nowTag}>
                <StatusDot tone="ok" size={7} />
                <Text variant="meta" weight="medium" tone="ok">Current version</Text>
              </View>
            )}
          </View>
        ) : items && items.length > 1 ? (
          <View style={styles.footerEnd}>
            <Button
              label="Undo last change"
              tone="secondary"
              loading={restoring}
              disabled={offline}
              onPress={() => void undoLast()}
            />
          </View>
        ) : undefined
      }
    >
      {offline ? (
        <View style={[styles.warnBox, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
          <Text variant="meta" weight="medium" tone="warn">You&apos;re offline</Text>
          <Text variant="caption" tone="muted">History and going back need your computer online.</Text>
        </View>
      ) : null}

      <ErrorLine error={error} />

      {preview ? (
        <View style={styles.previewWrap}>
          <View style={[styles.summaryBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
            <Text variant="caption" tone="subtle">
              {authorLabel(preview.version.by)} · {shortClockTime(preview.version.at)}
            </Text>
            <Text variant="row" weight="semibold">
              {preview.version.words || "Saved change"}
            </Text>
            <Text variant="meta" tone="muted">
              {preview.doc.name} · {previewPages.length} {previewPages.length === 1 ? "page" : "pages"} · {Object.keys(preview.doc.components).length} parts
            </Text>
          </View>

          <View style={styles.pagesList}>
            <Text variant="meta" weight="medium" tone="subtle">Pages in this version</Text>
            {previewPages.map((pg, idx) => (
              <Row
                key={idx}
                inset={false}
                title={pg.name}
                value={`${pg.components.length} ${pg.components.length === 1 ? "part" : "parts"}`}
              />
            ))}
          </View>
        </View>
      ) : loading || previewLoading ? (
        <DelayedSpinner label={previewLoading ? "Opening version…" : "Loading history…"} />
      ) : !items || items.length === 0 ? (
        <EmptyState title="No history yet" body="Changes to this app show up here so you can always go back." />
      ) : (
        <View>
          {items.map((entry) => {
            const current = entry.id === currentVersionId;
            return (
              <Row
                key={entry.id}
                inset={false}
                title={entry.words || "Saved change"}
                subtitle={`${authorLabel(entry.by)}${current ? " · Now" : ""}`}
                meta={timeAgo(entry.at)}
                leading={current ? <StatusDot tone="ok" size={8} /> : <StatusDot tone="neutral" size={6} />}
                selected={current}
                chevron
                onPress={() => void inspect(entry)}
              />
            );
          })}
        </View>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  footerBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  footerEnd: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  nowTag: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  warnBox: {
    padding: space.md,
    gap: 2,
  },
  previewWrap: {
    gap: space.md,
  },
  summaryBox: {
    padding: space.md,
    gap: space.xxs,
  },
  pagesList: {
    gap: space.xs,
  },
});
