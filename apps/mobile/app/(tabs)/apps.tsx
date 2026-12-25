import { useCallback, useEffect, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { useFocusEffect, useRouter, type Href } from "expo-router";
import type { AutomationSummary, AutomationTrigger, PodTabsSnapshot, StudioAppSummary, WebApp } from "@helm/protocol";
import {
  Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, Screen, SegmentedControl, StatusDot, useUi, type Tone,
} from "../../src/components/ui";
import { SitesAndTabs, openOnPhone } from "../../src/components/sites-tabs";
import { errorText, useHelm, usePolled } from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";

type Tab = "studio" | "automations" | "sites";
type KindFilter = "all" | "ui" | "headless";

const TABS = [
  { value: "studio", label: "Studio" }, { value: "automations", label: "Automations" }, { value: "sites", label: "Sites & Tabs" },
] as const;
const KIND_FILTERS: { value: KindFilter; label: string }[] = [
  { value: "all", label: "All" }, { value: "ui", label: "UI Apps" }, { value: "headless", label: "Headless" },
];

function timeAgo(iso?: string | null) {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return iso;
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

function triggerLabel(trigger: AutomationTrigger) {
  if (trigger.kind === "cron") return `cron ${trigger.expression}`;
  if (trigger.kind === "webhook") return `webhook ${trigger.topicPattern}`;
  return "manual";
}

function runTone(status?: string | null): Tone {
  if (!status) return "neutral";
  if (status === "ok") return "green";
  if (status === "budget_exceeded") return "gold";
  if (status === "cancelled") return "neutral";
  return "red";
}

export default function AppsScreen() {
  const router = useRouter();
  const s = useUi();
  const c = useThemeColors();
  const { connection, pod } = useHelm();
  const online = connection.state === "online";
  const [tab, setTab] = useState<Tab>("studio");
  const [kind, setKind] = useState<KindFilter>("all");
  const [apps, setApps] = useState<StudioAppSummary[]>();
  const [automations, setAutomations] = useState<AutomationSummary[]>();
  const [meshTabs, setMeshTabs] = useState<{ selfPodId: string; pods: PodTabsSnapshot[] }>();
  const [webApps, setWebApps] = useState<WebApp[]>();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();

  usePolled(() => [...(apps ?? []).map((app) => app.updatedAt), ...(automations ?? []).map((item) => item.lastRunAt)].map(timeAgo).join());

  const load = useCallback(async (which: Tab) => {
    if (pod.getSnapshot().state !== "online") return;
    try {
      if (which === "studio") setApps((await pod.callSystem("studio.list", {})).items);
      else if (which === "automations") setAutomations((await pod.callSystem("automations.list", {})).items);
      else {
        // includeSelf: the connected pod is one of the owner's machines too, so its tabs belong in the list.
        const [tabs, sites] = await Promise.allSettled([
          pod.callSystem("browser.mesh_tabs.list", { includeSelf: true }),
          pod.callSystem("browser.apps.list", {}),
        ]);
        if (tabs.status === "fulfilled") setMeshTabs(tabs.value);
        if (sites.status === "fulfilled") setWebApps(sites.value.apps);
        // Show whichever half loaded; an older pod may not serve one of the two methods yet.
        if (tabs.status === "rejected" && sites.status === "rejected") throw tabs.reason;
        if (tabs.status === "rejected") setMeshTabs({ selfPodId: "", pods: [] });
        if (sites.status === "rejected") setWebApps([]);
        const failed = tabs.status === "rejected" ? tabs.reason : sites.status === "rejected" ? sites.reason : undefined;
        setError(failed ? errorText(failed) : undefined);
        return;
      }
      setError(undefined);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [pod]);

  useEffect(() => {
    setApps(undefined);
    setAutomations(undefined);
    setMeshTabs(undefined);
    setWebApps(undefined);
  }, [connection.revision]);

  // Reloads on focus, tab switch, reconnect and pod change.
  useFocusEffect(useCallback(() => { if (online) void load(tab); }, [connection.revision, load, online, tab]));

  async function refresh() {
    setRefreshing(true);
    try { await load(tab); } finally { setRefreshing(false); }
  }

  async function toggle(item: AutomationSummary, enabled: boolean) {
    const id = item.manifest.id;
    setBusy(`toggle-${id}`);
    setAutomations((items) => items?.map((entry) => entry.manifest.id === id ? { ...entry, manifest: { ...entry.manifest, enabled } } : entry));
    try {
      const { manifest } = await pod.callSystem("automations.toggle", { id, enabled });
      setAutomations((items) => items?.map((entry) => entry.manifest.id === id ? { ...entry, manifest } : entry));
    } catch (cause) {
      setAutomations((items) => items?.map((entry) => entry.manifest.id === id ? item : entry));
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function run(item: AutomationSummary) {
    const id = item.manifest.id;
    setBusy(`run-${id}`);
    setFeedback(undefined);
    try {
      const { run: record } = await pod.callSystem("automations.run", { id });
      setFeedback({
        text: `${item.manifest.name}: ${record.status} in ${(record.durationMs / 1000).toFixed(1)}s${record.error ? ` — ${record.error}` : ""}`,
        error: record.status !== "ok",
      });
      setAutomations((items) => items?.map((entry) => entry.manifest.id === id
        ? { ...entry, lastRunAt: record.finishedAt, lastRunStatus: record.status } : entry));
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  function openUrl(url: string) {
    setFeedback(undefined);
    openOnPhone(url).catch((cause: unknown) => setFeedback({ text: errorText(cause), error: true }));
  }

  const visible = (automations ?? []).filter((item) => kind === "all" || item.manifest.kind === kind);

  return (
    <Screen
      title="Apps" subtitle="Studio Apps, Automations, Sites & open tabs"
      refreshing={refreshing} onRefresh={connection.url ? () => void refresh() : undefined}
    >
      {!connection.url ? <ConnectPodCard /> : (
        <>
          <SegmentedControl options={TABS} value={tab} onChange={setTab} />
          {!online ? <Banner tone="gold" title="Pod offline" body="Apps and automations load when your pod reconnects." /> : null}
          {error ? <Banner tone="red" title="Couldn't load" body={error} action={<View style={s.actions}><Button size="sm" label="Retry" onPress={() => void refresh()} /></View>} /> : null}
          <Feedback {...feedback} />

          {tab === "sites" ? (
            meshTabs === undefined && webApps === undefined && !online ? null : (
              <SitesAndTabs selfPodId={meshTabs?.selfPodId} pods={meshTabs?.pods} apps={webApps} onOpen={openUrl} />
            )
          ) : tab === "studio" ? (
            apps === undefined ? (online && !error ? <Text style={s.muted}>Loading Studio Apps…</Text> : null)
              : apps.length === 0 ? (
                <EmptyState icon="▦" title="No Studio Apps yet" body="Build an App in Helm Desktop's Studio and publish it to run it live here." />
              ) : (
                <View style={{ gap: 10 }}>
                  {apps.map((app) => (
                    <Pressable key={app.id} accessibilityRole="button" accessibilityLabel={app.name}
                      onPress={() => router.push(`/studio/${app.id}` as Href)}>
                      {({ pressed }) => (
                        <View style={[s.panel, { gap: 8, padding: 14, backgroundColor: pressed ? c.panelAlt : c.panel }]}>
                          <View style={s.spread}>
                            <Text numberOfLines={1} style={{ color: c.text, fontSize: 16, fontWeight: "800", flex: 1 }}>{app.name}</Text>
                            <Text style={{ color: c.muted, fontSize: 20 }}>›</Text>
                          </View>
                          {app.description ? <Text numberOfLines={2} style={s.muted}>{app.description}</Text> : null}
                          <View style={s.actions}>
                            {app.publishedRevision !== null
                              ? <Chip label={`Published v${app.publishedRevision}`} tone="green" selected />
                              : <Chip label="Draft only" tone="gold" selected />}
                            {app.hasUnpublishedChanges && app.publishedRevision !== null ? <Chip label="Unpublished changes" tone="violet" selected /> : null}
                            <Text style={s.muted}>Updated {timeAgo(app.updatedAt)}</Text>
                          </View>
                        </View>
                      )}
                    </Pressable>
                  ))}
                </View>
              )
          ) : (
            <>
              <View style={s.actions}>
                {KIND_FILTERS.map((filter) => (
                  <Chip key={filter.value} label={filter.label} selected={kind === filter.value} onPress={() => setKind(filter.value)} />
                ))}
              </View>
              {automations === undefined ? (online && !error ? <Text style={s.muted}>Loading automations…</Text> : null)
                : visible.length === 0 ? (
                  <EmptyState icon="⚙" title={automations.length ? "Nothing matches this filter" : "No automations yet"}
                    body="Automations are small programs that call your MCP tools on a schedule, webhook or tap. Author them from Helm Desktop." />
                ) : (
                  <View style={{ gap: 10 }}>
                    {visible.map((item) => {
                      const { manifest } = item;
                      return (
                        <Pressable key={manifest.id} accessibilityRole="button" accessibilityLabel={manifest.name}
                          onPress={() => router.push(`/automation/${manifest.id}` as Href)}>
                          {({ pressed }) => (
                            <View style={[s.panel, { gap: 8, padding: 14, backgroundColor: pressed ? c.panelAlt : c.panel }]}>
                              <View style={s.spread}>
                                <View style={{ flex: 1, gap: 2 }}>
                                  <Text numberOfLines={1} style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>{manifest.name}</Text>
                                  {manifest.description ? <Text numberOfLines={2} style={s.muted}>{manifest.description}</Text> : null}
                                </View>
                                <Switch
                                  accessibilityLabel={`${manifest.name} enabled`} value={manifest.enabled}
                                  disabled={busy === `toggle-${manifest.id}` || !online}
                                  onValueChange={(enabled) => void toggle(item, enabled)}
                                  thumbColor={manifest.enabled ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }}
                                />
                              </View>
                              <View style={s.actions}>
                                <Chip label={manifest.kind === "ui" ? "UI App" : "Headless"} tone={manifest.kind === "ui" ? "violet" : "accent"} selected />
                                <Chip label={manifest.scope} />
                                {manifest.triggers.map((trigger, index) => <Chip key={index} label={triggerLabel(trigger)} />)}
                              </View>
                              <View style={s.spread}>
                                <View style={[s.row, { flexShrink: 1 }]}>
                                  <StatusDot tone={runTone(item.lastRunStatus)} />
                                  <Text style={s.muted} numberOfLines={1}>
                                    {item.lastRunStatus ? `${item.lastRunStatus} · ${timeAgo(item.lastRunAt)}` : "Never run"}
                                    {item.recentErrorCount ? ` · ${item.recentErrorCount} recent error${item.recentErrorCount === 1 ? "" : "s"}` : ""}
                                  </Text>
                                </View>
                                <Button size="sm" label="Run now" tone="primary" disabled={!online || Boolean(busy)}
                                  loading={busy === `run-${manifest.id}`} onPress={() => void run(item)} />
                              </View>
                            </View>
                          )}
                        </Pressable>
                      );
                    })}
                  </View>
                )}
            </>
          )}
        </>
      )}
    </Screen>
  );
}
