import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Text, TextInput, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { DiagnosticIssue, Matter, MatterDetail } from "@helm/protocol";
import { CloseIcon, SearchIcon } from "../src/components/Icons";
import {
  BackHeader, Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, Field, ModalSheet, OfflineBanner, SectionHeader,
  StatusDot, useUi,
} from "../src/components/ui";
import { errorText, useHelm, useToday } from "../src/lib/helm";
import { useThemeColors } from "../src/lib/theme";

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
  thread_message: "Chat", event: "Event", explicit_remember: "Remembered", user_ui: "You", migration: "Imported",
};

function MatterCard({ matter, onPress }: { matter: Matter; onPress: () => void }) {
  const s = useUi();
  const c = useThemeColors();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={matter.title} onPress={onPress}>
      {({ pressed }) => (
        <View style={[s.panel, { padding: 14, gap: 4, backgroundColor: pressed ? c.panelAlt : c.panel, opacity: matter.archivedAt ? 0.6 : 1 }]}>
          <View style={s.spread}>
            <Text style={{ color: c.text, fontSize: 15, fontWeight: "700", flex: 1 }} numberOfLines={2}>{matter.title}</Text>
            <Text style={s.muted}>{when(matter.lastOccurredAt)} · {matter.eventCount}</Text>
          </View>
          {matter.summary ? <Text style={s.muted} numberOfLines={3}>{matter.summary}</Text> : null}
        </View>
      )}
    </Pressable>
  );
}

