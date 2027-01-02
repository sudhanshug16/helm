import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, StyleSheet, View } from "react-native";
import { formatFrozenShareWarning, summarizeAppCapabilities, type AppDoc, type AppOrigin } from "@helm/protocol";
import { formatRemoteFieldValue, resolveAppDraftCompany, tagAppDraftsCompany, useFieldFormDraft } from "../../lib/drafts";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, DelayedSpinner, ErrorLine, Field, FilterStrip, Sheet, Text } from "../kit";

const AUDIENCES = [
  { value: "opt_in", label: "Whoever wants it" },
  { value: "everybody", label: "Everybody" },
] as const;

/**
 * Plain-English "Share with the company" sheet:
 * - Audience ("Whoever wants it" or "Everybody")
 * - Name and one-line description
 * - Clear summary of what the app reads and what it changes
 * - Release note when sharing a newer version
 */
export function ShareAppSheet({
  visible,
  doc,
  origin,
  offline,
  loadPreview,
  onShare,
  onMakeLiveFirst,
  onClose,
}: {
  visible: boolean;
  doc: AppDoc;
  origin: AppOrigin | null;
  offline: boolean;
  loadPreview?: () => Promise<string | null>;
  onShare: (input: { name: string; about: string; audience: "everybody" | "opt_in"; words?: string; frozenParts?: "omit" | "include" }) => Promise<{ state: "waiting" | "live"; message: string; release: number }>;
  onMakeLiveFirst?: () => void;
  onClose: () => void;
}) {
  const c = useThemeColors();
  const savedValues = useMemo(
    () => ({
      name: doc.name,
      about: doc.description ?? "",
      audience: "opt_in",
      words: "",
    }),
    [doc.description, doc.name],
  );
  const shareCompany = resolveAppDraftCompany({ appId: doc.id, origin, isCompanyApp: true }) ?? "company";
  const shareOwner = useMemo(() => ({ appId: doc.id, company: shareCompany }), [doc.id, shareCompany]);
  const { values, remoteChanges, setField, useRemoteValue, clearForm } = useFieldFormDraft(
    `app.share.${doc.id}`,
    savedValues,
    { owner: shareOwner },
  );
  const name = String(values.name ?? "");
  const about = String(values.about ?? "");
  const audience = values.audience === "everybody" ? "everybody" : "opt_in";
  const words = String(values.words ?? "");
  const [busy, setBusy] = useState(false);
  const [shareError, setShareError] = useState<unknown>();
  const [shareNotice, setShareNotice] = useState<string>();
  const [previewSrc, setPreviewSrc] = useState<string | null | undefined>(loadPreview ? undefined : null);

  const load = useRef(loadPreview);
  load.current = loadPreview;
  const hasPreview = Boolean(loadPreview);
  useEffect(() => {
    if (visible) {
      setShareError(undefined);
      setShareNotice(undefined);
    }
  }, [visible, doc.id]);
  useEffect(() => {
    if (!visible) return;
    if (!load.current || offline) {
      setPreviewSrc(null);
      return;
    }
    let active = true;
    setPreviewSrc(undefined);
    void load
      .current()
      .then((src) => { if (active) setPreviewSrc(src ?? null); })
      .catch(() => { if (active) setPreviewSrc(null); });
    return () => { active = false; };
  }, [visible, doc.id, doc.revision, hasPreview, offline]);

  const capabilities = useMemo(() => {
    const caps = summarizeAppCapabilities(doc);
    return { reads: caps.reads, writes: caps.writes };
  }, [doc]);

  const frozenWarning = useMemo(() => formatFrozenShareWarning(doc), [doc]);

  async function submit(frozenParts?: "omit" | "include") {
    if (offline || busy || !name.trim()) return;
    setBusy(true);
    setShareError(undefined);
    setShareNotice(undefined);
    try {
      const res = await onShare({
        name: name.trim(),
        about: about.trim(),
        audience,
        ...(words.trim() ? { words: words.trim() } : {}),
        ...(frozenParts ? { frozenParts } : {}),
      });
      clearForm();
      tagAppDraftsCompany(doc.id, shareCompany);
      setShareNotice(
        res.state === "waiting"
          ? `Sent to an admin for approval. ${res.message}`
          : res.message || "Shared with your company.",
      );
    } catch (cause) {
      setShareError(cause);
    } finally {
      setBusy(false);
    }
  }

  const isUpdate = Boolean(origin);

  return (
    <Sheet
      open={visible}
      onClose={() => { if (!busy) onClose(); }}
      dismissDisabled={busy}
      title={isUpdate ? "Share the new version" : "Share with the company"}
      footer={
        frozenWarning ? (
          <View style={styles.frozenFooter}>
            <Button
              tone="primary"
              fullWidth
              label="Leave them out"
              loading={busy}
              disabled={offline || !name.trim()}
              onPress={() => void submit("omit")}
            />
            <View style={styles.frozenRow}>
              <Button
                size="sm"
                tone="secondary"
                label="Make them live first"
                disabled={busy}
                onPress={() => {
                  onClose();
                  onMakeLiveFirst?.();
                }}
              />
              <Button
                size="sm"
                tone="secondary"
                label="Share them as they are"
                disabled={offline || busy || !name.trim()}
                onPress={() => void submit("include")}
              />
              <Button size="sm" tone="ghost" label="Cancel" disabled={busy} onPress={onClose} />
            </View>
          </View>
        ) : (
          <View style={styles.footerRow}>
            <Button label="Cancel" tone="ghost" disabled={busy} onPress={onClose} />
            <Button
              tone="primary"
              label={isUpdate ? "Share the new version" : "Share"}
              loading={busy}
              disabled={offline || !name.trim()}
              onPress={() => void submit()}
            />
          </View>
        )
      }
    >
      {offline ? (
        <View style={[styles.warnBox, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
          <Text variant="meta" weight="medium" tone="warn">You&apos;re offline</Text>
          <Text variant="caption" tone="muted">Sharing needs your computer connected.</Text>
        </View>
      ) : null}

      {frozenWarning ? (
        <View style={[styles.warnBox, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
          <Text variant="meta" weight="medium" tone="warn">Saved data in this app</Text>
          <Text variant="meta" tone="muted">{frozenWarning.sentence}</Text>
        </View>
      ) : null}

      <View style={styles.group}>
        <Text variant="meta" weight="medium" tone="muted">Who gets it</Text>
        <FilterStrip
          options={AUDIENCES}
          value={audience}
          onChange={(v) => { if (!busy) setField("audience", v); }}
          style={styles.noPad}
        />
        <Text variant="caption" tone="subtle">
          {audience === "everybody"
            ? "Added automatically for everybody in the company."
            : "Teammates can find it under Apps and get it with one tap."}
        </Text>
      </View>

      <View style={styles.group}>
        <Field
          label="Name"
          value={name}
          onChangeText={(text) => setField("name", text)}
          placeholder="App name"
          accessibilityLabel="App name"
        />
        {Object.prototype.hasOwnProperty.call(remoteChanges, "name") ? (
          <View style={styles.remoteRow}>
            <Text variant="caption" tone="muted" numberOfLines={1} style={styles.flexShrink}>
              Updated elsewhere: {formatRemoteFieldValue(remoteChanges.name)}
            </Text>
            <Pressable accessibilityRole="button" hitSlop={6} onPress={() => useRemoteValue("name")}>
              <Text variant="caption" weight="medium" tone="accent">Use it</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      <View style={styles.group}>
        <Field
          label="One line about it"
          value={about}
          onChangeText={(text) => setField("about", text)}
          placeholder="What this app helps people do"
          accessibilityLabel="Description"
        />
        {Object.prototype.hasOwnProperty.call(remoteChanges, "about") ? (
          <View style={styles.remoteRow}>
            <Text variant="caption" tone="muted" numberOfLines={1} style={styles.flexShrink}>
              Updated elsewhere: {formatRemoteFieldValue(remoteChanges.about)}
            </Text>
            <Pressable accessibilityRole="button" hitSlop={6} onPress={() => useRemoteValue("about")}>
              <Text variant="caption" weight="medium" tone="accent">Use it</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {isUpdate ? (
        <Field
          label="What changed"
          value={words}
          onChangeText={(text) => setField("words", text)}
          placeholder="e.g. Added a priority filter and bag count"
          multiline
          accessibilityLabel="What changed"
        />
      ) : null}

      {loadPreview ? (
        <View style={[styles.surfaceBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
          <View style={styles.spread}>
            <Text variant="meta" weight="medium">Picture admins will see</Text>
            <Text variant="caption" weight="medium" tone="ok">Sample data only</Text>
          </View>
          {previewSrc === undefined ? (
            <DelayedSpinner label="Drawing preview with sample rows…" />
          ) : previewSrc ? (
            <Image
              source={{ uri: previewSrc }}
              accessibilityLabel={`Sample preview of ${name || doc.name}`}
              style={[styles.previewImg, { backgroundColor: c.canvas, borderRadius: radius.sm }]}
              resizeMode="contain"
            />
          ) : (
            <Text variant="caption" tone="muted">No picture will be attached from this computer.</Text>
          )}
          <Text variant="caption" tone="subtle">
            Made with invented sample values — your real records are never included.
          </Text>
        </View>
      ) : null}

      <View style={[styles.surfaceBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
        <Text variant="meta" weight="medium">What teammates will use</Text>
        <Text variant="caption" tone="muted">
          Reads: {capabilities.reads.length ? capabilities.reads.join(", ") : "No live connections yet"}
        </Text>
        <Text variant="caption" tone="muted">
          Changes: {capabilities.writes.length ? capabilities.writes.join(", ") : "Read-only"}
        </Text>
        <Text variant="caption" tone="subtle">
          Everyone signs in with their own account — your keys are never shared.
        </Text>
      </View>

      {shareNotice ? <Text variant="meta" tone="ok">{shareNotice}</Text> : null}
      <ErrorLine error={shareError} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  frozenFooter: {
    gap: space.sm,
  },
  frozenRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: space.xs,
  },
  footerRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
  warnBox: {
    padding: space.md,
    gap: 2,
  },
  group: {
    gap: space.xs,
  },
  noPad: {
    paddingHorizontal: 0,
  },
  remoteRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.sm,
  },
  flexShrink: {
    flexShrink: 1,
  },
  surfaceBox: {
    padding: space.md,
    gap: space.xs,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  previewImg: {
    width: "100%",
    height: 170,
  },
});
