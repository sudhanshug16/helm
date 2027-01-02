import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import type { DiagnosticIssue, Matter, MatterDetail } from "@helm/protocol";
import {
  Button, DelayedSpinner, EmptyState, ErrorLine, Field, Icon, IconButton, Menu, Row, ScreenHeader, Section, Sheet, StatusDot, Text,
} from "../src/components/kit";
import { OfflineStrip } from "../src/components/TaskPrimitives";
import { useHelm, useToday } from "../src/lib/helm";
import { layout, radius, space, useThemeColors } from "../src/lib/theme";

function when(iso?: string) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const days = (Date.now() - date.getTime()) / 86_400_000;
  return days < 1 && date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric", year: days > 300 ? "numeric" : undefined });
}

const SOURCE_LABELS: Record<string, string> = {
  thread_message: "Chat",
  event: "Event",
  explicit_remember: "Remembered",
  user_ui: "You",
  migration: "Imported",
};

export default function MemoryScreen() {
  const router = useRouter();
  const c = useThemeColors();
  const { connection, pod, pods, refresh: tick } = useHelm("memory");
  useToday();
  const online = connection.state === "online";

  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<Matter[]>();
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<unknown>();
  const [refreshing, setRefreshing] = useState(false);
  const [problems, setProblems] = useState<DiagnosticIssue[]>([]);
  const [notice, setNotice] = useState<string>();

  const [matters, setMatters] = useState<Matter[]>();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [filterMenu, setFilterMenu] = useState(false);

  // Sheets
  const [matter, setMatter] = useState<MatterDetail>();
  const [matterLoading, setMatterLoading] = useState(false);
  const [note, setNote] = useState("");
  const [creatingMatter, setCreatingMatter] = useState(false);
  const [newMatter, setNewMatter] = useState({ title: "", summary: "", body: "" });
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetError, setSheetError] = useState<unknown>();

  const load = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    try {
      setMatters((await pod.rpc("memory.matters.list", { includeArchived, limit: 100 })).items);
      setError(undefined);
    } catch (cause) {
      setError(cause);
    }
  }, [includeArchived, pod]);

  useEffect(() => { if (online) void load(); }, [connection.revision, load, online, tick]);

  useEffect(() => {
    if (!online) return;
    let active = true;
    pod.callSystem("system.diagnostics", {})
      .then(({ issues }) => { if (active) setProblems(issues.filter((issue) => issue.kind === "memory_copy_failed")); })
      .catch(() => {});
    return () => { active = false; };
  }, [online, pod]);

  useEffect(() => {
    const text = query.trim();
    if (!text || !online) {
      setSearch(undefined);
      return;
    }
    let active = true;
    setSearching(true);
    const timer = setTimeout(() => {
      pod.rpc("memory.matters.search", { query: text, includeArchived, limit: 30 })
        .then((result) => { if (active) setSearch(result.matters); })
        .catch((cause: unknown) => { if (active) setError(cause); })
        .finally(() => { if (active) setSearching(false); });
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  }, [includeArchived, online, pod, query, tick]);

  async function refresh() {
    setRefreshing(true);
    try { await load(); } finally { setRefreshing(false); }
  }

  async function sheetTask(task: () => Promise<void>) {
    setSheetBusy(true);
    setSheetError(undefined);
    try {
      await task();
    } catch (cause) {
      setSheetError(cause);
    } finally {
      setSheetBusy(false);
    }
  }

  async function openMatter(item: Matter) {
    setSheetError(undefined);
    setNote("");
    setMatter({ ...item, events: [], links: [] });
    setMatterLoading(true);
    try {
      setMatter((await pod.rpc("memory.matters.get", { id: item.id })).matter);
    } catch (cause) {
      setSheetError(cause);
    } finally {
      setMatterLoading(false);
    }
  }

  const replaceMatter = (next: MatterDetail) => {
    setMatter(next);
    const replace = (items?: Matter[]) => items?.map((entry) => (entry.id === next.id ? next : entry));
    setMatters(replace);
    setSearch(replace);
  };

  const searchingNow = query.trim().length > 0;

  const renderMatterRow = (item: Matter) => (
    <Row
      key={item.id}
      title={item.title}
      subtitle={item.summary || undefined}
      meta={`${when(item.lastOccurredAt)} · ${item.eventCount}`}
      chevron
      style={item.archivedAt ? styles.archived : undefined}
      onPress={() => void openMatter(item)}
    />
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right"]}>
      <ScreenHeader
        back
        title="Memory"
        subtitle={includeArchived ? "Including archived" : undefined}
        right={
          online ? (
            <>
              <IconButton
                icon="filter"
                accessibilityLabel="Filter memory"
                selected={includeArchived}
                onPress={() => setFilterMenu(true)}
              />
              <Button
                size="sm"
                tone="primary"
                label="New"
                icon="plus"
                onPress={() => {
                  setSheetError(undefined);
                  setNewMatter({ title: "", summary: "", body: "" });
                  setCreatingMatter(true);
                }}
              />
            </>
          ) : undefined
        }
      />

      <KeyboardAvoidingView style={styles.safe} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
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
              <OfflineStrip
                computerName={pods.find((saved) => saved.url === connection.url)?.name}
                whatWorks="Memory lives on your computer and loads when it reconnects. Your saved chats stay readable."
                onRetry={() => {
                  setRefreshing(true);
                  void pod.refreshHealth().then(() => load()).finally(() => setRefreshing(false));
                }}
                retrying={refreshing}
                onSavedChats={() => router.push("/chat")}
              />
            ) : (
              <>
                <View style={styles.gutterPad}>
                  <Field
                    value={query}
                    onChangeText={setQuery}
                    placeholder="Search memory"
                    accessibilityLabel="Search memory"
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="search"
                    leading={<Icon name="search" size={16} color={c.subtle} />}
                    trailing={searching ? <ActivityIndicator size="small" color={c.subtle} /> : undefined}
                    onClear={() => setQuery("")}
                  />
                </View>

                {error ? (
                  <View style={styles.gutterPad}>
                    <ErrorLine error={error} onRetry={() => void load()} onDismiss={() => setError(undefined)} />
                  </View>
                ) : null}

                {problems.map((issue) => (
                  <View key={issue.cause ?? issue.message} style={[styles.warnBox, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
                    <Text variant="meta" weight="medium" tone="warn">Older memory</Text>
                    <Text variant="caption" tone="muted">{issue.cause ? `${issue.message} ${issue.cause}` : issue.message}</Text>
                  </View>
                ))}

                {notice ? (
                  <View style={styles.gutterPad}>
                    <Text variant="meta" tone="ok">{notice}</Text>
                  </View>
                ) : null}

                {searchingNow ? (
                  search ? (
                    <Section title="Matches" detail={String(search.length)}>
                      {search.length === 0 ? (
                        <EmptyState icon="search" title="Nothing remembered" body={`No matches for "${query.trim()}".`} />
                      ) : (
                        search.map(renderMatterRow)
                      )}
                    </Section>
                  ) : (
                    <DelayedSpinner label="Searching…" />
                  )
                ) : matters === undefined ? (
                  <DelayedSpinner />
                ) : matters.length === 0 ? (
                  <EmptyState
                    icon="memory"
                    title="No matters yet"
                    body="Helm remembers ongoing things — deals, trips, projects — as matters with a timeline."
                    actionLabel="New matter"
                    onAction={() => {
                      setSheetError(undefined);
                      setNewMatter({ title: "", summary: "", body: "" });
                      setCreatingMatter(true);
                    }}
                  />
                ) : (
                  <Section>
                    {matters.map(renderMatterRow)}
                  </Section>
                )}
              </>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <Menu
        open={filterMenu}
        onClose={() => setFilterMenu(false)}
        title="Show"
        items={[
          { key: "active", label: "Active only", selected: !includeArchived, onPress: () => setIncludeArchived(false) },
          { key: "all", label: "Include archived", selected: includeArchived, onPress: () => setIncludeArchived(true) },
        ]}
      />

      {/* Matter detail sheet */}
      <Sheet open={Boolean(matter)} onClose={() => setMatter(undefined)} title={matter?.title}>
        {matter ? (
          <>
            <View style={styles.metaLine}>
              <StatusDot tone={matter.archivedAt ? "warn" : "ok"} size={7} />
              <Text variant="caption" tone="muted">
                {matter.archivedAt ? "Archived" : "Active"} · {when(matter.firstOccurredAt)} → {when(matter.lastOccurredAt)} · {matter.eventCount} event{matter.eventCount === 1 ? "" : "s"}
              </Text>
            </View>
            {matter.summary ? <Text variant="body" selectable>{matter.summary}</Text> : null}
            {matter.associations.length > 0 ? (
              <Text variant="caption" tone="subtle">
                {matter.associations.map((a) => `${a.entityType}: ${a.entityId}`).join(" · ")}
              </Text>
            ) : null}

            <View style={[styles.dividerSection, { borderTopColor: c.line }]}>
              <Field
                label="Append note"
                value={note}
                onChangeText={setNote}
                multiline
                placeholder="What happened? Helm adds it to the timeline."
                accessibilityLabel="Note"
              />
              <View style={styles.sheetActions}>
                <Button
                  size="sm"
                  tone="primary"
                  label="Append note"
                  loading={sheetBusy}
                  disabled={!note.trim() || matterLoading}
                  onPress={() => void sheetTask(async () => {
                    const result = await pod.rpc("memory.matters.update", {
                      id: matter.id,
                      expectedLockVersion: matter.lockVersion,
                      note: note.trim(),
                    });
                    replaceMatter(result.matter);
                    setNote("");
                  })}
                />
                <Button
                  size="sm"
                  tone={matter.archivedAt ? "secondary" : "danger"}
                  label={matter.archivedAt ? "Restore" : "Archive"}
                  disabled={sheetBusy || matterLoading}
                  onPress={() => void sheetTask(async () => {
                    const result = await pod.rpc("memory.matters.archive", {
                      id: matter.id,
                      archived: !matter.archivedAt,
                      expectedLockVersion: matter.lockVersion,
                    });
                    replaceMatter(result.matter);
                    if (!includeArchived && result.matter.archivedAt) {
                      setMatters((items) => items?.filter((entry) => entry.id !== result.matter.id));
                    }
                    setNotice(result.matter.archivedAt ? "Matter archived." : "Matter restored.");
                  })}
                />
              </View>
              <ErrorLine error={sheetError} />
            </View>

            <View style={[styles.dividerSection, { borderTopColor: c.line }]}>
              <Text variant="meta" weight="medium" tone="subtle">Evidence timeline</Text>
              {matterLoading ? <DelayedSpinner /> : null}
              {matter.events.map((event) => (
                <View key={event.id} style={styles.eventRow}>
                  <View style={styles.eventDot}>
                    <StatusDot tone={event.decision === "ignore" ? "neutral" : "accent"} size={7} />
                  </View>
                  <View style={styles.eventBody}>
                    <Text variant="caption" tone="subtle">
                      {when(event.occurredAt)} · {SOURCE_LABELS[event.sourceKind] ?? event.sourceKind}
                    </Text>
                    <Text variant="body" selectable>
                      {event.body}{event.truncated ? "…" : ""}
                    </Text>
                  </View>
                </View>
              ))}
              {matter.omittedEvents ? (
                <Text variant="caption" tone="subtle">{matter.omittedEvents} more events not shown</Text>
              ) : null}
              {!matterLoading && matter.events.length === 0 ? (
                <Text variant="meta" tone="muted">No evidence yet.</Text>
              ) : null}
            </View>
          </>
        ) : null}
      </Sheet>

      {/* New Matter sheet */}
      <Sheet
        open={creatingMatter}
        onClose={() => setCreatingMatter(false)}
        title="New matter"
        footer={
          <View style={styles.footerRow}>
            <Button label="Cancel" tone="ghost" onPress={() => setCreatingMatter(false)} />
            <Button
              tone="primary"
              label="Create"
              loading={sheetBusy}
              disabled={!newMatter.title.trim()}
              onPress={() => void sheetTask(async () => {
                const result = await pod.rpc("memory.matters.create", {
                  title: newMatter.title.trim(),
                  summary: newMatter.summary.trim(),
                  ...(newMatter.body.trim() && { body: newMatter.body.trim() }),
                });
                setMatters((items) => [result.matter, ...(items ?? [])]);
                setCreatingMatter(false);
                setNotice(`Created "${result.matter.title}".`);
              })}
            />
          </View>
        }
      >
        <Field
          label="Title"
          value={newMatter.title}
          onChangeText={(title) => setNewMatter((now) => ({ ...now, title }))}
          placeholder="e.g. Kitchen renovation"
          maxLength={200}
          autoFocus
        />
        <Field
          label="Summary"
          value={newMatter.summary}
          onChangeText={(summary) => setNewMatter((now) => ({ ...now, summary }))}
          placeholder="One line"
          maxLength={500}
        />
        <Field
          label="First note"
          value={newMatter.body}
          onChangeText={(body) => setNewMatter((now) => ({ ...now, body }))}
          placeholder="Optional"
          multiline
        />
        <ErrorLine error={sheetError} />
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
    paddingTop: space.xs,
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
  archived: {
    opacity: 0.55,
  },
  warnBox: {
    marginHorizontal: space.gutter,
    padding: space.md,
    gap: 2,
  },
  metaLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  dividerSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.md,
    gap: space.sm,
  },
  sheetActions: {
    flexDirection: "row",
    gap: space.sm,
  },
  footerRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
  eventRow: {
    flexDirection: "row",
    gap: 10,
  },
  eventDot: {
    paddingTop: 6,
  },
  eventBody: {
    flex: 1,
    gap: 2,
  },
});
