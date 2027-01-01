import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, Pressable, Text, TextInput, View } from "react-native";
import { formatFrozenShareWarning, type AppDoc, type AppOrigin } from "@helm/protocol";
import { formatRemoteFieldValue, useFieldFormDraft } from "../../lib/drafts";
import { useThemeColors } from "../../lib/theme";
import { Banner, Button, Feedback, ModalSheet, SegmentedControl, useUi } from "../ui";
import { humanizeValue } from "./types";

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
  const s = useUi();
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
  const { values, remoteChanges, setField, useRemoteValue, clearForm } = useFieldFormDraft(`app.share.${doc.id}`, savedValues);
  const name = String(values.name ?? "");
  const about = String(values.about ?? "");
  const audience = values.audience === "everybody" ? "everybody" : "opt_in";
  const words = String(values.words ?? "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean }>();
  const [previewSrc, setPreviewSrc] = useState<string | null | undefined>(loadPreview ? undefined : null);

  useEffect(() => {
    if (!visible) return;
    setResult(undefined);
    if (!loadPreview || offline) {
      setPreviewSrc(null);
      return;
    }
    let active = true;
    setPreviewSrc(undefined);
    void loadPreview()
      .then((src) => { if (active) setPreviewSrc(src ?? null); })
      .catch(() => { if (active) setPreviewSrc(null); });
    return () => { active = false; };
  }, [visible, doc.id, doc.revision, loadPreview, offline]);

  const capabilities = useMemo(() => {
    const reads = new Set<string>();
    const writes = new Set<string>();
    for (const q of Object.values(doc.queries)) {
      if ("connection" in q) {
        const slot = doc.connections?.[q.connection]?.name ?? humanizeValue(q.connection);
        if (q.kind === "aggregate") {
          reads.add(`Counts of ${q.resource.replace(/[_-]+/g, " ")} (${slot})`);
        } else if ("resource" in q) {
          reads.add(`${humanizeValue(q.resource)} (${slot})`);
        } else if (q.kind === "tool" && q.tool === "records_aggregate") {
          const resArg = q.args?.resource && typeof q.args.resource === "object" && "const" in q.args.resource && typeof q.args.resource.const === "string"
            ? q.args.resource.const.replace(/[_-]+/g, " ")
            : undefined;
          reads.add(resArg ? `Counts of ${resArg} (${slot})` : `Summary counts (${slot})`);
        } else {
          reads.add(slot);
        }
      }
    }
    for (const comp of Object.values(doc.components)) {
      if (comp.type === "table") {
        if (comp.batchAction) writes.add(comp.batchAction.label);
        for (const btn of comp.rowButtons ?? []) if (btn.action) writes.add(btn.action.label);
      } else if (comp.type === "detail") {
        for (const act of comp.actions ?? []) writes.add(act.label);
      } else if (comp.type === "form") {
        writes.add(comp.submitLabel ?? comp.title ?? "Submit form");
      } else if (comp.type === "widget" && comp.kind === "button" && comp.action === "tool") {
        writes.add(comp.label);
      }
    }
    for (const act of Object.values(doc.actions ?? {})) writes.add(act.label);
    return { reads: [...reads], writes: [...writes] };
  }, [doc]);

  const frozenWarning = useMemo(() => formatFrozenShareWarning(doc), [doc]);

  async function submit(frozenParts?: "omit" | "include") {
    if (offline || busy || !name.trim()) return;
    setBusy(true);
    setResult(undefined);
    try {
      const res = await onShare({
        name: name.trim(),
        about: about.trim(),
        audience,
        ...(words.trim() ? { words: words.trim() } : {}),
        ...(frozenParts ? { frozenParts } : {}),
      });
      clearForm();
      setResult({
        text: res.state === "waiting"
          ? `Sent to an admin for approval. ${res.message}`
          : res.message || "Shared with your company.",
      });
    } catch (cause) {
      setResult({ text: cause instanceof Error ? cause.message : "Couldn't share this app.", error: true });
    } finally {
      setBusy(false);
    }
  }

  const isUpdate = Boolean(origin);

  return (
    <ModalSheet
      visible={visible}
      onClose={() => { if (!busy) onClose(); }}
      title={isUpdate ? "Share the new version" : "Share with the company"}
      footer={
        frozenWarning ? (
          <View style={{ gap: 8 }}>
            <Button
              tone="primary"
              label="Leave them out"
              loading={busy}
              disabled={offline || !name.trim()}
              onPress={() => void submit("omit")}
            />
            <View style={[s.actions, { justifyContent: "space-between", flexWrap: "wrap" }]}>
              <Button
                label="Make them live first"
                disabled={busy}
                onPress={() => {
                  onClose();
                  onMakeLiveFirst?.();
                }}
              />
              <Button
                label="Share them as they are"
                disabled={offline || busy || !name.trim()}
                onPress={() => void submit("include")}
              />
              <Button label="Cancel" disabled={busy} onPress={onClose} />
            </View>
          </View>
        ) : (
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button label="Cancel" disabled={busy} onPress={onClose} />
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
        <Banner tone="gold" title="You're offline" body="Sharing needs your computer connected." />
      ) : null}

      {frozenWarning ? (
        <Banner tone="gold" title="Saved data in this app" body={frozenWarning.sentence} />
      ) : null}

      <View style={{ gap: 6 }}>
        <Text style={s.label}>Who gets it</Text>
        <SegmentedControl options={AUDIENCES} value={audience} onChange={(v) => setField("audience", v)} disabled={busy} />
        <Text style={s.muted}>
          {audience === "everybody"
            ? "Added automatically for everybody in the company."
            : "Teammates can find it under Apps and get it with one tap."}
        </Text>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={s.label}>Name</Text>
        <TextInput value={name} onChangeText={(text) => setField("name", text)} placeholder="App name" placeholderTextColor={c.muted} style={s.input} accessibilityLabel="App name" />
        {Object.prototype.hasOwnProperty.call(remoteChanges, "name") ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Text style={[s.muted, { fontSize: 12, flexShrink: 1 }]} numberOfLines={1}>
              Updated elsewhere: {formatRemoteFieldValue(remoteChanges.name)}
            </Text>
            <Pressable accessibilityRole="button" hitSlop={6} onPress={() => useRemoteValue("name")}>
              <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Use it</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      <View style={{ gap: 6 }}>
        <Text style={s.label}>One line about it</Text>
        <TextInput value={about} onChangeText={(text) => setField("about", text)} placeholder="What this app helps people do" placeholderTextColor={c.muted} style={s.input} accessibilityLabel="Description" />
        {Object.prototype.hasOwnProperty.call(remoteChanges, "about") ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Text style={[s.muted, { fontSize: 12, flexShrink: 1 }]} numberOfLines={1}>
              Updated elsewhere: {formatRemoteFieldValue(remoteChanges.about)}
            </Text>
            <Pressable accessibilityRole="button" hitSlop={6} onPress={() => useRemoteValue("about")}>
              <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Use it</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {isUpdate ? (
        <View style={{ gap: 6 }}>
          <Text style={s.label}>What changed</Text>
          <TextInput
            value={words}
            onChangeText={(text) => setField("words", text)}
            placeholder="e.g. Added a priority filter and bag count"
            placeholderTextColor={c.muted}
            multiline
            style={[s.input, { minHeight: 68, textAlignVertical: "top" }]}
            accessibilityLabel="What changed"
          />
        </View>
      ) : null}

      {loadPreview ? (
        <View style={[s.panelClear, { padding: 12, gap: 8 }]}>
          <View style={s.spread}>
            <Text style={s.label}>Picture admins will see</Text>
            <Text style={{ color: c.green, fontSize: 12, fontWeight: "700" }}>Sample data only</Text>
          </View>
          {previewSrc === undefined ? (
            <View style={[s.row, { justifyContent: "center", paddingVertical: 18 }]}>
              <ActivityIndicator size="small" color={c.accent} />
              <Text style={s.muted}>Drawing preview with sample rows…</Text>
            </View>
          ) : previewSrc ? (
            <Image
              source={{ uri: previewSrc }}
              accessibilityLabel={`Sample preview of ${name || doc.name}`}
              style={{ width: "100%", height: 170, borderRadius: 10, backgroundColor: c.panelAlt }}
              resizeMode="contain"
            />
          ) : (
            <Text style={s.muted}>No picture will be attached from this computer.</Text>
          )}
          <Text style={s.muted}>Made with invented sample values — your real records are never included.</Text>
        </View>
      ) : null}

      <View style={[s.panelClear, { padding: 12, gap: 6 }]}>
        <Text style={s.label}>What teammates will use</Text>
        <Text style={s.muted}>
          Reads: {capabilities.reads.length ? capabilities.reads.join(", ") : "No live connections yet"}
        </Text>
        <Text style={s.muted}>
          Changes: {capabilities.writes.length ? capabilities.writes.join(", ") : "Read-only"}
        </Text>
        <Text style={s.muted}>Everyone signs in with their own account — your keys are never shared.</Text>
      </View>

      <Feedback {...result} />
    </ModalSheet>
  );
}
