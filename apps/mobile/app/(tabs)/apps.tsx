import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Switch, Text, TextInput, View } from "react-native";
import { useFocusEffect, useRouter, type Href } from "expo-router";
import {
  isTerminalRunStatus, NOBODY,
  type AgentRole, type AppRemovedNotice, type AppSummary, type HubCatalogueApp, type TriggerView, type WebApp,
} from "@helm/protocol";
import {
  Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, OfflineBanner, Screen, SectionHeader, SegmentedControl, StatusDot, useUi, type Tone,
} from "../../src/components/ui";
import { ChevronRightIcon, CloseIcon, SearchIcon } from "../../src/components/Icons";
import { SitesList, openOnPhone } from "../../src/components/sites-list";
import { loadAppsListCache, saveAppsListCache } from "../../src/components/apps/offline-cache";
import { isRealUpdateWords, shortClockTime, timeAgo } from "../../src/components/apps/types";
import { runStatusLabel } from "../../src/components/chat";
import { useDraft } from "../../src/lib/drafts";
import { errorText, useHelm, usePodNames, usePolled } from "../../src/lib/helm";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { useThemeColors } from "../../src/lib/theme";

type Tab = "apps" | "schedules" | "sites";

const TABS = [
  { value: "apps", label: "Apps" },
  { value: "schedules", label: "Schedules" },
  { value: "sites", label: "Sites" },
] as const;

