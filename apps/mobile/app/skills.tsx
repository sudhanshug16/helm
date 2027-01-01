import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { SkillEffort, SkillSlug, slugifySkillName, type Skill } from "@helm/protocol";
import { MarkdownText } from "../src/components/chat";
import {
  BackHeader, Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, Field, ModalSheet, OfflineBanner, monoFont, useUi,
} from "../src/components/ui";
import { errorText, useHelm } from "../src/lib/helm";
import { useThemeColors } from "../src/lib/theme";

interface Draft { slug: string; title: string; description: string; body: string; effort: SkillEffort | null }

const draftOf = (skill?: Skill): Draft => ({
  slug: skill?.slug ?? "", title: skill?.title ?? "", description: skill?.description ?? "", body: skill?.body ?? "",
  effort: skill?.defaultEffort ?? null,
});

export default function SkillsScreen() {
  const s = useUi();
  const c = useThemeColors();
  const { connection, pod, pods, refresh: tick } = useHelm("skill");
  const online = connection.state === "online";

  const [skills, setSkills] = useState<Skill[]>();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();

  /** Open sheet: an existing skill (reader / editor) or a new one. */
  const [open, setOpen] = useState<{ skill?: Skill; editing: boolean; creating: boolean }>();
  const [loadingSkill, setLoadingSkill] = useState(false);
  const [draft, setDraft] = useState<Draft>(draftOf());
  const [slugTouched, setSlugTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sheetError, setSheetError] = useState<string>();

  const load = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    try {
      setSkills((await pod.rpc("skills.list", { includeArchived })).skills);
      setError(undefined);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [includeArchived, pod]);

  useEffect(() => { if (online) void load(); }, [connection.revision, load, online, tick]);

  async function refresh() {
    setRefreshing(true);
    try { await load(); } finally { setRefreshing(false); }
  }

  async function openSkill(summary: Skill) {
    setSheetError(undefined);
    setOpen({ skill: summary, editing: false, creating: false });
    setDraft(draftOf(summary));
    setLoadingSkill(true);
    try {
      const { skill } = await pod.rpc("skills.get", { id: summary.id });
      setOpen((now) => now?.skill?.id === skill.id ? { ...now, skill } : now);
      setDraft(draftOf(skill));
    } catch (cause) {
      setSheetError(errorText(cause));
    } finally {
      setLoadingSkill(false);
    }
  }

  function startNew() {
    setSheetError(undefined);
    setDraft(draftOf());
    setSlugTouched(false);
    setOpen({ editing: true, creating: true });
  }

  const replace = (skill: Skill) => setSkills((items) => {
    const list = items ?? [];
    const exists = list.some((entry) => entry.id === skill.id);
    const next = exists ? list.map((entry) => entry.id === skill.id ? skill : entry) : [skill, ...list];
    return includeArchived ? next : next.filter((entry) => !entry.archivedAt);
  });

  async function save() {
    if (!open) return;
    const slug = draft.slug.trim();
    if (!SkillSlug.safeParse(slug).success) { setSheetError("Slug: lowercase letters, digits and dashes"); return; }
    if (!draft.title.trim()) { setSheetError("Add a title"); return; }
    setBusy(true);
    setSheetError(undefined);
    try {
      const { skill } = await pod.rpc("skills.upsert", {
        slug, title: draft.title.trim(), description: draft.description.trim(), body: draft.body,
        ...(open.creating ? (draft.effort ? { defaultEffort: draft.effort } : {}) : { defaultEffort: draft.effort }),
      });
      replace(skill);
      setOpen({ skill, editing: false, creating: false });
      setDraft(draftOf(skill));
      setFeedback({ text: open.creating ? `Created "${skill.title}"` : `Saved "${skill.title}"` });
    } catch (cause) {
      setSheetError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function archive(skill: Skill) {
    setBusy(true);
    setSheetError(undefined);
    try {
      const result = await pod.rpc("skills.archive", { id: skill.id, archived: !skill.archivedAt });
      replace(result.skill);
      setOpen((now) => now ? { ...now, skill: result.skill } : now);
      setFeedback({ text: result.skill.archivedAt ? `Archived "${result.skill.title}"` : `Restored "${result.skill.title}"` });
    } catch (cause) {
      setSheetError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  const current = open?.skill;
  const builtins = (skills ?? []).filter((skill) => skill.builtin);
  const custom = (skills ?? []).filter((skill) => !skill.builtin);

  const row = (skill: Skill) => (
    <Pressable key={skill.id} accessibilityRole="button" accessibilityLabel={skill.title} onPress={() => void openSkill(skill)}>
      {({ pressed }) => (
        <View style={[s.panel, { padding: 14, gap: 6, backgroundColor: pressed ? c.panelAlt : c.panel, opacity: skill.archivedAt ? 0.6 : 1 }]}>
          <View style={s.spread}>
            <Text style={{ color: c.text, fontSize: 15, fontWeight: "800", flex: 1 }} numberOfLines={1}>{skill.title}</Text>
            <Text style={{ color: c.muted, fontSize: 20 }}>›</Text>
          </View>
          {skill.description ? <Text style={s.muted} numberOfLines={2}>{skill.description}</Text> : null}
          <View style={s.actions}>
            <Text style={[s.mono, { color: c.muted }]}>/{skill.slug}</Text>
            <Chip label={skill.builtin ? "Built-in" : "Custom"} tone={skill.builtin ? "violet" : "accent"} selected />
            {skill.defaultEffort ? <Chip label={`${skill.defaultEffort} effort`} /> : null}
            {skill.archivedAt ? <Chip label="Archived" tone="gold" selected /> : null}
          </View>
        </View>
      )}
    </Pressable>
  );

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Skills" subtitle="On-demand runbooks for your agents"
        right={online ? <Button size="sm" tone="primary" label="+ New" onPress={startNew} /> : undefined} />
      <ScrollView
        contentContainerStyle={s.page}
        refreshControl={online ? <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} /> : undefined}
      >
        {!connection.url ? <ConnectPodCard /> : !online ? (
          <OfflineBanner
            computerName={pods.find((saved) => saved.url === connection.url)?.name}
            whatWorks="Skills load when your computer reconnects. Your saved chats remain readable on this phone."
            onRetry={() => {
              setRefreshing(true);
              void pod.refreshHealth().then(() => load()).finally(() => setRefreshing(false));
            }}
            retrying={refreshing}
            showSavedChats
          />
        ) : null}
        {error ? <Banner tone="red" title="Couldn't load skills" body={error} /> : null}
        <Feedback {...feedback} />
        {online ? (
          <>
            <Text style={s.muted}>Your agent sees a one-line index of skills and reads the full runbook only when it's relevant.</Text>
            <View style={s.actions}>
              <Chip label={includeArchived ? "Including archived" : "Active only"} selected={includeArchived} onPress={() => setIncludeArchived((value) => !value)} />
            </View>
            {skills === undefined ? <Text style={s.muted}>Loading skills…</Text> : (
              <>
                {custom.length === 0 ? (
                  <EmptyState icon="✎" title="No custom skills yet" body="Write a runbook for how you like vendor payments, travel booking or deploys handled."
                    action={<Button tone="primary" label="+ New Skill" onPress={startNew} />} />
                ) : custom.map(row)}
                {builtins.length ? <Text style={[s.label, { color: c.muted, marginTop: 6 }]}>BUILT-IN WORKERS</Text> : null}
                {builtins.map(row)}
              </>
            )}
          </>
        ) : null}
      </ScrollView>

      <ModalSheet
        visible={Boolean(open)} onClose={() => { if (!busy) setOpen(undefined); }}
        title={open?.creating ? "New Skill" : current?.title}
        footer={open ? (
          open.editing ? (
            <View style={[s.actions, { justifyContent: "flex-end" }]}>
              <Button label="Cancel" disabled={busy} onPress={() => open.creating ? setOpen(undefined) : (setOpen({ ...open, editing: false }), setDraft(draftOf(current)))} />
              <Button tone="primary" label={open.creating ? "Create" : "Save"} loading={busy} onPress={() => void save()} />
            </View>
          ) : current ? (
            <View style={[s.actions, { justifyContent: "flex-end" }]}>
              {!current.builtin ? <Button tone={current.archivedAt ? "normal" : "danger"} label={current.archivedAt ? "Restore" : "Archive"} disabled={busy} onPress={() => void archive(current)} /> : null}
              <Button tone="primary" label="Edit" disabled={loadingSkill || busy} onPress={() => setOpen({ ...open, editing: true })} />
            </View>
          ) : undefined
        ) : undefined}
      >
        {open?.editing ? (
          <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ gap: 12 }}>
            <Field label="Title" value={draft.title} maxLength={120}
              onChangeText={(title) => setDraft((now) => ({ ...now, title, ...(open.creating && !slugTouched && { slug: title.trim() ? slugifySkillName(title) : "" }) }))} />
            {open.creating ? (
              <Field label="Slug" value={draft.slug} autoCapitalize="none" autoCorrect={false} maxLength={64}
                onChangeText={(slug) => { setSlugTouched(true); setDraft((now) => ({ ...now, slug: slug.toLowerCase() })); }} />
            ) : <Text style={s.mono}>/{draft.slug} · slugs never change</Text>}
            <Field label="Description (index line)" value={draft.description} maxLength={500}
              onChangeText={(description) => setDraft((now) => ({ ...now, description }))} placeholder="When should the agent read this?" />
            <View style={{ gap: 6 }}>
              <Text style={s.label}>Default effort</Text>
              <View style={s.actions}>
                <Chip label="Agent default" selected={!draft.effort} onPress={() => setDraft((now) => ({ ...now, effort: null }))} />
                {SkillEffort.options.map((effort) => <Chip key={effort} label={effort} selected={draft.effort === effort} onPress={() => setDraft((now) => ({ ...now, effort }))} />)}
              </View>
            </View>
            <View style={{ gap: 6 }}>
              <Text style={s.label}>Runbook (Markdown)</Text>
              <TextInput value={draft.body} onChangeText={(body) => setDraft((now) => ({ ...now, body }))} multiline accessibilityLabel="Runbook"
                placeholder={"# Vendor payments\n\n- Always confirm the amount…"} placeholderTextColor={c.muted}
                style={[s.input, { minHeight: 240, textAlignVertical: "top", fontFamily: monoFont, fontSize: 13 }]} />
            </View>
            <Feedback text={sheetError} error />
          </KeyboardAvoidingView>
        ) : current ? (
          <>
            <View style={s.actions}>
              <Text style={s.mono}>/{current.slug}</Text>
              <Chip label={current.builtin ? "Built-in" : "Custom"} tone={current.builtin ? "violet" : "accent"} selected />
              {current.defaultEffort ? <Chip label={`${current.defaultEffort} effort`} /> : null}
              {current.archivedAt ? <Chip label="Archived" tone="gold" selected /> : null}
            </View>
            {current.description ? <Text style={s.muted}>{current.description}</Text> : null}
            {current.scopeTools?.length ? (
              <View style={s.actions}>{current.scopeTools.map((tool) => <Chip key={tool} label={tool} />)}</View>
            ) : null}
            {loadingSkill ? <ActivityIndicator color={c.muted} /> : current.body.trim() ? <MarkdownText text={current.body} /> : <Text style={s.muted}>This skill has no runbook yet.</Text>}
            <Feedback text={sheetError} error />
          </>
        ) : null}
      </ModalSheet>
    </SafeAreaView>
  );
}
