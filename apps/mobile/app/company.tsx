import { useCallback, useEffect, useMemo, useState } from "react";
import { Image, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import {
  safeImageSrc,
  toPlainError,
  type CompanySetupItemStatus, type CompanySetupStatus, type ConflictResolutionAnswer, type HubApprovalItem, type SetupItemKind,
} from "@helm/protocol";
import { QuestionsCard } from "../src/components/apps/NewsAndConflicts";
import { loadCompanyStatusCache, saveCompanyStatusCache } from "../src/components/apps/offline-cache";
import { formatUpdateDate, isRealUpdateWords, shortClockTime, timeAgo } from "../src/components/apps/types";
import {
  Button, DelayedSpinner, EmptyState, ErrorLine, Icon, Row, ScreenHeader, Section, Sheet, StatusDot, Text,
} from "../src/components/kit";
import { OfflineStrip } from "../src/components/TaskPrimitives";
import { purgeCompanyDataOnPhone, useHelm } from "../src/lib/helm";
import { layout, radius, space, useThemeColors } from "../src/lib/theme";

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

function itemStateLabel(state: CompanySetupItemStatus["state"]): string | undefined {
  switch (state) {
    case "on": return undefined;
    case "removed_here": return "Removed here";
    case "removed_upstream": return "Removed by company";
    case "conflict": return "Needs choice";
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

function cleanUpdateWords(raw: string): string {
  return raw
    .replace(/\bEverything is up to date[.!]?\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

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
    return { sourceName: match[1]!.trim(), body, at: entry.at };
  }
  const body = cleanUpdateWords(raw);
  if (!isRealUpdateWords(body)) return undefined;
  return { sourceName: "Company setup", body, at: entry.at };
}

function splitTechnicalSuffix(line: string): { plain: string; tech?: string } {
  const m = /^(.*?)\s+\(([a-z0-9_.-]+\.[a-z0-9_.-]+)\)\s*$/i.exec(line.trim());
  if (!m) return { plain: line };
  return { plain: m[1]!, tech: m[2]! };
}

function renderFactItems(items: string[]) {
  return items.map((line, i) => {
    const { plain, tech } = splitTechnicalSuffix(line);
    return (
      <Text key={`${line}-${i}`} variant="meta">
        {i > 0 ? ", " : ""}
        {plain}
        {tech ? <Text variant="caption" tone="subtle"> ({tech})</Text> : null}
      </Text>
    );
  });
}

function canItemGoBack(item: CompanySetupItemStatus): boolean {
  if (typeof item.canGoBack === "boolean") return item.canGoBack;
  return item.state === "removed_here" || item.state === "conflict";
}

export default function CompanySettingsScreen() {
  const router = useRouter();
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
  const [error, setError] = useState<unknown>();
  const [actionError, setActionError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [pendingAgreement, setPendingAgreement] = useState<string[]>();
  const [releasesOpen, setReleasesOpen] = useState(false);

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
      setError(cause);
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
    setActionError(undefined);
    setNotice(undefined);
    try {
      const res = await pod.companyApi().setupSync({ agreed });
      setStatus(res.status);
      setPendingAgreement(undefined);
      if (res.needsAgreement && res.needsAgreement.length > 0) {
        setPendingAgreement(res.needsAgreement);
      } else if (res.conflictCount > 0) {
        setNotice(`Updated. ${res.conflictCount} question${res.conflictCount === 1 ? "" : "s"} waiting for your choice.`);
      } else if (res.updatedCount > 0) {
        setNotice(`Updated ${res.updatedCount} item${res.updatedCount === 1 ? "" : "s"} from your company.`);
      } else {
        setNotice("Everything is up to date.");
      }
    } catch (cause) {
      setActionError(cause);
    } finally {
      setSyncing(false);
    }
  }

  async function goBackItem(item: CompanySetupItemStatus) {
    if (!online || busyKey) return;
    setBusyKey(`back-${item.id}`);
    setActionError(undefined);
    setNotice(undefined);
    try {
      const res = await pod.companyApi().setupGoBack({ kind: item.kind, itemId: item.itemId });
      setStatus(res.status);
      setNotice(`Restored ${item.label}.`);
    } catch (cause) {
      setActionError(cause);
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
    setNotice(`Saved your choice for ${item.label}.`);
  }

  async function decideApproval(approval: HubApprovalItem, approve: boolean, trustAuthor = false) {
    if (!online || busyKey) return;
    setBusyKey(`apr-${approval.id}`);
    setActionError(undefined);
    setNotice(undefined);
    try {
      await pod.companyApi().approvalsDecide({ id: approval.id, approve, trustAuthor });
      setApprovals((cur) => cur.filter((a) => a.id !== approval.id));
      setNotice(approve ? `Approved ${approval.name}.` : `Declined ${approval.name}.`);
    } catch (cause) {
      setActionError(cause);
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
    <Image source={{ uri: status.companyIcon }} style={styles.avatarImg} />
  ) : status?.companyIcon ? (
    <View style={[styles.avatarGlyph, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
      <Text variant="meta">{status.companyIcon}</Text>
    </View>
  ) : undefined;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right"]}>
      <ScreenHeader
        back
        title={status?.companyName || "Company"}
        subtitle={status?.connected ? roleLabel(status.role) : undefined}
        left={companyAvatar}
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

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          online ? <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.subtle} colors={[c.accent]} /> : undefined
        }
      >
        <View style={styles.inner}>
          {!online ? (
            <OfflineStrip
              computerName={pods.find((saved) => saved.url === connection.url)?.name}
              whatWorks={
                savedAt
                  ? `Showing what was synced at ${shortClockTime(savedAt)}. Checking for updates waits until your computer reconnects.`
                  : "Checking for updates waits until your computer reconnects. Saved chats stay readable."
              }
              onRetry={() => {
                setRefreshing(true);
                void pod.refreshHealth().then(() => load()).finally(() => setRefreshing(false));
              }}
              retrying={refreshing}
              onSavedChats={() => router.push("/chat")}
            />
          ) : null}

          {error ? (
            <View style={styles.gutterPad}>
              <ErrorLine error={error} isHub onRetry={online ? () => void refresh() : undefined} />
            </View>
          ) : null}
          {actionError ? (
            <View style={styles.gutterPad}>
              <ErrorLine error={actionError} isHub onDismiss={() => setActionError(undefined)} />
            </View>
          ) : null}
          {notice ? (
            <View style={styles.gutterPad}>
              <Text variant="meta" tone="ok">{notice}</Text>
            </View>
          ) : null}

          {loading && !status ? (
            <DelayedSpinner label="Loading company setup…" />
          ) : !status ? (
            <EmptyState
              icon="company"
              title="No company info saved yet"
              body={online ? "Tap Check updates to load your company setup." : "Connect to your computer once to load your company setup."}
            />
          ) : !status.connected ? (
            <EmptyState
              icon="company"
              title="Not part of a company yet"
              body="You can use and build personal apps without joining a company. Join on your computer to get shared apps, tools, and updates."
            />
          ) : (
            <View style={styles.sections}>
              {/* Sync status row */}
              {status.reachable === false ? (
                <View style={[styles.warnBox, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
                  <View style={styles.statusHead}>
                    <StatusDot tone="warn" size={7} />
                    <Text variant="meta" weight="medium" tone="warn" style={styles.flex1}>
                      {status.companyName ? `${status.companyName} · ${roleLabel(status.role)}` : roleLabel(status.role)} · Offline
                    </Text>
                  </View>
                  <Text variant="meta" tone="muted">
                    {toPlainError(status.error || "503", { isHub: true, lastContactAt: status.lastContactAt ?? status.syncedAt }).message}
                  </Text>
                  <View style={styles.rowActions}>
                    <Button
                      size="sm"
                      tone="primary"
                      label="Try again"
                      loading={refreshing || syncing}
                      disabled={!online || syncing}
                      onPress={() => void refresh()}
                    />
                  </View>
                </View>
              ) : (
                <Row
                  title={
                    status.release !== null
                      ? status.latestRelease !== null && status.latestRelease > status.release
                        ? "A newer company update is ready"
                        : "Up to date"
                      : "Connected"
                  }
                  subtitle={status.syncedAt ? `Checked ${timeAgo(status.syncedAt)}` : undefined}
                  leading={<StatusDot tone="ok" size={8} />}
                  trailing={
                    releases.length > 0 ? (
                      <Button size="sm" tone="ghost" label="See all updates" onPress={() => setReleasesOpen(true)} />
                    ) : undefined
                  }
                />
              )}

              {/* First steps */}
              {status.firstSteps.length > 0 ? (
                <Section
                  title="First steps"
                  detail={pendingFirstSteps.length ? `${pendingFirstSteps.length} left` : "All done"}
                >
                  {status.firstSteps.map((step) => (
                    <Row
                      key={step.id}
                      title={step.label}
                      value={step.done ? "Done" : "To do"}
                      leading={
                        step.done ? (
                          <Icon name="check-circle" size={18} color={c.ok} />
                        ) : (
                          <StatusDot tone="warn" size={9} />
                        )
                      }
                      style={step.done ? styles.dimRow : undefined}
                    />
                  ))}
                </Section>
              ) : null}

              {/* Conflicts */}
              {conflictItems.length > 0 ? (
                <Section title="Questions" detail={String(conflictItems.length)}>
                  <View style={styles.gutterPad}>
                    {conflictItems.map((item) => (
                      <QuestionsCard
                        key={item.id}
                        conflicts={item.conflicts}
                        offline={!online || status.reachable === false}
                        onAnswer={(ans) => answerItemConflict(item, ans)}
                      />
                    ))}
                  </View>
                </Section>
              ) : null}

              {/* Admin approvals */}
              {approvals.length > 0 ? (
                <Section title="Waiting for approval" detail={String(approvals.length)}>
                  {approvals.map((item) => {
                    const shots = (item.screenshots ?? []).map((src) => safeImageSrc(src)).filter(Boolean);
                    const conns = item.connections ?? [];
                    return (
                      <View key={item.id} style={[styles.approvalBox, { backgroundColor: c.surface, borderRadius: radius.md }]}>
                        <View style={styles.approvalHead}>
                          <View style={styles.flex1}>
                            <Text variant="row" weight="semibold">{item.name}</Text>
                            <Text variant="caption" tone="muted">
                              By {item.authorName} · {formatUpdateDate(item.submittedAt)} · {item.release <= 1 ? "New" : "Update"}
                            </Text>
                          </View>
                        </View>
                        {item.about ? <Text variant="body">{item.about}</Text> : null}
                        {item.words ? <Text variant="meta" tone="muted">Author&apos;s note: {item.words}</Text> : null}
                        {item.requiresApprovalReason ? (
                          <Text variant="meta" tone="warn">{item.requiresApprovalReason}</Text>
                        ) : null}
                        {shots.length > 0 ? (
                          <View style={styles.shotWrap}>
                            <Text variant="caption" tone="subtle">Picture from the author · sample data</Text>
                            <Image
                              source={{ uri: shots[0]! }}
                              accessibilityLabel={`Picture from the author: ${item.name}`}
                              style={[styles.shotImg, { backgroundColor: c.canvas, borderRadius: radius.sm }]}
                              resizeMode="cover"
                            />
                          </View>
                        ) : null}
                        <View style={[styles.factsBlock, { borderTopColor: c.line }]}>
                          <Text variant="meta" tone="muted">
                            <Text variant="meta" weight="medium">Reads: </Text>
                            {item.reads.length ? renderFactItems(item.reads) : "Does not read company records."}
                          </Text>
                          <Text variant="meta" tone="muted">
                            <Text variant="meta" weight="medium" tone={item.writes.length ? "warn" : "default"}>Changes: </Text>
                            {item.writes.length ? renderFactItems(item.writes) : "Read-only — does not change any data."}
                          </Text>
                          <Text variant="meta" tone="muted">
                            <Text variant="meta" weight="medium">Connects to: </Text>
                            {conns.length
                              ? conns.map((conn) => `${conn.name}${conn.inCompanySetup === false ? " (New tool)" : ""}`).join(", ")
                              : "Uses existing company tools."}
                          </Text>
                          <Text variant="meta" tone="muted">
                            <Text variant="meta" weight="medium">What is new: </Text>
                            {item.changes.length ? item.changes.join("; ") : (item.words || "First release of this app.")}
                          </Text>
                        </View>
                        <View style={styles.rowActions}>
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
                            tone="secondary"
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
                </Section>
              ) : null}

              {/* What's new */}
              {visibleNews.length > 0 ? (
                <Section title="What's new">
                  {visibleNews.map((entry, idx) => (
                    <Row
                      key={`${entry.sourceName}-${entry.at}-${idx}`}
                      title={entry.sourceName}
                      meta={formatUpdateDate(entry.at)}
                      subtitle={entry.body}
                      subtitleLines={3}
                    />
                  ))}
                </Section>
              ) : null}

              {/* What you have from the company */}
              <Section
                title={status.companyName ? `What you have from ${status.companyName}` : "What you have from the company"}
                detail={String(status.items.length)}
              >
                {groupedItems.length === 0 ? (
                  <EmptyState title="Nothing from the company yet" body="Shared apps, connections, and skills appear here." />
                ) : (
                  groupedItems.map(([kind, items]) => (
                    <View key={kind} style={styles.kindGroup}>
                      <View style={styles.gutterPad}>
                        <Text variant="caption" weight="medium" tone="subtle">
                          {KIND_LABELS[kind] ?? kind}
                        </Text>
                      </View>
                      {items.map((item) => {
                        const stateText = itemStateLabel(item.state);
                        const sub = [stateText, item.must ? "Required" : undefined].filter(Boolean).join(" · ");
                        const showGoBack = canItemGoBack(item);
                        return (
                          <Row
                            key={item.id}
                            title={item.label}
                            subtitle={sub || undefined}
                            trailing={
                              showGoBack ? (
                                <Button
                                  size="sm"
                                  tone="secondary"
                                  label="Go back"
                                  loading={busyKey === `back-${item.id}`}
                                  disabled={!online || status.reachable === false || Boolean(busyKey)}
                                  onPress={() => void goBackItem(item)}
                                />
                              ) : undefined
                            }
                          />
                        );
                      })}
                    </View>
                  ))
                )}
              </Section>
            </View>
          )}
        </View>
      </ScrollView>

      {/* Agreement sheet */}
      <Sheet
        open={Boolean(pendingAgreement && pendingAgreement.length > 0)}
        onClose={() => setPendingAgreement(undefined)}
        title="Allow programs on your computer?"
        footer={
          <View style={styles.footerRow}>
            <Button label="Not now" tone="ghost" onPress={() => setPendingAgreement(undefined)} />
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
        <Text variant="body">
          This company update wants to run the following command{pendingAgreement?.length === 1 ? "" : "s"} on your computer:
        </Text>
        {(pendingAgreement ?? []).map((cmd) => (
          <View key={cmd} style={[styles.codeBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
            <Text variant="caption" mono>{cmd}</Text>
          </View>
        ))}
      </Sheet>

      {/* Update history sheet */}
      <Sheet open={releasesOpen} onClose={() => setReleasesOpen(false)} title="Company updates" scrollable>
        {releases.length === 0 ? (
          <Text variant="meta" tone="muted">No updates recorded yet.</Text>
        ) : (
          <View>
            {releases.map((rel) => (
              <Row
                key={rel.number}
                inset={false}
                title={rel.author || "Company setup"}
                meta={formatUpdateDate(rel.at)}
                subtitle={`${rel.words || "Company update"} · ${rel.itemCount} ${rel.itemCount === 1 ? "item" : "items"}`}
                subtitleLines={3}
              />
            ))}
          </View>
        )}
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
  sections: {
    gap: space.lg,
  },
  kindGroup: {
    paddingTop: space.xs,
    gap: space.xxs,
  },
  avatarImg: {
    width: 26,
    height: 26,
    borderRadius: 8,
  },
  avatarGlyph: {
    width: 26,
    height: 26,
    alignItems: "center",
    justifyContent: "center",
  },
  warnBox: {
    marginHorizontal: space.gutter,
    padding: space.md,
    gap: space.xs,
  },
  statusHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  dimRow: {
    opacity: 0.6,
  },
  approvalBox: {
    marginHorizontal: space.gutter,
    marginBottom: space.sm,
    padding: space.gutter,
    gap: space.sm,
  },
  approvalHead: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm,
  },
  shotWrap: {
    gap: space.xxs,
  },
  shotImg: {
    width: "100%",
    height: 190,
  },
  factsBlock: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.sm,
    gap: space.xs,
  },
  rowActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
    paddingTop: space.xxs,
  },
  codeBox: {
    padding: 10,
  },
  footerRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
  },
});