export default function MemoryScreen() {
  const s = useUi();
  const c = useThemeColors();
  const { connection, pod, pods, refresh: tick } = useHelm("memory");
  useToday();
  const online = connection.state === "online";

  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<Matter[]>();
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [problems, setProblems] = useState<DiagnosticIssue[]>([]);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();

  const [matters, setMatters] = useState<Matter[]>();
  const [includeArchived, setIncludeArchived] = useState(false);

  // Sheets
  const [matter, setMatter] = useState<MatterDetail>();
  const [matterLoading, setMatterLoading] = useState(false);
  const [note, setNote] = useState("");
  const [creatingMatter, setCreatingMatter] = useState(false);
  const [newMatter, setNewMatter] = useState({ title: "", summary: "", body: "" });
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetError, setSheetError] = useState<string>();

  const load = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    try {
      setMatters((await pod.rpc("memory.matters.list", { includeArchived, limit: 100 })).items);
      setError(undefined);
    } catch (cause) {
      setError(errorText(cause));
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

  // Instant search (debounced).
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
        .catch((cause: unknown) => { if (active) setError(errorText(cause)); })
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
      setSheetError(errorText(cause));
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
      setSheetError(errorText(cause));
    } finally {
      setMatterLoading(false);
    }
  }

  const replaceMatter = (next: MatterDetail) => {
    setMatter(next);
    const replace = (items?: Matter[]) => items?.map((entry) => entry.id === next.id ? next : entry);
    setMatters(replace);
    setSearch(replace);
  };

  const searchingNow = query.trim().length > 0;

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Memory" subtitle="What Helm remembers" />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}
          refreshControl={online ? <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} /> : undefined}
        >
          {!connection.url ? <ConnectPodCard /> : !online ? (
            <OfflineBanner
              computerName={pods.find((saved) => saved.url === connection.url)?.name}
              whatWorks="Memory lives on your computer and loads when it reconnects. Your saved chats remain readable on this phone."
              onRetry={() => {
                setRefreshing(true);
                void pod.refreshHealth().then(() => load()).finally(() => setRefreshing(false));
              }}
              retrying={refreshing}
              showSavedChats
            />
          ) : null}
          {online ? (
            <>
              <View style={[s.row, { backgroundColor: c.panel, borderColor: c.line, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12 }]}>
                <SearchIcon size={16} color={c.muted} />
                <TextInput
                  value={query} onChangeText={setQuery} placeholder="Search memory" placeholderTextColor={c.muted}
                  autoCapitalize="none" autoCorrect={false} returnKeyType="search" accessibilityLabel="Search memory"
                  style={{ flex: 1, minHeight: 44, color: c.text, fontSize: 15 }}
                />
                {searching ? <ActivityIndicator size="small" color={c.muted} /> : query ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Clear search"
                    onPress={() => setQuery("")}
                    style={{ minWidth: 44, minHeight: 44, marginRight: -10, alignItems: "center", justifyContent: "center" }}
                  >
                    <CloseIcon size={14} color={c.muted} />
                  </Pressable>
                ) : null}
              </View>
              {error ? <Banner tone="red" title="Memory error" body={error} onDismiss={() => setError(undefined)} /> : null}
              {problems.map((issue) => <Banner key={issue.cause ?? issue.message} tone="gold" title="Older memory" body={issue.cause ? `${issue.message}\n${issue.cause}` : issue.message} />)}
              <Feedback {...feedback} />
            </>
          ) : null}

          {online && searchingNow ? (
            search ? (
              <>
                <SectionHeader title="Matches" detail={String(search.length)} />
                {search.length === 0 ? <Text style={s.muted}>Nothing remembered for that.</Text> : search.map((item) => (
                  <MatterCard key={item.id} matter={item} onPress={() => void openMatter(item)} />
                ))}
              </>
            ) : <Text style={s.muted}>Searching…</Text>
          ) : online ? (
            <>
              <View style={s.spread}>
                <Chip label={includeArchived ? "Showing archived" : "Active only"} selected={includeArchived} onPress={() => setIncludeArchived((value) => !value)} />
                <Button size="sm" tone="primary" label="+ New Matter" onPress={() => { setSheetError(undefined); setNewMatter({ title: "", summary: "", body: "" }); setCreatingMatter(true); }} />
              </View>
              {matters === undefined ? <Text style={s.muted}>Loading Matters…</Text> : matters.length === 0
                ? <EmptyState icon="◈" title="No Matters yet" body="Helm remembers ongoing things — deals, trips, projects — as Matters with an evidence timeline." />
                : matters.map((item) => <MatterCard key={item.id} matter={item} onPress={() => void openMatter(item)} />)}
            </>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      {/* Matter detail */}
      <ModalSheet visible={Boolean(matter)} onClose={() => setMatter(undefined)} title={matter?.title}>
        {matter ? (
          <>
            <View style={s.actions}>
              {matter.archivedAt ? <Chip label="Archived" tone="gold" selected /> : <Chip label="Active" tone="green" selected />}
              <Text style={s.muted}>{when(matter.firstOccurredAt)} → {when(matter.lastOccurredAt)} · {matter.eventCount} event{matter.eventCount === 1 ? "" : "s"}</Text>
            </View>
            {matter.summary ? <Text selectable style={s.body}>{matter.summary}</Text> : null}
            {matter.associations.length ? (
              <View style={s.actions}>
                {matter.associations.map((association) => (
                  <Chip key={association.id} label={`${association.entityType}: ${association.entityId}`} tone={association.state === "confirmed" ? "accent" : "neutral"} selected={association.state === "confirmed"} />
                ))}
              </View>
            ) : null}
            <View style={[s.stack, s.divider]}>
              <Text style={s.label}>Append note</Text>
              <TextInput value={note} onChangeText={setNote} multiline placeholder="What happened? Helm adds it to the timeline." placeholderTextColor={c.muted}
                style={[s.input, { minHeight: 70, textAlignVertical: "top" }]} accessibilityLabel="Note" />
              <View style={s.actions}>
                <Button size="sm" tone="primary" label="Append note" loading={sheetBusy} disabled={!note.trim() || matterLoading}
                  onPress={() => void sheetTask(async () => {
                    const result = await pod.rpc("memory.matters.update", { id: matter.id, expectedLockVersion: matter.lockVersion, note: note.trim() });
                    replaceMatter(result.matter);
                    setNote("");
                  })} />
                <Button size="sm" tone={matter.archivedAt ? "normal" : "danger"} label={matter.archivedAt ? "Restore" : "Archive"} disabled={sheetBusy || matterLoading}
                  onPress={() => void sheetTask(async () => {
                    const result = await pod.rpc("memory.matters.archive", { id: matter.id, archived: !matter.archivedAt, expectedLockVersion: matter.lockVersion });
                    replaceMatter(result.matter);
                    if (!includeArchived && result.matter.archivedAt) setMatters((items) => items?.filter((entry) => entry.id !== result.matter.id));
                    setFeedback({ text: result.matter.archivedAt ? "Matter archived" : "Matter restored" });
                  })} />
              </View>
              <Feedback text={sheetError} error />
            </View>
            <View style={[s.stack, s.divider]}>
              <Text style={s.label}>Evidence timeline</Text>
              {matterLoading ? <ActivityIndicator color={c.muted} /> : null}
              {matter.events.map((event) => (
                <View key={event.id} style={{ flexDirection: "row", gap: 10 }}>
                  <View style={{ paddingTop: 6 }}><StatusDot tone={event.decision === "ignore" ? "neutral" : event.role === "related" ? "violet" : "accent"} /></View>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={s.muted}>{when(event.occurredAt)} · {SOURCE_LABELS[event.sourceKind] ?? event.sourceKind}</Text>
                    <Text selectable style={s.body}>{event.body}{event.truncated ? "…" : ""}</Text>
                  </View>
                </View>
              ))}
              {matter.omittedEvents ? <Text style={s.muted}>{matter.omittedEvents} more events not shown</Text> : null}
              {!matterLoading && matter.events.length === 0 ? <Text style={s.muted}>No evidence yet.</Text> : null}
            </View>
          </>
        ) : null}
      </ModalSheet>

      {/* New Matter */}
      <ModalSheet visible={creatingMatter} onClose={() => setCreatingMatter(false)} title="New Matter"
        footer={<View style={[s.actions, { justifyContent: "flex-end" }]}>
          <Button label="Cancel" onPress={() => setCreatingMatter(false)} />
          <Button tone="primary" label="Create" loading={sheetBusy} disabled={!newMatter.title.trim()}
            onPress={() => void sheetTask(async () => {
              const result = await pod.rpc("memory.matters.create", {
                title: newMatter.title.trim(), summary: newMatter.summary.trim(), ...(newMatter.body.trim() && { body: newMatter.body.trim() }),
              });
              setMatters((items) => [result.matter, ...(items ?? [])]);
              setCreatingMatter(false);
              setFeedback({ text: `Created "${result.matter.title}"` });
            })} />
        </View>}>
        <Field label="Title" value={newMatter.title} onChangeText={(title) => setNewMatter((now) => ({ ...now, title }))} placeholder="e.g. Kitchen renovation" maxLength={200} />
        <Field label="Summary" value={newMatter.summary} onChangeText={(summary) => setNewMatter((now) => ({ ...now, summary }))} placeholder="One line" maxLength={500} />
        <Field label="First note (optional)" value={newMatter.body} onChangeText={(body) => setNewMatter((now) => ({ ...now, body }))} multiline style={{ minHeight: 80, textAlignVertical: "top" }} />
        <Feedback text={sheetError} error />
      </ModalSheet>
    </SafeAreaView>
  );
}
