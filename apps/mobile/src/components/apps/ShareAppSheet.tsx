import { useEffect, useMemo, useState } from "react";
import { Text, TextInput, View } from "react-native";
import type { AppDoc, AppOrigin } from "@helm/protocol";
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
  onShare,
  onClose,
}: {
  visible: boolean;
  doc: AppDoc;
  origin: AppOrigin | null;
  offline: boolean;
  onShare: (input: { name: string; about: string; audience: "everybody" | "opt_in"; words?: string }) => Promise<{ state: "waiting" | "live"; message: string; release: number }>;
  onClose: () => void;
}) {
  const s = useUi();
  const c = useThemeColors();
  const [name, setName] = useState(doc.name);
  const [about, setAbout] = useState(doc.description ?? "");
  const [audience, setAudience] = useState<"everybody" | "opt_in">("opt_in");
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    if (visible) {
      setName(doc.name);
      setAbout(doc.description ?? "");
      setWords("");
      setResult(undefined);
    }
  }, [doc.description, doc.name, visible]);

  const capabilities = useMemo(() => {
    const reads = new Set<string>();
    const writes = new Set<string>();
    for (const q of Object.values(doc.queries)) {
      if ("connection" in q) {
        const slot = doc.connections?.[q.connection]?.name ?? humanizeValue(q.connection);
        reads.add("resource" in q ? `${humanizeValue(q.resource)} (${slot})` : slot);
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

  async function submit() {
    if (offline || busy || !name.trim()) return;
    setBusy(true);
    setResult(undefined);
    try {
      const res = await onShare({
        name: name.trim(),
        about: about.trim(),
        audience,
        ...(words.trim() ? { words: words.trim() } : {}),
      });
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
      }
    >
      {offline ? (
        <Banner tone="gold" title="You're offline" body="Sharing needs your computer connected." />
      ) : null}

      <View style={{ gap: 6 }}>
        <Text style={s.label}>Who gets it</Text>
        <SegmentedControl options={AUDIENCES} value={audience} onChange={setAudience} disabled={busy} />
        <Text style={s.muted}>
          {audience === "everybody"
            ? "Added automatically for everybody in the company."
            : "Teammates can find it under Apps and get it with one tap."}
        </Text>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={s.label}>Name</Text>
        <TextInput value={name} onChangeText={setName} placeholder="App name" placeholderTextColor={c.muted} style={s.input} accessibilityLabel="App name" />
      </View>

      <View style={{ gap: 6 }}>
        <Text style={s.label}>One line about it</Text>
        <TextInput value={about} onChangeText={setAbout} placeholder="What this app helps people do" placeholderTextColor={c.muted} style={s.input} accessibilityLabel="Description" />
      </View>

      {isUpdate ? (
        <View style={{ gap: 6 }}>
          <Text style={s.label}>What changed</Text>
          <TextInput
            value={words}
            onChangeText={setWords}
            placeholder="e.g. Added a priority filter and bag count"
            placeholderTextColor={c.muted}
            multiline
            style={[s.input, { minHeight: 68, textAlignVertical: "top" }]}
            accessibilityLabel="What changed"
          />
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
