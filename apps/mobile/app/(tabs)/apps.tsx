import { useCallback, useEffect, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { useFocusEffect, useRouter, type Href } from "expo-router";
import { isTerminalRunStatus, NOBODY, type AutomationSummary, type StudioAppSummary, type TriggerView, type WebApp } from "@helm/protocol";
import {
  Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, Screen, SectionHeader, SegmentedControl, StatusDot, useUi, type Tone,
} from "../../src/components/ui";
import { SitesList, openOnPhone } from "../../src/components/sites-list";
import { errorText, useHelm, usePodNames, usePolled } from "../../src/lib/helm";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { useThemeColors } from "../../src/lib/theme";

type Tab = "studio" | "automations" | "schedules" | "sites";
type KindFilter = "all" | "ui" | "headless";

const TABS = [
  { value: "studio", label: "Studio" },
  { value: "automations", label: "Automations" },
  { value: "schedules", label: "Schedules" },
  { value: "sites", label: "Sites" },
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

function formatNextTime(iso?: string, timeZone?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const make = (tz?: string) => new Intl.DateTimeFormat("en-GB", {
    weekday: "short", day: "numeric", month: "long", hour: "numeric", minute: "2-digit", hourCycle: "h23",
    ...(tz ? { timeZone: tz } : {}),
  });
  let parts: Intl.DateTimeFormatPart[];
  try { parts = make(timeZone).formatToParts(date); } catch { parts = make().formatToParts(date); }
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}, ${Number(get("hour"))}:${get("minute").padStart(2, "0")}`;
}

function isPastSchedule(item: TriggerView): boolean {
  if (item.when.kind !== "once" || item.next) return false;
  const at = Date.parse(item.when.at);
  return !item.enabled || (Number.isFinite(at) && at <= Date.now());
}

function scheduleLastSummary(item: TriggerView): { label: string; tone: Tone; detail?: string } | undefined {
  const run = item.lastRun;
  if (!run) return undefined;
  if (!isTerminalRunStatus(run.status) && run.podId === NOBODY) {
    return item.waits ? undefined : { label: "Waits for a computer that can do this", tone: "gold" };
  }
  switch (run.status) {
    case "completed": return { label: `Done · ${timeAgo(run.finishedAt ?? run.startedAt)}`, tone: "green" };
    case "failed": return { label: "Failed", tone: "red", detail: run.error?.trim() };
    case "skipped": {
      const err = run.error?.trim();
      if (err) return /^missed\b/i.test(err) ? { label: err, tone: "gold" } : { label: "Missed", tone: "gold", detail: err };
      const summary = run.summary?.trim();
      return { label: "Called off", tone: "neutral", detail: summary && summary.toLowerCase() !== "called off" ? summary : undefined };
    }
    case "cancelled": return { label: "Stopped", tone: "neutral" };
    case "running": return { label: "Running", tone: "accent" };
    case "waiting_input": return { label: "Needs input", tone: "gold" };
    case "queued": return { label: "Queued", tone: "neutral" };
  }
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
  const { connection, pod, pods, refresh: streamRefresh } = useHelm("trigger");
  const podNamesById = usePodNames();
  const online = connection.state === "online";
  const [tab, setTab] = useState<Tab>("studio");
  const [kind, setKind] = useState<KindFilter>("all");
  const [apps, setApps] = useState<StudioAppSummary[]>();
  const [automations, setAutomations] = useState<AutomationSummary[]>();
  const [schedules, setSchedules] = useState<TriggerView[]>();
  const [webApps, setWebApps] = useState<WebApp[]>();
  const [refreshing, setRefreshing] = useState(false);
  const [showPast, setShowPast] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();

  usePolled(() => [...(apps ?? []).map((app) => app.updatedAt), ...(automations ?? []).map((item) => item.lastRunAt)].map(timeAgo).join());

  const load = useCallback(async (which: Tab) => {
    if (pod.getSnapshot().state !== "online") return;
    try {
      if (which === "studio") setApps((await pod.callSystem("studio.list", {})).items);
      else if (which === "automations") setAutomations((await pod.callSystem("automations.list", {})).items);
      else if (which === "schedules") setSchedules((await pod.callSystem("triggers.list", {})).items);
      else setWebApps((await pod.callSystem("browser.apps.list", {})).apps);
      setError(undefined);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [pod]);

  useEffect(() => {
    setApps(undefined);
    setAutomations(undefined);
    setSchedules(undefined);
    setWebApps(undefined);
  }, [connection.revision]);

  // Reloads on focus, tab switch, reconnect, trigger events and pod change.
  useFocusEffect(useCallback(() => { if (online) void load(tab); }, [connection.revision, load, online, streamRefresh, tab]));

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

  async function toggleSchedule(item: TriggerView, enabled: boolean) {
    setBusy(`sched-toggle-${item.id}`);
    setSchedules((list) => list?.map((entry) => entry.id === item.id ? { ...entry, enabled } : entry));
    try {
      const { item: saved } = await pod.callSystem("triggers.save", { id: item.id, enabled });
      setSchedules((list) => list?.map((entry) => entry.id === saved.id ? saved : entry));
    } catch (cause) {
      setSchedules((list) => list?.map((entry) => entry.id === item.id ? item : entry));
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function runScheduleNow(item: TriggerView) {
    setBusy(`sched-run-${item.id}`);
    setFeedback(undefined);
    try {
      await pod.callSystem("triggers.runNow", { id: item.id });
      setFeedback({ text: `Started ${item.name}` });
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
  const currentSchedules = (schedules ?? []).filter((item) => !isPastSchedule(item));
  const pastSchedules = (schedules ?? []).filter(isPastSchedule);

  const scheduleCard = (item: TriggerView, past = false) => {
    const tz = item.when.kind === "event" ? undefined : item.when.timezone;
    const computer = item.runOn ? resolveMobilePodLabel(item.runOn.podId, podNamesById, pods) : undefined;
    const last = scheduleLastSummary(item);
    return (
      <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={item.name}
        onPress={() => router.push(`/schedule/${item.id}` as Href)}>
        {({ pressed }) => (
          <View style={[s.panel, { gap: 8, padding: 14, backgroundColor: pressed ? c.panelAlt : c.panel }]}>
            <View style={s.spread}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text numberOfLines={1} style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>{item.name}</Text>
                {item.say.trim() ? <Text numberOfLines={2} style={s.muted}>{item.say}</Text> : null}
              </View>
              {!past ? (
                <Switch
                  accessibilityLabel={`${item.name} enabled`} value={item.enabled}
                  disabled={busy === `sched-toggle-${item.id}` || !online}
                  onValueChange={(enabled) => void toggleSchedule(item, enabled)}
                  thumbColor={item.enabled ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }}
                />
              ) : <Chip label="Past" />}
            </View>
            <View style={s.actions}>
              <Chip label={item.next ? formatNextTime(item.next, tz) : !item.enabled && !past ? "Paused" : item.inWords} tone={item.next ? "accent" : "neutral"} selected={Boolean(item.next)} />
              {computer ? <Chip label={`${computer}${item.runOn?.only ? "" : " first"}`} /> : null}
            </View>
            {item.waits ? <Text style={[s.muted, { color: c.gold }]}>{item.waits}</Text> : null}
            <View style={s.spread}>
              <View style={[s.row, { flex: 1, flexShrink: 1 }]}>
                {last ? (
                  <>
                    <StatusDot tone={last.tone} />
                    <Text style={s.muted} numberOfLines={1}>{last.label}{last.detail ? ` · ${last.detail}` : ""}</Text>
                  </>
                ) : <Text style={s.muted} numberOfLines={1}>{item.inWords}</Text>}
              </View>
              <Button size="sm" label="Run now" tone="primary" disabled={!online || Boolean(busy)}
                loading={busy === `sched-run-${item.id}`} onPress={() => void runScheduleNow(item)} />
            </View>
          </View>
        )}
      </Pressable>
    );
  };

  return (
    <Screen
      title="Apps" subtitle="Studio, Automations, Schedules & Sites"
      refreshing={refreshing} onRefresh={connection.url ? () => void refresh() : undefined}
    >
      {!connection.url ? <ConnectPodCard /> : (
        <>
          <SegmentedControl options={TABS} value={tab} onChange={setTab} />
          {!online ? <Banner tone="gold" title="Pod offline" body="Apps and automations load when your pod reconnects." /> : null}
          {error ? <Banner tone="red" title="Couldn't load" body={error} action={<View style={s.actions}><Button size="sm" label="Retry" onPress={() => void refresh()} /></View>} /> : null}
          <Feedback {...feedback} />

          {tab === "sites" ? (
            webApps === undefined && (!online || error) ? null : <SitesList apps={webApps} onOpen={openUrl} />
          ) : tab === "schedules" ? (
            <View style={{ gap: 10 }}>
              <View style={s.actions}>
                <Button size="sm" tone="primary" label="+ New schedule" disabled={!online} onPress={() => router.push("/schedule/new" as Href)} />
              </View>
              {schedules === undefined ? (online && !error ? <Text style={s.muted}>Loading schedules…</Text> : null)
                : schedules.length === 0 ? (
                  <EmptyState icon="⏱" title="No schedules yet"
                    body="Set up repeating checks, one-time reminders, or event triggers." />
                ) : (
                  <View style={{ gap: 10 }}>
                    {currentSchedules.map((item) => scheduleCard(item, false))}
                    {pastSchedules.length > 0 ? (
                      <View style={{ gap: 8 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Past (${pastSchedules.length})`}
                          accessibilityState={{ expanded: showPast }}
                          onPress={() => setShowPast((open) => !open)}
                          style={{ paddingVertical: 6 }}
                        >
                          <SectionHeader title={`Past (${pastSchedules.length})`} detail={showPast ? "Hide" : "Show"} />
                        </Pressable>
                        {showPast ? pastSchedules.map((item) => scheduleCard(item, true)) : null}
                      </View>
                    ) : null}
                  </View>
                )}
            </View>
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
                    body="Automations are small tools that call your MCP servers when you start them or an agent uses them. Author them from Helm Desktop." />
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
