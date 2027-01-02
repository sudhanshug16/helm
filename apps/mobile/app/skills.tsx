import { useCallback, useEffect, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { SkillEffort, SkillSlug, slugifySkillName, type Skill } from "@helm/protocol";
import { MarkdownText } from "../src/components/chat";
import {
  Button, DelayedSpinner, EmptyState, ErrorLine, Field, FilterStrip, IconButton, Menu, OfflineBanner, Row, ScreenHeader, Section, Sheet, Text,
} from "../src/components/kit";
import { useHelm } from "../src/lib/helm";
import { layout, monoFont, space, useThemeColors } from "../src/lib/theme";

interface Draft {
  slug: string;
  title: string;
  description: string;
  body: string;
  effort: SkillEffort | null;
}

const EFFORT_LABELS: Record<SkillEffort, string> = {
  low: "Quick",
  medium: "Normal",
  high: "Thorough",
  xhigh: "Deep",
};

const draftOf = (skill?: Skill): Draft => ({
  slug: skill?.slug ?? "",
  title: skill?.title ?? "",
  description: skill?.description ?? "",
  body: skill?.body ?? "",
  effort: skill?.defaultEffort ?? null,
});

export default function SkillsScreen() {
  const router = useRouter();
  const c = useThemeColors();
  const { connection, pod, pods, refresh: tick } = useHelm("skill");
  const online = connection.state === "online";

  const [skills, setSkills] = useState<Skill[]>();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [filterMenu, setFilterMenu] = useState(false);
  const [error, setError] = useState<unknown>();
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string>();

  const [open, setOpen] = useState<{ skill?: Skill; editing: boolean; creating: boolean }>();
  const [loadingSkill, setLoadingSkill] = useState(false);
  const [draft, setDraft] = useState<Draft>(draftOf());
  const [slugTouched, setSlugTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sheetError, setSheetError] = useState<unknown>();

  const load = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    try {
      setSkills((await pod.rpc("skills.list", { includeArchived })).skills);
      setError(undefined);
    } catch (cause) {
      setError(cause);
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
      setOpen((now) => (now?.skill?.id === skill.id ? { ...now, skill } : now));
      setDraft(draftOf(skill));
    } catch (cause) {
      setSheetError(cause);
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

  const replace = (skill: Skill) =>
    setSkills((items) => {
      const list = items ?? [];
      const exists = list.some((entry) => entry.id === skill.id);
      const next = exists ? list.map((entry) => (entry.id === skill.id ? skill : entry)) : [skill, ...list];
      return includeArchived ? next : next.filter((entry) => !entry.archivedAt);
    });

  async function save() {
    if (!open) return;
    const slug = draft.slug.trim();
    if (!SkillSlug.safeParse(slug).success) {
      setSheetError("Short name: lowercase letters, numbers, and dashes only.");
      return;
    }
    if (!draft.title.trim()) {
      setSheetError("Add a title.");
      return;
    }
    setBusy(true);
    setSheetError(undefined);
    try {
      const { skill } = await pod.rpc("skills.upsert", {
        slug,
        title: draft.title.trim(),
        description: draft.description.trim(),
        body: draft.body,
        ...(open.creating ? (draft.effort ? { defaultEffort: draft.effort } : {}) : { defaultEffort: draft.effort }),
      });
      replace(skill);
      setOpen({ skill, editing: false, creating: false });
      setDraft(draftOf(skill));
      setNotice(open.creating ? `Created "${skill.title}".` : `Saved "${skill.title}".`);
    } catch (cause) {
      setSheetError(cause);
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
      setOpen((now) => (now ? { ...now, skill: result.skill } : now));
      setNotice(result.skill.archivedAt ? `Archived "${result.skill.title}".` : `Restored "${result.skill.title}".`);
    } catch (cause) {
      setSheetError(cause);
    } finally {
      setBusy(false);
    }
  }

  const current = open?.skill;
  const builtins = (skills ?? []).filter((skill) => skill.builtin);
  const custom = (skills ?? []).filter((skill) => !skill.builtin);

  const renderRow = (skill: Skill) => (
    <Row
      key={skill.id}
      title={skill.title}
      subtitle={skill.description || `/${skill.slug}`}
      value={skill.archivedAt ? "Archived" : undefined}
      chevron
      style={skill.archivedAt ? styles.archived : undefined}
      onPress={() => void openSkill(skill)}
    />
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right", "bottom"]}>
      <ScreenHeader
        back
        title="Skills"
        subtitle={includeArchived ? "Including archived" : undefined}
        right={
          online ? (
            <>
              <IconButton
                icon="filter"
                accessibilityLabel="Filter skills"
                selected={includeArchived}
                onPress={() => setFilterMenu(true)}
              />
              <IconButton icon="plus" accessibilityLabel="New skill" onPress={startNew} />
            </>
          ) : undefined
        }
      />

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          online ? <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.subtle} colors={[c.accent]} /> : undefined
        }
      >
        <View style={styles.inner}>
          {!connection.url ? (
            <EmptyState
              icon="computer"
              title="Connect your computer"
              body="Open Settings › Computers › Add phone on your computer and scan the QR code or paste the link."
              actionLabel="Connect"
              onAction={() => router.push("/join")}
            />
          ) : !online ? (
            <OfflineBanner
              computerName={pods.find((saved) => saved.url === connection.url)?.name}
              whatWorks="Skills load when your computer reconnects. Saved chats stay readable."
              onRetry={() => {
                setRefreshing(true);
                void pod.refreshHealth().then(() => load()).finally(() => setRefreshing(false));
              }}
              retrying={refreshing}
              showSavedChats
            />
          ) : (
            <>
              {error ? (
                <View style={styles.gutterPad}>
                  <ErrorLine error={error} onRetry={() => void load()} />
                </View>
              ) : null}
              {notice ? (
                <View style={styles.gutterPad}>
                  <Text variant="meta" tone="ok">{notice}</Text>
                </View>
              ) : null}

              {skills === undefined ? (
                <DelayedSpinner />
              ) : builtins.length === 0 && custom.length === 0 ? (
                <EmptyState
                  icon="skills"
                  title="No skills yet"
                  body="Write instructions for how you like vendor payments, returns, or daily checks handled."
                />
              ) : (
                <View style={styles.sections}>
                  {custom.length > 0 ? (
                    <Section title="Yours" detail={String(custom.length)}>
                      {custom.map(renderRow)}
                    </Section>
                  ) : null}

                  {builtins.length > 0 ? (
                    <Section title="Built-in" detail={String(builtins.length)}>
                      {builtins.map(renderRow)}
                    </Section>
                  ) : null}

                  {custom.length === 0 ? (
                    <Section title="Yours">
                      <View style={styles.gutterPad}>
                        <Text variant="meta" tone="muted">No custom skills yet</Text>
                      </View>
                    </Section>
                  ) : null}
                </View>
              )}
            </>
          )}
        </View>
      </ScrollView>

      <Menu
        open={filterMenu}
        onClose={() => setFilterMenu(false)}
        title="Show"
        items={[
          { key: "active", label: "Active only", selected: !includeArchived, onPress: () => setIncludeArchived(false) },
          { key: "all", label: "Include archived", selected: includeArchived, onPress: () => setIncludeArchived(true) },
        ]}
      />

      <Sheet
        open={Boolean(open)}
        onClose={() => { if (!busy) setOpen(undefined); }}
        dismissDisabled={busy}
        title={open?.creating ? "New skill" : current?.title}
        footer={
          open ? (
            open.editing ? (
              <View style={styles.footerRow}>
                <Button
                  label="Cancel"
                  tone="ghost"
                  disabled={busy}
                  onPress={() =>
                    open.creating
                      ? setOpen(undefined)
                      : (setOpen({ ...open, editing: false }), setDraft(draftOf(current)))
                  }
                />
                <Button tone="primary" label={open.creating ? "Create" : "Save"} loading={busy} onPress={() => void save()} />
              </View>
            ) : current ? (
              <View style={styles.footerRow}>
                {!current.builtin ? (
                  <Button
                    tone={current.archivedAt ? "secondary" : "danger"}
                    label={current.archivedAt ? "Restore" : "Archive"}
                    disabled={busy}
                    onPress={() => void archive(current)}
                  />
                ) : null}
                <Button tone="primary" label="Edit" disabled={loadingSkill || busy} onPress={() => setOpen({ ...open, editing: true })} />
              </View>
            ) : undefined
          ) : undefined
        }
      >
        {open?.editing ? (
          <View style={styles.form}>
            <Field
              label="Title"
              value={draft.title}
              maxLength={120}
              autoFocus={open.creating}
              onChangeText={(title) =>
                setDraft((now) => ({
                  ...now,
                  title,
                  ...(open.creating && !slugTouched && { slug: title.trim() ? slugifySkillName(title) : "" }),
                }))
              }
            />
            {open.creating ? (
              <Field
                label="Short name"
                value={draft.slug}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={64}
                onChangeText={(slug) => {
                  setSlugTouched(true);
                  setDraft((now) => ({ ...now, slug: slug.toLowerCase() }));
                }}
              />
            ) : (
              <Text variant="caption" tone="subtle" mono>
                /{draft.slug} · cannot change later
              </Text>
            )}
            <Field
              label="Description"
              value={draft.description}
              maxLength={500}
              placeholder="When should Helm use this?"
              onChangeText={(description) => setDraft((now) => ({ ...now, description }))}
            />
            <View style={styles.effortGroup}>
              <Text variant="meta" weight="medium" tone="muted">Thinking depth</Text>
              <FilterStrip
                scrollable
                options={[
                  { value: "__default__", label: "Default" },
                  ...SkillEffort.options.map((effort) => ({ value: effort, label: EFFORT_LABELS[effort] })),
                ]}
                value={draft.effort ?? "__default__"}
                onChange={(next) => setDraft((now) => ({ ...now, effort: next === "__default__" ? null : (next as SkillEffort) }))}
                style={styles.noPad}
              />
            </View>
            <Field
              label="Instructions"
              value={draft.body}
              onChangeText={(body) => setDraft((now) => ({ ...now, body }))}
              multiline
              accessibilityLabel="Instructions"
              placeholder={"# Vendor payments\n\n- Always confirm the amount…"}
              style={styles.runbookInput}
            />
            <ErrorLine error={sheetError} />
          </View>
        ) : current ? (
          <View style={styles.reader}>
            <Text variant="caption" tone="subtle" mono>
              {[
                `/${current.slug}`,
                current.builtin ? "Built-in" : "Yours",
                current.defaultEffort ? EFFORT_LABELS[current.defaultEffort] : undefined,
                current.archivedAt ? "Archived" : undefined,
              ].filter(Boolean).join(" · ")}
            </Text>
            {current.description ? <Text variant="meta" tone="muted">{current.description}</Text> : null}
            {current.scopeTools?.length ? (
              <Text variant="caption" tone="subtle">
                Tools: {current.scopeTools.join(", ")}
              </Text>
            ) : null}
            {loadingSkill ? (
              <DelayedSpinner />
            ) : current.body.trim() ? (
              <MarkdownText text={current.body} />
            ) : (
              <Text variant="meta" tone="muted">No instructions written yet.</Text>
            )}
            <ErrorLine error={sheetError} />
          </View>
        ) : null}
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: space.xxl,
    paddingTop: space.md,
  },
  inner: {
    width: "100%",
    maxWidth: layout.maxContentWidth,
    alignSelf: "center",
    gap: space.md,
  },
  gutterPad: {
    paddingHorizontal: space.gutter,
  },
  sections: {
    gap: space.lg,
  },
  archived: {
    opacity: 0.55,
  },
  form: {
    gap: space.md,
  },
  effortGroup: {
    gap: space.xs,
  },
  noPad: {
    paddingHorizontal: 0,
  },
  runbookInput: {
    minHeight: 200,
    textAlignVertical: "top",
    fontFamily: monoFont,
    fontSize: 13,
    lineHeight: 18,
  },
  reader: {
    gap: space.sm,
  },
  footerRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
});
