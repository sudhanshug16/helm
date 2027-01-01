import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, RefreshControl, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  safeImageSrc,
  toPlainError,
  type CompanySetupItemStatus, type CompanySetupStatus, type ConflictResolutionAnswer, type HubApprovalItem, type SetupItemKind,
} from "@helm/protocol";
import { QuestionsCard } from "../src/components/apps/NewsAndConflicts";
import { loadCompanyStatusCache, saveCompanyStatusCache } from "../src/components/apps/offline-cache";
import { formatUpdateDate, isRealUpdateWords, shortClockTime, timeAgo } from "../src/components/apps/types";
import {
  BackHeader, Banner, Button, Chip, EmptyState, Feedback, ModalSheet, OfflineBanner, Panel, SectionHeader, StatusDot, useUi, type Tone,
} from "../src/components/ui";
import { CheckIcon } from "../src/components/Icons";
import { errorText, purgeCompanyDataOnPhone, useHelm } from "../src/lib/helm";
import { useThemeColors } from "../src/lib/theme";

const KIND_LABELS: Record<SetupItemKind, string> = {
  app: "Apps",
  connection: "Tools",
  skill: "Skills",
  fact: "Company facts",
  site: "Sites",
  dictation_word: "Dictation words",
  dictation_snippet: "Dictation snippets",
  dictation_config: "Dictation",
  schedule: "Schedules",
  automation: "Automations",
  habit: "Habits",
  harness: "Tools",
  first_step: "First steps",
};

function itemStateChip(state: CompanySetupItemStatus["state"]): { label: string; tone: Tone } {
  switch (state) {
    case "on": return { label: "Active", tone: "green" };
    case "removed_here": return { label: "Removed here", tone: "neutral" };
    case "removed_upstream": return { label: "Removed by company", tone: "gold" };
    case "conflict": return { label: "Needs choice", tone: "gold" };
  }
}

function roleLabel(role: CompanySetupStatus["role"]): string {
  switch (role) {
    case "admin": return "Admin";
    case "editor": return "Editor";
    case "person": return "Person";
    default: return "Not connected";
  }
}