function formatNextTime(iso?: string, timeZone?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const make = (tz?: string) =>
    new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "long",
      hour: "numeric",
      minute: "2-digit",
      hourCycle: "h23",
      ...(tz ? { timeZone: tz } : {}),
    });
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = make(timeZone).formatToParts(date);
  } catch {
    parts = make().formatToParts(date);
  }
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}, ${Number(get("hour"))}:${get("minute").padStart(2, "0")}`;
}

function isPastSchedule(item: TriggerView): boolean {
  if (item.when.kind !== "once" || item.next) return false;
  const at = Date.parse(item.when.at);
  return !item.enabled || (Number.isFinite(at) && at <= Date.now());
}

function scheduleLastSummary(
  item: TriggerView,
  modelConfig?: Pick<AgentRole["modelConfig"], "provider" | "acpPreset" | "acpCommand" | "acpCwd">,
): { label: string; tone: Tone; detail?: string } | undefined {
  const run = item.lastRun;
  if (!run) return undefined;
  const label = runStatusLabel(run, { modelConfig });
  if (!isTerminalRunStatus(run.status) && run.podId === NOBODY) {
    return item.waits ? undefined : { label, tone: "gold" };
  }
  switch (run.status) {
    case "completed": return { label: `${label} · ${timeAgo(run.finishedAt ?? run.startedAt)}`, tone: "green" };
    case "failed": return { label, tone: "red", detail: run.error?.trim() };
    case "skipped": {
      const err = run.error?.trim();
      if (err) return /^missed\b/i.test(err) ? { label: err, tone: "gold" } : { label, tone: "gold", detail: err };
      const summary = run.summary?.trim();
      return { label, tone: "neutral", detail: summary && summary.toLowerCase() !== "called off" ? summary : undefined };
    }
    case "cancelled": return { label, tone: "neutral" };
    case "running": return { label, tone: "accent" };
    case "waiting_input": return { label, tone: "gold" };
    case "queued": return { label, tone: "neutral" };
  }
}

function appGlyph(icon: string, name: string): string {
  const trimmed = icon.trim();
  if (trimmed) return trimmed.slice(0, 2);
  return name.trim().charAt(0).toUpperCase() || "A";
}

function deriveAppNameFromIdea(idea: string): string {
  const clean = idea.trim().replace(/[.!?]+$/, "");
  if (!clean) return "New App";
  const words = clean.split(/\s+/).slice(0, 5).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export default function AppsScreen() {
  const router = useRouter();
  const s = useUi();
  const c = useThemeColors();
  const { connection, pod, pods, refresh: streamRefresh } = useHelm("trigger hub");
  const podNamesById = usePodNames();
  const online = connection.state === "online";
  const [tab, setTab] = useState<Tab>("apps");
  const [search, setSearch] = useState("");
  const [newIdea, setNewIdea, clearNewIdea] = useDraft("apps.home.prompt", "");
  const [apps, setApps] = useState<AppSummary[]>();
  const [removedNotices, setRemovedNotices] = useState<AppRemovedNotice[]>([]);
  const [companyName, setCompanyName] = useState<string>();
  const [catalogue, setCatalogue] = useState<HubCatalogueApp[]>();
  const [savedAt, setSavedAt] = useState<string>();
  const [schedules, setSchedules] = useState<TriggerView[]>();
  const [webApps, setWebApps] = useState<WebApp[]>();
  const [refreshing, setRefreshing] = useState(false);
  const [showPast, setShowPast] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();

  usePolled(() => (apps ?? []).map((app) => timeAgo(app.updatedAt)).join());

  // Hydrate last-known apps list from device storage so offline always shows what was there last.
  useEffect(() => {
    if (!connection.url) return;
    let active = true;
    void loadAppsListCache(connection.url).then((cached) => {
      if (!active || !cached) return;
      setApps((current) => current ?? cached.data.items);
      setCatalogue((current) => current ?? cached.data.catalogue);
      setSavedAt((current) => current ?? cached.savedAt);
    });
    return () => { active = false; };
  }, [connection.url]);

  const load = useCallback(
    async (which: Tab) => {
      if (pod.getSnapshot().state !== "online") return;
      try {
        if (which === "apps") {
          const api = pod.appsApi();
          const [listRes, catRes, compRes] = await Promise.all([
            api.list({}),
            api.catalogue().catch(() => ({ items: [] as HubCatalogueApp[], role: null })),
            pod.companyApi().setupStatus().catch(() => null),
          ]);
          setApps(listRes.items);
          setRemovedNotices(listRes.notices ?? []);
          if (compRes?.companyName) setCompanyName(compRes.companyName);
          setCatalogue(catRes.items);
          const url = pod.getSnapshot().url;
          if (url) {
            const saved = await saveAppsListCache(url, { items: listRes.items, catalogue: catRes.items });
            setSavedAt(saved.savedAt);
          }
        } else if (which === "schedules") {
          setSchedules((await pod.callSystem("triggers.list", {})).items);
        } else {
          setWebApps((await pod.callSystem("browser.apps.list", {})).apps);
        }
        setError(undefined);
      } catch (cause) {
        setError(errorText(cause));
      }
    },
    [pod],
  );

  useEffect(() => {
    setApps(undefined);
    setCatalogue(undefined);
    setSavedAt(undefined);
    setSchedules(undefined);
    setWebApps(undefined);
  }, [connection.revision]);

  useFocusEffect(
    useCallback(() => {
      if (online) void load(tab);
    }, [connection.revision, load, online, streamRefresh, tab]),
  );

  async function refresh() {
    setRefreshing(true);
    try {
      await load(tab);
    } finally {
      setRefreshing(false);
    }
  }

  async function dismissRemovedNotice(noticeId: string) {
    setRemovedNotices((cur) => cur.filter((n) => n.id !== noticeId));
    await pod.appsApi().dismissNotice(noticeId).catch(() => undefined);
  }

  async function startNewApp(typed = newIdea) {
    const idea = typed.trim();
    if (!idea || !online || busy) return;
    setBusy("create-app");
    setFeedback(undefined);
    try {
      const name = deriveAppNameFromIdea(idea);
      const created = await pod.appsApi().create({ name, description: idea.slice(0, 200) });
      clearNewIdea();
      setApps((prev) => [created.summary, ...(prev ?? [])]);
      router.push(`/app/${created.summary.id}?change=1&prompt=${encodeURIComponent(idea)}` as Href);
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function installCatalogueApp(item: HubCatalogueApp) {
    if (!online || busy) return;
    setBusy(`install-${item.hubAppId}`);
    setFeedback(undefined);
    try {
      const installed = await pod.appsApi().install(item.hubAppId);
      setApps((prev) => [installed.summary, ...(prev ?? []).filter((a) => a.id !== installed.summary.id)]);
      setCatalogue((prev) =>
        prev?.map((entry) =>
          entry.hubAppId === item.hubAppId
            ? { ...entry, installedAppId: installed.summary.id, installedRelease: item.release }
            : entry,
        ),
      );
      setFeedback({ text: `Added ${installed.summary.name}` });
      router.push(`/app/${installed.summary.id}` as Href);
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function toggleSchedule(item: TriggerView, enabled: boolean) {
    setBusy(`sched-toggle-${item.id}`);
    setSchedules((list) => list?.map((entry) => (entry.id === item.id ? { ...entry, enabled } : entry)));
    try {
      const { item: saved } = await pod.callSystem("triggers.save", { id: item.id, enabled });
      setSchedules((list) => list?.map((entry) => (entry.id === saved.id ? saved : entry)));
    } catch (cause) {
      setSchedules((list) => list?.map((entry) => (entry.id === item.id ? item : entry)));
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

  const needle = search.trim().toLowerCase();
  const matchesSearch = useCallback(
    (name: string, about: string) =>
      !needle || name.toLowerCase().includes(needle) || about.toLowerCase().includes(needle),
    [needle],
  );

  const personalApps = useMemo(
    () => (apps ?? []).filter((a) => !a.origin && matchesSearch(a.name, a.about)),
    [apps, matchesSearch],
  );
  const companyApps = useMemo(
    () => (apps ?? []).filter((a) => Boolean(a.origin) && matchesSearch(a.name, a.about)),
    [apps, matchesSearch],
  );
  const installedHubIds = useMemo(
    () => new Set((apps ?? []).map((a) => a.origin?.hubAppId).filter((id): id is string => Boolean(id))),
    [apps],
  );
  const moreFromCompany = useMemo(
    () =>
      (catalogue ?? []).filter(
        (item) =>
          item.state === "live"
          && !item.installedAppId
          && !installedHubIds.has(item.hubAppId)
          && matchesSearch(item.name, item.about),
      ),
    [catalogue, installedHubIds, matchesSearch],
  );

  const currentSchedules = (schedules ?? []).filter((item) => !isPastSchedule(item));
  const pastSchedules = (schedules ?? []).filter(isPastSchedule);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of apps ?? []) {
      const key = a.name.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
  }, [apps]);

  const appRow = (app: AppSummary) => {
    const hasRealNews = Boolean(app.hasNews && (!app.news || isRealUpdateWords(app.news.words)));
    const newsSummary = app.news && isRealUpdateWords(app.news.words) ? app.news.words.trim() : undefined;
    const hasSameName = duplicateNames.has(app.name.trim().toLowerCase());
    const copyTag = hasSameName ? (app.origin ? "Company copy" : "Your own") : undefined;
    return (
    <Pressable
      key={app.id}
      accessibilityRole="button"
      accessibilityLabel={app.name}
      onPress={() => router.push(`/app/${app.id}` as Href)}
    >
      {({ pressed }) => (
        <View style={[s.panel, { gap: 8, padding: 14, backgroundColor: pressed ? c.panelAlt : c.panel }]}>
          <View style={s.row}>
            <View
              style={{
                width: 40,
                height: 40,
                borderRadius: 12,
                backgroundColor: app.origin ? c.accentSoft : c.panelAlt,
                borderWidth: 1,
                borderColor: app.origin ? c.accent + "55" : c.line,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Text style={{ fontSize: 18, fontWeight: "800", color: app.origin ? c.accent : c.text }}>
                {appGlyph(app.icon, app.name)}
              </Text>
            </View>
            <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text numberOfLines={1} style={{ color: c.text, fontSize: 16, fontWeight: "800", flexShrink: 1 }}>
                  {app.name}
                </Text>
                {hasRealNews ? <StatusDot tone="accent" size={8} /> : null}
              </View>
              {app.about ? (
                <Text numberOfLines={1} style={s.muted}>{copyTag ? `${copyTag} · ${app.about}` : app.about}</Text>
              ) : (
                <Text style={s.muted}>{copyTag ? `${copyTag} · Updated ${timeAgo(app.updatedAt)}` : `Updated ${timeAgo(app.updatedAt)}`}</Text>
              )}
            </View>
            <ChevronRightIcon size={16} color={c.muted} />
          </View>

          {(app.about || hasRealNews || app.conflictCount > 0) ? (
            <View style={{ paddingLeft: 50, gap: 4 }}>
              {hasRealNews ? (
                <Text numberOfLines={1} style={{ color: c.accent, fontSize: 12.5, fontWeight: "600" }}>
                  {newsSummary ? `What's new: ${newsSummary}` : "What's new"}
                </Text>
              ) : null}
              {(app.conflictCount > 0 || app.about) ? (
                <View style={s.actions}>
                  {app.conflictCount > 0 ? (
                    <Chip
                      label={app.conflictCount === 1 ? "1 question" : `${app.conflictCount} questions`}
                      tone="gold"
                      selected
                    />
                  ) : null}
                  {app.about ? <Text style={s.muted}>Updated {timeAgo(app.updatedAt)}</Text> : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </Pressable>
    );
  };

  const scheduleCard = (item: TriggerView, past = false) => {
    const tz = item.when.kind === "event" ? undefined : item.when.timezone;
    const computer = item.runOn ? resolveMobilePodLabel(item.runOn.podId, podNamesById, pods) : undefined;
    const cachedRoles = pod.cached("agents.list", {})?.roles;
    const lastRole = item.lastRun ? cachedRoles?.find((r) => r.id === item.lastRun!.agentId) ?? cachedRoles?.[0] : undefined;
    const last = scheduleLastSummary(item, lastRole?.modelConfig);
    return (
      <Pressable
        key={item.id}
        accessibilityRole="button"
        accessibilityLabel={item.name}
        onPress={() => router.push(`/schedule/${item.id}` as Href)}
      >
        {({ pressed }) => (
          <View style={[s.panel, { gap: 8, padding: 14, backgroundColor: pressed ? c.panelAlt : c.panel }]}>
            <View style={s.spread}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text numberOfLines={1} style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>{item.name}</Text>
                {item.say.trim() ? <Text numberOfLines={2} style={s.muted}>{item.say}</Text> : null}
              </View>
              {!past ? (
                <Switch
                  accessibilityLabel={`${item.name} enabled`}
                  value={item.enabled}
                  disabled={busy === `sched-toggle-${item.id}` || !online}
                  onValueChange={(enabled) => void toggleSchedule(item, enabled)}
                  thumbColor={item.enabled ? c.green : c.muted}
                  trackColor={{ false: c.line, true: c.greenDark }}
                />
              ) : (
                <Chip label="Past" />
              )}
            </View>
            <View style={s.actions}>
              <Chip
                label={item.next ? formatNextTime(item.next, tz) : !item.enabled && !past ? "Paused" : item.inWords}
                tone={item.next ? "accent" : "neutral"}
                selected={Boolean(item.next)}
              />
              {computer ? <Chip label={`${computer}${item.runOn?.only ? "" : " first"}`} /> : null}
            </View>
            {item.waits ? <Text style={[s.muted, { color: c.gold }]}>{item.waits}</Text> : null}
            <View style={s.spread}>
              <View style={[s.row, { flex: 1, flexShrink: 1 }]}>
                {last ? (
                  <>
                    <StatusDot tone={last.tone} />
                    <Text style={s.muted} numberOfLines={1}>
                      {last.label}
                      {last.detail ? ` · ${last.detail}` : ""}
                    </Text>
                  </>
                ) : (
                  <Text style={s.muted} numberOfLines={1}>{item.inWords}</Text>
                )}
              </View>
              <Button
                size="sm"
                label="Run now"
                tone="primary"
                disabled={!online || Boolean(busy)}
                loading={busy === `sched-run-${item.id}`}
                onPress={() => void runScheduleNow(item)}
              />
            </View>
          </View>
        )}
      </Pressable>
    );
  };

  const hasAnyApps = (apps?.length ?? 0) > 0 || moreFromCompany.length > 0;
  const hasMatches = personalApps.length > 0 || companyApps.length > 0 || moreFromCompany.length > 0;

  return (
    <Screen
      title="Apps"
      subtitle="Your apps, schedules & sites"
      refreshing={refreshing}
      onRefresh={connection.url ? () => void refresh() : undefined}
    >
      {!connection.url ? (
        <ConnectPodCard />
      ) : (
        <>
          <SegmentedControl options={TABS} value={tab} onChange={setTab} />

          {!online ? (
            <OfflineBanner
              computerName={pods.find((saved) => saved.url === connection.url)?.name}
              savedAt={savedAt ? shortClockTime(savedAt) : undefined}
              whatWorks="You can open saved apps to read what was loaded last, or read your saved chats. Creating or getting new apps waits until your computer reconnects."
              onRetry={() => {
                setRefreshing(true);
                void pod.refreshHealth().then(() => load(tab)).finally(() => setRefreshing(false));
              }}
              retrying={refreshing}
              showSavedChats
            />
          ) : null}

          {error ? (
            <Banner
              tone="red"
              title="Couldn't load"
              body={error}
              action={
                <View style={s.actions}>
                  <Button size="sm" label="Try again" onPress={() => void refresh()} />
                </View>
              }
            />
          ) : null}

          <Feedback {...feedback} />

          {tab === "sites" ? (
            webApps === undefined && (!online || error) ? null : <SitesList apps={webApps} onOpen={openUrl} />
          ) : tab === "schedules" ? (
            <View style={{ gap: 10 }}>
              <View style={s.actions}>
                <Button
                  size="sm"
                  tone="primary"
                  label="+ New schedule"
                  disabled={!online}
                  onPress={() => router.push("/schedule/new" as Href)}
                />
              </View>
              {schedules === undefined ? (
                online && !error ? <Text style={s.muted}>Loading schedules…</Text> : null
              ) : schedules.length === 0 ? (
                <EmptyState
                  icon="⏱"
                  title="No schedules yet"
                  body="Set up repeating checks, one-time reminders, or event triggers."
                />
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
          ) : (
            <View style={{ gap: 14 }}>
              {/* Notices when a company app was turned off */}
              {removedNotices.map((n) => (
                <Banner
                  key={n.id}
                  tone="gold"
                  title={`${n.appName} was ${n.kind === "recalled" ? "removed" : "turned off"} by ${companyName || "your company"}`}
                  body={n.reason}
                  action={<Button size="sm" label="Dismiss" onPress={() => void dismissRemovedNotice(n.id)} />}
                />
              ))}

              {/* Search box */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: c.panel,
                  borderWidth: 1,
                  borderColor: c.line,
                  borderRadius: 14,
                  paddingHorizontal: 12,
                  minHeight: 46,
                  gap: 8,
                }}
              >
                <SearchIcon size={16} color={c.muted} />
                <TextInput
                  value={search}
                  onChangeText={setSearch}
                  placeholder="Search apps"
                  placeholderTextColor={c.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  accessibilityLabel="Search apps"
                  style={{ flex: 1, minWidth: 0, minHeight: 44, color: c.text, fontSize: 15, paddingVertical: 8 }}
                />
                {search ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Clear search"
                    hitSlop={6}
                    onPress={() => setSearch("")}
                    style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", marginRight: -10 }}
                  >
                    <CloseIcon size={14} color={c.muted} />
                  </Pressable>
                ) : null}
              </View>

              {/* "New app" one-box prompt */}
              <View style={[s.panel, { gap: 10, padding: 14 }]}>
                <Text style={s.label}>New app</Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <TextInput
                    value={newIdea}
                    onChangeText={setNewIdea}
                    placeholder="What should it do?"
                    placeholderTextColor={c.muted}
                    editable={online && busy !== "create-app"}
                    returnKeyType="go"
                    onSubmitEditing={(e) => void startNewApp(e.nativeEvent.text)}
                    accessibilityLabel="What should it do?"
                    style={[s.input, { flex: 1, minWidth: 0 }]}
                  />
                  <Button
                    tone="primary"
                    label="Make"
                    loading={busy === "create-app"}
                    disabled={!online || !newIdea.trim() || Boolean(busy)}
                    onPress={() => void startNewApp()}
                    style={{ flexShrink: 0 }}
                  />
                </View>
                {!online ? (
                  <Text style={s.muted}>Making a new app needs your computer online.</Text>
                ) : null}
              </View>

              {/* Loading / empty / sections */}
              {apps === undefined ? (
                online && !error ? (
                  <View style={[s.row, { justifyContent: "center", paddingVertical: 20 }]}>
                    <ActivityIndicator color={c.accent} />
                    <Text style={s.muted}>Loading apps…</Text>
                  </View>
                ) : null
              ) : !hasAnyApps ? (
                <EmptyState
                  icon="▦"
                  title="No apps yet"
                  body="Type what you want above — like “Today's late orders with a button to message the driver” — and Helm will build it."
                />
              ) : !hasMatches ? (
                <EmptyState
                  title="No apps match"
                  body={`Nothing matched "${search}".`}
                  action={<Button size="sm" label="Clear search" onPress={() => setSearch("")} />}
                />
              ) : (
                <View style={{ gap: 16 }}>
                  {companyApps.length > 0 ? (
                    <View style={{ gap: 10 }}>
                      <SectionHeader
                        title={companyName ? `From ${companyName}` : "From your company"}
                        detail={String(companyApps.length)}
                      />
                      {companyApps.map(appRow)}
                    </View>
                  ) : null}

                  {personalApps.length > 0 ? (
                    <View style={{ gap: 10 }}>
                      <SectionHeader title="Yours" detail={String(personalApps.length)} />
                      {personalApps.map(appRow)}
                    </View>
                  ) : null}

                  {moreFromCompany.length > 0 ? (
                    <View style={{ gap: 10 }}>
                      <SectionHeader
                        title={companyName ? `More from ${companyName}` : "More from the company"}
                        detail={String(moreFromCompany.length)}
                      />
                      {moreFromCompany.map((item) => (
                        <View key={item.hubAppId} style={[s.panel, { gap: 10, padding: 14 }]}>
                          <View style={s.row}>
                            <View
                              style={{
                                width: 40,
                                height: 40,
                                borderRadius: 12,
                                backgroundColor: c.panelAlt,
                                borderWidth: 1,
                                borderColor: c.line,
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ fontSize: 18, fontWeight: "800", color: c.text }}>
                                {appGlyph(item.icon, item.name)}
                              </Text>
                            </View>
                            <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
                              <Text numberOfLines={1} style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>
                                {item.name}
                              </Text>
                              <Text numberOfLines={2} style={s.muted}>
                                {item.about || `By ${item.ownerName}`}
                              </Text>
                            </View>
                            <Button
                              size="sm"
                              tone="primary"
                              label="Get"
                              loading={busy === `install-${item.hubAppId}`}
                              disabled={!online || Boolean(busy)}
                              onPress={() => void installCatalogueApp(item)}
                              style={{ flexShrink: 0 }}
                            />
                          </View>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              )}
            </View>
          )}
        </>
      )}
    </Screen>
  );
}
