import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Text, TextInput, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type {
  Matter, MatterDetail, MemoryEntityCount, MemoryEpisode, MemoryFact, MemorySearchHit, WorkingMemoryBlock,
} from "@helm/protocol";
import { MarkdownText } from "../src/components/MarkdownText";
import {
  BackHeader, Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, Field, ModalSheet, SectionHeader, SegmentedControl,
  StatusDot, monoFont, useUi,
} from "../src/components/ui";
import { errorText, useHelm, useToday } from "../src/lib/helm";
import { useThemeColors } from "../src/lib/theme";

type Tab = "matters" | "blocks" | "episodes" | "facts";
const TABS = [
  { value: "matters", label: "Matters" }, { value: "blocks", label: "Blocks" },
  { value: "episodes", label: "Episodes" }, { value: "facts", label: "Facts" },
] as const;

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

/** Pressable card row used by every list on this screen. */
function Card({ title, subtitle, meta, onPress, dim = false }: { title: string; subtitle?: string; meta?: string; onPress?: () => void; dim?: boolean }) {
  const s = useUi();
  const c = useThemeColors();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={!onPress} onPress={onPress}>
      {({ pressed }) => (
        <View style={[s.panel, { padding: 14, gap: 4, backgroundColor: pressed ? c.panelAlt : c.panel, opacity: dim ? 0.6 : 1 }]}>
          <View style={s.spread}>
            <Text style={{ color: c.text, fontSize: 15, fontWeight: "700", flex: 1 }} numberOfLines={2}>{title}</Text>
            {meta ? <Text style={s.muted}>{meta}</Text> : null}
          </View>
          {subtitle ? <Text style={s.muted} numberOfLines={3}>{subtitle}</Text> : null}
        </View>
      )}
    </Pressable>
  );
}

function FactRow({ fact }: { fact: MemoryFact }) {
  const s = useUi();
  const c = useThemeColors();
  return (
    <View style={[s.panel, { padding: 12, gap: 4 }]}>
      <Text selectable style={{ color: c.text, fontSize: 14, lineHeight: 20 }}>
        <Text style={{ fontWeight: "800" }}>{fact.entity}</Text>
        <Text style={{ color: c.muted }}> · {fact.predicate} · </Text>
        {fact.object}
      </Text>
      <View style={s.actions}>
        <Chip label={fact.factType.replace(/_/g, " ")} />
        <Text style={s.muted}>{Math.round(fact.confidence * 100)}% · learned {when(fact.ingestedAt)}</Text>
      </View>
    </View>
  );
}