/** Strip boilerplate no-op sync phrases (e.g. "Everything is up to date.") from update notes. */
function cleanUpdateWords(raw: string): string {
  return raw
    .replace(/\bEverything is up to date[.!]?\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Split a news entry into its plain-English source name and description (never "Update 2"). */
function parseNewsEntry(entry: { release: number; at: string; words: string }): {
  sourceName: string;
  body: string;
  at: string;
} | undefined {
  const raw = entry.words.trim();
  const match = /^([^:\n]{2,64}):\s+(.+)$/s.exec(raw);
  if (match) {
    const body = cleanUpdateWords(match[2]!);
    if (!isRealUpdateWords(body)) return undefined;
    return {
      sourceName: match[1]!.trim(),
      body,
      at: entry.at,
    };
  }
  const body = cleanUpdateWords(raw);
  if (!isRealUpdateWords(body)) return undefined;
  return {
    sourceName: "Company setup",
    body,
    at: entry.at,
  };
}

function splitTechnicalSuffix(line: string): { plain: string; tech?: string } {
  const m = /^(.*?)\s+\(([a-z0-9_.-]+\.[a-z0-9_.-]+)\)\s*$/i.exec(line.trim());
  if (!m) return { plain: line };
  return { plain: m[1]!, tech: m[2]! };
}

function renderFactItems(items: string[], textColor: string, mutedColor: string) {
  return items.map((line, i) => {
    const { plain, tech } = splitTechnicalSuffix(line);
    return (
      <Text key={`${line}-${i}`} style={{ color: textColor }}>
        {i > 0 ? ", " : ""}
        {plain}
        {tech ? <Text style={{ color: mutedColor, fontSize: 11 }}> ({tech})</Text> : null}
      </Text>
    );
  });
}

function canItemGoBack(item: CompanySetupItemStatus): boolean {
  if (typeof item.canGoBack === "boolean") return item.canGoBack;
  return item.state === "removed_here" || item.state === "conflict";
}

/**
 * Settings › Company screen (`/company`):
 * - Shows what you have from the company, what you changed, First steps checklist,
 *   What's new, Questions (conflicts), Go back, Check for updates, and Admin approvals.
 * - Offline shows the last saved snapshot with its time and disables changes cleanly.
 */
export default function CompanySettingsScreen() {
  const s = useUi();
  const c = useThemeColors();
  const { connection, pod, pods, refresh: streamRefresh } = useHelm("hub");
  const online = connection.state === "online";

  const [status, setStatus] = useState<CompanySetupStatus>();
  const [savedAt, setSavedAt] = useState<string>();
  const [approvals, setApprovals] = useState<HubApprovalItem[]>([]);
  const [releases, setReleases] = useState<{ number: number; at: string; author: string; words: string; itemCount: number }[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [busyKey, setBusyKey] = useState<string>();
  const [error, setError] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [pendingAgreement, setPendingAgreement] = useState<string[]>();
  const [releasesOpen, setReleasesOpen] = useState(false);

  // Hydrate cached company setup so offline shows what was there last with its time.
  useEffect(() => {
    if (!connection.url) return;
    let active = true;
    void loadCompanyStatusCache(connection.url).then((cached) => {
      if (!active || !cached) return;
      setStatus((cur) => cur ?? cached.data);
      setSavedAt((cur) => cur ?? cached.savedAt);
    });
    return () => { active = false; };
  }, [connection.url]);

  const load = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    setLoading(true);
    try {
      const api = pod.companyApi();
      const next = await api.setupStatus();
      setStatus(next);
      setError(undefined);
      const url = pod.getSnapshot().url;
      if (url) {
        if (next.connected) {
          const cached = await saveCompanyStatusCache(url, next);
          setSavedAt(cached.savedAt);
        } else {
          await purgeCompanyDataOnPhone("sign_out", url);
          setSavedAt(undefined);
        }
      }
      if (next.connected) {
        const [relRes, appRes] = await Promise.all([
          api.setupReleases({ limit: 20 }).catch(() => ({ releases: [] })),
          next.role === "admin" ? api.approvalsList().catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
        ]);
        setReleases(relRes.releases);
        setApprovals(appRes.items);
      } else {
        setReleases([]);
        setApprovals([]);
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, [pod]);

  useEffect(() => {
    if (online) void load();
  }, [connection.revision, load, online, streamRefresh]);

  async function refresh() {
    setRefreshing(true);
    try {
      await load();
    } finally {
      setRefreshing(false);
    }
  }

  async function syncNow(agreed: string[] = []) {
    if (!online || syncing) return;
    setSyncing(true);
    setFeedback(undefined);
    try {
      const res = await pod.companyApi().setupSync({ agreed });
      setStatus(res.status);
      setPendingAgreement(undefined);
      if (res.needsAgreement && res.needsAgreement.length > 0) {
        setPendingAgreement(res.needsAgreement);
      } else if (res.conflictCount > 0) {
        setFeedback({ text: `Updated. ${res.conflictCount} question${res.conflictCount === 1 ? "" : "s"} waiting for your choice.` });
      } else if (res.updatedCount > 0) {
        setFeedback({ text: `Updated ${res.updatedCount} item${res.updatedCount === 1 ? "" : "s"} from your company.` });
      } else {
        setFeedback({ text: "Everything is up to date." });
      }
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setSyncing(false);
    }
  }

  async function goBackItem(item: CompanySetupItemStatus) {
    if (!online || busyKey) return;
    setBusyKey(`back-${item.id}`);
    setFeedback(undefined);
    try {
      const res = await pod.companyApi().setupGoBack({ kind: item.kind, itemId: item.itemId });
      setStatus(res.status);
      setFeedback({ text: `Restored ${item.label}.` });
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusyKey(undefined);
    }
  }

  async function answerItemConflict(item: CompanySetupItemStatus, answer: ConflictResolutionAnswer) {
    const res = await pod.companyApi().setupResolveConflict({
      kind: item.kind,
      itemId: item.itemId,
      answers: [answer],
    });
    setStatus(res.status);
    setFeedback({ text: `Saved your choice for ${item.label}.` });
  }

  async function decideApproval(approval: HubApprovalItem, approve: boolean, trustAuthor = false) {
    if (!online || busyKey) return;
    setBusyKey(`apr-${approval.id}`);
    setFeedback(undefined);
    try {
      await pod.companyApi().approvalsDecide({ id: approval.id, approve, trustAuthor });
      setApprovals((cur) => cur.filter((a) => a.id !== approval.id));
      setFeedback({ text: approve ? `Approved ${approval.name}.` : `Declined ${approval.name}.` });
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusyKey(undefined);
    }
  }

  const groupedItems = useMemo(() => {
    const map = new Map<SetupItemKind, CompanySetupItemStatus[]>();
    for (const item of status?.items ?? []) {
      map.set(item.kind, [...(map.get(item.kind) ?? []), item]);
    }
    return [...map.entries()];
  }, [status?.items]);

  const conflictItems = useMemo(
    () => (status?.items ?? []).filter((item) => item.conflicts.length > 0),
    [status?.items],
  );

  const pendingFirstSteps = useMemo(
    () => (status?.firstSteps ?? []).filter((step) => !step.done),
    [status?.firstSteps],
  );

  const visibleNews = useMemo(
    () => (status?.news ?? []).map(parseNewsEntry).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry)),
    [status?.news],
  );

  const companyAvatar = status?.companyIcon?.startsWith("data:image/") ? (
    <Image source={{ uri: status.companyIcon }} style={{ width: 28, height: 28, borderRadius: 8 }} />
  ) : status?.companyIcon ? (
    <View style={{ width: 28, height: 28, borderRadius: 8, backgroundColor: c.panelAlt, borderWidth: 1, borderColor: c.line, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ fontSize: 15, color: c.text }}>{status.companyIcon}</Text>
    </View>
  ) : undefined;

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader
        title={status?.companyName || "Company"}
        subtitle={status?.connected ? roleLabel(status.role) : "Shared apps and setup"}
        leftIcon={companyAvatar}
        right={
          <Button
            size="sm"
            tone="primary"
            label="Check updates"
            loading={syncing}
            disabled={!online || syncing}
            onPress={() => void syncNow()}
          />
        }
      />

      {!online ? (
        <View style={{ paddingHorizontal: 14, paddingTop: 10 }}>
          <OfflineBanner
            computerName={pods.find((saved) => saved.url === connection.url)?.name}
            savedAt={savedAt ? shortClockTime(savedAt) : undefined}
            whatWorks="Showing what was synced last. Checking for updates waits until your computer reconnects, and your saved chats stay readable."
            onRetry={() => {
              setRefreshing(true);
              void pod.refreshHealth().then(() => load()).finally(() => setRefreshing(false));
            }}
            retrying={refreshing}
            showSavedChats
          />
        </View>
      ) : null}

      <ScrollView
        contentContainerStyle={[s.page, { paddingHorizontal: 14, paddingTop: 12, gap: 14 }]}
        refreshControl={
          online ? <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} /> : undefined
        }
      >
        {error ? (
          <Banner
            tone="red"
            title="Couldn't load company setup"
            body={error}
            action={online ? <Button size="sm" label="Try again" onPress={() => void refresh()} /> : undefined}
          />
        ) : null}

        <Feedback {...feedback} />

        {loading && !status ? (
          <View style={[s.row, { justifyContent: "center", paddingVertical: 28 }]}>
            <ActivityIndicator color={c.accent} />
            <Text style={s.muted}>Loading company setup…</Text>
          </View>
        ) : !status ? (
          <EmptyState
            title="No company info saved yet"
            body={online ? "Tap Check updates to load your company setup." : "Connect to your computer once to load your company setup."}
          />
        ) : !status.connected ? (
          <Panel title="Not part of a company yet">
            <Text style={s.body}>
              You can use and build personal apps without joining a company. Join your company on your computer to get shared apps, connections, and updates.
            </Text>
          </Panel>
        ) : (
          <View style={{ gap: 18 }}>
            {/* Compact sync status strip — header already shows company icon, name, role, and the single Check updates button */}
            <Panel style={{ padding: 14, gap: 10 }}>
              {status.reachable === false ? (
                <>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <View style={[s.row, { flex: 1, minWidth: 0 }]}>
                      <StatusDot tone="gold" />
                      <Text style={s.label}>
                        {status.companyName ? `${status.companyName} · ${roleLabel(status.role)}` : roleLabel(status.role)}
                      </Text>
                    </View>
                    <Chip label="Offline" tone="gold" selected />
                  </View>
                  <Text style={s.muted}>
                    {toPlainError(status.error || "503", { isHub: true, lastContactAt: status.lastContactAt ?? status.syncedAt }).message}
                  </Text>
                  <View style={s.actions}>
                    <Button
                      size="sm"
                      tone="primary"
                      label="Try again"
                      loading={refreshing || syncing}
                      disabled={!online || syncing}
                      onPress={() => void refresh()}
                    />
                  </View>
                </>
              ) : (
                <>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <View style={[s.row, { flex: 1, minWidth: 0 }]}>
                      <StatusDot tone="green" />
                      <Text style={s.label}>
                        {status.release !== null
                          ? status.latestRelease !== null && status.latestRelease > status.release
                            ? "A newer company update is ready"
                            : "Up to date"
                          : "Connected"}
                      </Text>
                    </View>
                    {status.syncedAt ? <Text style={s.muted}>Checked {timeAgo(status.syncedAt)}</Text> : null}
                  </View>
                  {releases.length > 0 ? (
                    <View style={s.actions}>
                      <Button size="sm" label="See all updates" onPress={() => setReleasesOpen(true)} />
                    </View>
                  ) : null}
                </>
              )}
            </Panel>

            {/* First steps checklist */}
            {status.firstSteps.length > 0 ? (
              <View style={{ gap: 8 }}>
                <SectionHeader
                  title="First steps"
                  detail={pendingFirstSteps.length ? `${pendingFirstSteps.length} left` : "All done"}
                />
                <View style={[s.panel, { padding: 14, gap: 10 }]}>
                  {status.firstSteps.map((step, idx) => (
                    <View key={step.id} style={[s.spread, idx > 0 ? s.divider : null]}>
                      <View style={[s.row, { flex: 1 }]}>
                        <View
                          style={{
                            width: 20,
                            height: 20,
                            borderRadius: 10,
                            alignItems: "center",
                            justifyContent: "center",
                            borderWidth: step.done ? 0 : 1.5,
                            borderColor: c.gold,
                            backgroundColor: step.done ? c.greenDark : "transparent",
                          }}
                        >
                          {step.done ? <CheckIcon size={12} color={c.green} /> : null}
                        </View>
                        <Text style={[s.body, { flex: 1, textDecorationLine: step.done ? "line-through" : "none", color: step.done ? c.muted : c.text }]}>
                          {step.label}
                        </Text>
                      </View>
                      <Chip label={step.done ? "Done" : "To do"} tone={step.done ? "green" : "gold"} selected />
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {/* Questions (conflicts) on company setup items */}
            {conflictItems.length > 0 ? (
              <View style={{ gap: 8 }}>
                <SectionHeader title="Questions" detail={String(conflictItems.length)} />
                {conflictItems.map((item) => (
                  <QuestionsCard
                    key={item.id}
                    conflicts={item.conflicts}
                    offline={!online || status.reachable === false}
                    onAnswer={(ans) => answerItemConflict(item, ans)}
                  />
                ))}
              </View>
            ) : null}

            {/* Admin approvals waiting */}
            {approvals.length > 0 ? (
              <View style={{ gap: 8 }}>
                <SectionHeader title="Waiting for approval" detail={String(approvals.length)} />
                {approvals.map((item) => {
                  const shots = (item.screenshots ?? []).map((src) => safeImageSrc(src)).filter(Boolean);
                  const conns = item.connections ?? [];
                  return (
                    <View key={item.id} style={[s.panel, { padding: 14, gap: 10 }]}>
                      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <Text style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>{item.name}</Text>
                          <Text style={s.muted}>By {item.authorName} · {formatUpdateDate(item.submittedAt)}</Text>
                        </View>
                        <Chip label={item.release <= 1 ? "New" : "Update"} tone="accent" selected />
                      </View>
                      {item.about ? <Text style={s.body}>{item.about}</Text> : null}
                      {item.words ? <Text style={s.muted}>Author's note: {item.words}</Text> : null}
                      {item.requiresApprovalReason ? (
                        <Text style={[s.muted, { color: c.gold }]}>{item.requiresApprovalReason}</Text>
                      ) : null}
                      {shots.length > 0 ? (
                        <View style={{ gap: 4 }}>
                          <Text style={s.muted}>Picture from the author · sample data</Text>
                          <Image
                            source={{ uri: shots[0]! }}
                            accessibilityLabel={`Picture from the author: ${item.name}`}
                            style={{ width: "100%", height: 190, borderRadius: 10, backgroundColor: c.panelAlt, borderWidth: 1, borderColor: c.line }}
                            resizeMode="cover"
                          />
                        </View>
                      ) : null}
                      <View style={[s.panelClear, { padding: 10, gap: 6 }]}>
                        <Text style={s.muted}>
                          <Text style={{ fontWeight: "700", color: c.text }}>Reads: </Text>
                          {item.reads.length ? renderFactItems(item.reads, c.text, c.muted) : "Does not read company records."}
                        </Text>
                        <Text style={s.muted}>
                          <Text style={{ fontWeight: "700", color: item.writes.length ? c.gold : c.text }}>Changes: </Text>
                          {item.writes.length ? renderFactItems(item.writes, c.text, c.muted) : "Read-only — does not change any data."}
                        </Text>
                        <Text style={s.muted}>
                          <Text style={{ fontWeight: "700", color: c.text }}>Connects to: </Text>
                          {conns.length
                            ? conns.map((conn) => `${conn.name}${conn.inCompanySetup === false ? " (New tool)" : ""}`).join(", ")
                            : "Uses existing company tools."}
                        </Text>
                        <Text style={s.muted}>
                          <Text style={{ fontWeight: "700", color: c.text }}>What is new: </Text>
                          {item.changes.length ? item.changes.join("; ") : (item.words || "First release of this app.")}
                        </Text>
                      </View>
                      <View style={s.actions}>
                        <Button
                          size="sm"
                          tone="primary"
                          label="Approve & make live"
                          loading={busyKey === `apr-${item.id}`}
                          disabled={!online || status.reachable === false || Boolean(busyKey)}
                          onPress={() => void decideApproval(item, true)}
                        />
                        <Button
                          size="sm"
                          label="Approve & trust"
                          disabled={!online || status.reachable === false || Boolean(busyKey)}
                          onPress={() => void decideApproval(item, true, true)}
                        />
                        <Button
                          size="sm"
                          tone="danger"
                          label="Decline"
                          disabled={!online || status.reachable === false || Boolean(busyKey)}
                          onPress={() => void decideApproval(item, false)}
                        />
                      </View>
                    </View>
                  );
                })}
              </View>
            ) : null}

            {/* What's new — dates and names, never "Update 2" */}
            {visibleNews.length > 0 ? (
              <View style={{ gap: 8 }}>
                <SectionHeader title="What's new" />
                <View style={[s.panel, { padding: 14, gap: 10 }]}>
                  {visibleNews.map((entry, idx) => (
                    <View key={`${entry.sourceName}-${entry.at}-${idx}`} style={[{ gap: 3 }, idx > 0 ? s.divider : null]}>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: 6 }}>
                        <Text style={[s.label, { flexShrink: 1, minWidth: 0 }]}>{entry.sourceName}</Text>
                        <Text style={[s.muted, { flexShrink: 0, fontSize: 12 }]}>{formatUpdateDate(entry.at)}</Text>
                      </View>
                      <Text style={s.body}>{entry.body}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {/* What you have from the company */}
            <View style={{ gap: 12 }}>
              <SectionHeader
                title={status.companyName ? `What you have from ${status.companyName}` : "What you have from the company"}
                detail={String(status.items.length)}
              />
              {groupedItems.length === 0 ? (
                <EmptyState title="Nothing from the company yet" body="Shared apps, connections, and skills will appear here." />
              ) : (
                groupedItems.map(([kind, items]) => (
                  <View key={kind} style={[s.panel, { padding: 14, gap: 10 }]}>
                    <Text style={[s.label, { fontSize: 15 }]}>{KIND_LABELS[kind] ?? kind}</Text>
                    {items.map((item, idx) => {
                      const chip = item.state !== "on" ? itemStateChip(item.state) : undefined;
                      const showGoBack = canItemGoBack(item);
                      return (
                        <View key={item.id} style={[s.spread, idx > 0 ? s.divider : null]}>
                          <View style={{ flex: 1, gap: 4, minWidth: 0 }}>
                            <Text style={s.body} numberOfLines={2}>{item.label}</Text>
                            {(chip || item.must) ? (
                              <View style={s.actions}>
                                {chip ? <Chip label={chip.label} tone={chip.tone} selected /> : null}
                                {item.must ? <Chip label="Required" /> : null}
                              </View>
                            ) : null}
                          </View>
                          {showGoBack ? (
                            <Button
                              size="sm"
                              label="Go back"
                              loading={busyKey === `back-${item.id}`}
                              disabled={!online || status.reachable === false || Boolean(busyKey)}
                              onPress={() => void goBackItem(item)}
                              style={{ flexShrink: 0 }}
                            />
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ))
              )}
            </View>
          </View>
        )}
      </ScrollView>

      {/* Agreement sheet when a company update adds a local command */}
      <ModalSheet
        visible={Boolean(pendingAgreement && pendingAgreement.length > 0)}
        onClose={() => setPendingAgreement(undefined)}
        title="Allow programs on your computer?"
        footer={
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button label="Not now" onPress={() => setPendingAgreement(undefined)} />
            <Button
              tone="primary"
              label="Allow and update"
              loading={syncing}
              disabled={!online}
              onPress={() => void syncNow(pendingAgreement ?? [])}
            />
          </View>
        }
      >
        <Text style={s.body}>
          This company update wants to run the following command{pendingAgreement?.length === 1 ? "" : "s"} on your computer:
        </Text>
        {(pendingAgreement ?? []).map((cmd) => (
          <View key={cmd} style={[s.panelClear, { padding: 10 }]}>
            <Text style={s.mono}>{cmd}</Text>
          </View>
        ))}
      </ModalSheet>

      {/* Update history sheet */}
      <ModalSheet visible={releasesOpen} onClose={() => setReleasesOpen(false)} title="Company updates">
        {releases.length === 0 ? (
          <Text style={s.muted}>No updates recorded yet.</Text>
        ) : (
          <View style={{ gap: 10 }}>
            {releases.map((rel) => (
              <View key={rel.number} style={[s.panelClear, { padding: 12, gap: 4 }]}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: 6 }}>
                  <Text style={s.label}>{rel.author || "Company setup"}</Text>
                  <Text style={[s.muted, { fontSize: 12 }]}>{formatUpdateDate(rel.at)}</Text>
                </View>
                <Text style={s.body}>{rel.words || "Company update"}</Text>
                <Text style={s.muted}>{rel.itemCount} {rel.itemCount === 1 ? "item" : "items"}</Text>
              </View>
            ))}
          </View>
        )}
      </ModalSheet>
    </SafeAreaView>
  );
}