export default function MemoryScreen() {
  const s = useUi();
  const c = useThemeColors();
  const { connection, pod, refresh: tick } = useHelm("memory");
  useToday();
  const online = connection.state === "online";

  const [tab, setTab] = useState<Tab>("matters");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<{ hits: MemorySearchHit[]; episodes: MemoryEpisode[] }>();
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();

  const [matters, setMatters] = useState<Matter[]>();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [blocks, setBlocks] = useState<WorkingMemoryBlock[]>();
  const [episodes, setEpisodes] = useState<MemoryEpisode[]>();
  const [episodeTotal, setEpisodeTotal] = useState(0);
  const [facts, setFacts] = useState<MemoryFact[]>();
  const [entities, setEntities] = useState<MemoryEntityCount[]>([]);
  const [entity, setEntity] = useState<string>();

  // Sheets
  const [matter, setMatter] = useState<MatterDetail>();
  const [matterLoading, setMatterLoading] = useState(false);
  const [note, setNote] = useState("");
  const [creatingMatter, setCreatingMatter] = useState(false);
  const [newMatter, setNewMatter] = useState({ title: "", summary: "", body: "" });
  const [block, setBlock] = useState<WorkingMemoryBlock>();
  const [blockDraft, setBlockDraft] = useState("");
  const [creatingBlock, setCreatingBlock] = useState(false);
  const [newBlock, setNewBlock] = useState({ label: "", content: "" });
  const [episode, setEpisode] = useState<MemoryEpisode>();
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetError, setSheetError] = useState<string>();

  const loadTab = useCallback(async (which: Tab) => {
    if (pod.getSnapshot().state !== "online") return;
    try {
      if (which === "matters") setMatters((await pod.rpc("memory.matters.list", { includeArchived, limit: 100 })).items);
      else if (which === "blocks") setBlocks((await pod.rpc("memory.blocks.list", {})).blocks);
      else if (which === "episodes") {
        const result = await pod.rpc("memory.episodes.list", { limit: 40, maxContentChars: 400 });
        setEpisodes(result.episodes);
        setEpisodeTotal(result.total);
      } else {
        const result = await pod.rpc("memory.facts.list", { onlyCurrent: true, limit: 80, ...(entity && { entity }) });
        setFacts(result.facts);
        if (!entity) setEntities(result.entities.slice(0, 30));
      }
      setError(undefined);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [entity, includeArchived, pod]);

  useEffect(() => { if (online) void loadTab(tab); }, [connection.revision, loadTab, online, tab, tick]);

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
      pod.rpc("memory.search", { query: text, limit: 20 })
        .then((result) => { if (active) setSearch({ hits: result.hits, episodes: result.episodes ?? [] }); })
        .catch((cause: unknown) => { if (active) setError(errorText(cause)); })
        .finally(() => { if (active) setSearching(false); });
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  }, [online, pod, query]);

  async function refresh() {
    setRefreshing(true);
    try { await loadTab(tab); } finally { setRefreshing(false); }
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
    setMatters((items) => items?.map((entry) => entry.id === next.id ? next : entry));
  };

  async function openEpisode(item: MemoryEpisode) {
    setEpisode(item);
    setSheetError(undefined);
    if (!item.truncated) return;
    try {
      setEpisode((await pod.rpc("memory.episodes.get", { id: item.id })).episode);
    } catch (cause) {
      setSheetError(errorText(cause));
    }
  }

  const searchingNow = query.trim().length > 0;

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Memory" subtitle="Matters, working blocks, episodes & facts" />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}
          refreshControl={online ? <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} /> : undefined}
        >
          {!connection.url ? <ConnectPodCard /> : !online ? <Banner tone="gold" title="Pod offline" body="Memory lives on your pod. It loads when the pod reconnects." /> : null}
          {online ? (
            <>
              <View style={[s.row, { backgroundColor: c.panel, borderColor: c.line, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12 }]}>
                <Text style={{ color: c.muted, fontSize: 16 }}>⌕</Text>
                <TextInput
                  value={query} onChangeText={setQuery} placeholder="Search facts & episodes" placeholderTextColor={c.muted}
                  autoCapitalize="none" autoCorrect={false} returnKeyType="search" accessibilityLabel="Search memory"
                  style={{ flex: 1, minHeight: 44, color: c.text, fontSize: 15 }}
                />
                {searching ? <ActivityIndicator size="small" color={c.muted} /> : query ? (
                  <Pressable accessibilityRole="button" accessibilityLabel="Clear search" hitSlop={10} onPress={() => setQuery("")}>
                    <Text style={{ color: c.muted, fontSize: 16, fontWeight: "700" }}>✕</Text>
                  </Pressable>
                ) : null}
              </View>
              {error ? <Banner tone="red" title="Memory error" body={error} onDismiss={() => setError(undefined)} /> : null}
              <Feedback {...feedback} />
            </>
          ) : null}

          {online && searchingNow ? (
            search ? (
              <>
                <SectionHeader title="Facts" detail={String(search.hits.length)} />
                {search.hits.length === 0 ? <Text style={s.muted}>No matching facts.</Text> : search.hits.map((hit) => <FactRow key={hit.fact.id} fact={hit.fact} />)}
                <SectionHeader title="Episodes" detail={String(search.episodes.length)} />
                {search.episodes.length === 0 ? <Text style={s.muted}>No matching episodes.</Text> : search.episodes.map((item) => (
                  <Card key={item.id} title={item.snippet ?? item.content.slice(0, 160)} meta={when(item.occurredAt)} subtitle={`${item.kind} · ${item.actor}`} onPress={() => void openEpisode(item)} />
                ))}
              </>
            ) : <Text style={s.muted}>Searching…</Text>
          ) : online ? (
            <>
              <SegmentedControl options={TABS} value={tab} onChange={setTab} />

              {tab === "matters" ? (
                <>
                  <View style={s.spread}>
                    <Chip label={includeArchived ? "Showing archived" : "Active only"} selected={includeArchived} onPress={() => setIncludeArchived((value) => !value)} />
                    <Button size="sm" tone="primary" label="+ New Matter" onPress={() => { setSheetError(undefined); setNewMatter({ title: "", summary: "", body: "" }); setCreatingMatter(true); }} />
                  </View>
                  {matters === undefined ? <Text style={s.muted}>Loading Matters…</Text> : matters.length === 0
                    ? <EmptyState icon="◈" title="No Matters yet" body="Helm remembers ongoing things — deals, trips, projects — as Matters with an evidence timeline." />
                    : matters.map((item) => (
                      <Card key={item.id} title={item.title} subtitle={item.summary || undefined} dim={Boolean(item.archivedAt)}
                        meta={`${when(item.lastOccurredAt)} · ${item.eventCount}`} onPress={() => void openMatter(item)} />
                    ))}
                </>
              ) : null}

              {tab === "blocks" ? (
                <>
                  <View style={s.spread}>
                    <Text style={[s.muted, { flex: 1 }]}>Always-in-context notes your agents read on every turn.</Text>
                    <Button size="sm" tone="primary" label="+ New Block" onPress={() => { setSheetError(undefined); setNewBlock({ label: "", content: "" }); setCreatingBlock(true); }} />
                  </View>
                  {blocks === undefined ? <Text style={s.muted}>Loading blocks…</Text> : blocks.length === 0
                    ? <EmptyState icon="▤" title="No working-memory blocks" />
                    : blocks.map((item) => (
                      <Card key={item.id} title={item.label} subtitle={item.content || "(empty)"} meta={`${item.scope} · v${item.version}`}
                        onPress={() => { setSheetError(undefined); setBlock(item); setBlockDraft(item.content); }} />
                    ))}
                </>
              ) : null}

              {tab === "episodes" ? (
                <>
                  {episodes ? <Text style={s.muted}>{episodeTotal} episode{episodeTotal === 1 ? "" : "s"} · newest first</Text> : null}
                  {episodes === undefined ? <Text style={s.muted}>Loading episodes…</Text> : episodes.length === 0
                    ? <EmptyState icon="◷" title="No episodes yet" />
                    : episodes.map((item) => (
                      <Card key={item.id} title={item.content.replace(/\s+/g, " ").slice(0, 160) || item.kind} subtitle={`${item.kind} · ${item.actor}`}
                        meta={when(item.occurredAt)} onPress={() => void openEpisode(item)} />
                    ))}
                </>
              ) : null}

              {tab === "facts" ? (
                <>
                  {entities.length ? (
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                      <Chip label="All" selected={!entity} onPress={() => setEntity(undefined)} />
                      {entities.map((item) => (
                        <Chip key={item.entity} label={`${item.entity} · ${item.count}`} selected={entity === item.entity}
                          onPress={() => setEntity(entity === item.entity ? undefined : item.entity)} />
                      ))}
                    </ScrollView>
                  ) : null}
                  {facts === undefined ? <Text style={s.muted}>Loading facts…</Text> : facts.length === 0
                    ? <EmptyState icon="◇" title="No facts" body="Facts appear as your agents learn about people, rules and preferences." />
                    : facts.map((fact) => <FactRow key={fact.id} fact={fact} />)}
                </>
              ) : null}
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

      {/* Block editor */}
      <ModalSheet visible={Boolean(block)} onClose={() => setBlock(undefined)} title={block?.label}
        footer={block ? <View style={[s.actions, { justifyContent: "flex-end" }]}>
          <Button label="Cancel" onPress={() => setBlock(undefined)} />
          <Button tone="primary" label="Save" loading={sheetBusy} disabled={blockDraft === block.content}
            onPress={() => void sheetTask(async () => {
              try {
                const result = await pod.rpc("memory.blocks.update", { id: block.id, content: blockDraft, expectedVersion: block.version });
                setBlocks((items) => items?.map((entry) => entry.id === result.block.id ? result.block : entry));
                setBlock(undefined);
                setFeedback({ text: `Saved "${result.block.label}"` });
              } catch (cause) {
                const latest = (await pod.rpc("memory.blocks.list", {}).catch(() => undefined))?.blocks.find((entry) => entry.id === block.id);
                if (latest && latest.version !== block.version) {
                  setBlock(latest);
                  setBlocks((items) => items?.map((entry) => entry.id === latest.id ? latest : entry));
                  throw new Error(`Someone else updated this block (v${latest.version}). Your edit is kept — review and save again.`);
                }
                throw cause;
              }
            })} />
        </View> : undefined}>
        {block ? (
          <>
            <Text style={s.muted}>{block.scope}{block.scope !== "global" ? ` · ${block.scopeId}` : ""} · v{block.version} · updated {when(block.updatedAt)} by {block.updatedBy}</Text>
            <TextInput value={blockDraft} onChangeText={setBlockDraft} multiline accessibilityLabel="Block content"
              style={[s.input, { minHeight: 220, textAlignVertical: "top", fontFamily: monoFont, fontSize: 13 }]} />
            <Feedback text={sheetError} error />
          </>
        ) : null}
      </ModalSheet>

      {/* New block */}
      <ModalSheet visible={creatingBlock} onClose={() => setCreatingBlock(false)} title="New Block"
        footer={<View style={[s.actions, { justifyContent: "flex-end" }]}>
          <Button label="Cancel" onPress={() => setCreatingBlock(false)} />
          <Button tone="primary" label="Create" loading={sheetBusy} disabled={!newBlock.label.trim()}
            onPress={() => void sheetTask(async () => {
              const result = await pod.rpc("memory.blocks.create", { label: newBlock.label.trim(), content: newBlock.content });
              setBlocks((items) => [result.block, ...(items ?? []).filter((entry) => entry.id !== result.block.id)]);
              setCreatingBlock(false);
              setFeedback({ text: result.created ? `Created "${result.block.label}"` : `"${result.block.label}" already exists` });
            })} />
        </View>}>
        <Field label="Label" value={newBlock.label} onChangeText={(label) => setNewBlock((now) => ({ ...now, label }))} placeholder="e.g. Travel preferences" maxLength={120} />
        <Field label="Content" value={newBlock.content} onChangeText={(content) => setNewBlock((now) => ({ ...now, content }))} multiline style={{ minHeight: 140, textAlignVertical: "top" }} />
        <Text style={s.muted}>Global block — visible to every agent.</Text>
        <Feedback text={sheetError} error />
      </ModalSheet>

      {/* Episode */}
      <ModalSheet visible={Boolean(episode)} onClose={() => setEpisode(undefined)} title={episode ? `${episode.kind} · ${when(episode.occurredAt)}` : undefined}>
        {episode ? (
          <>
            <Text style={s.muted}>{episode.actor}{episode.roleId ? ` · ${episode.roleId}` : ""}{episode.threadId ? ` · thread ${episode.threadId}` : ""}</Text>
            {episode.truncated ? <ActivityIndicator color={c.muted} /> : null}
            <MarkdownText text={episode.content} />
            <Feedback text={sheetError} error />
          </>
        ) : null}
      </ModalSheet>
    </SafeAreaView>
  );
}
