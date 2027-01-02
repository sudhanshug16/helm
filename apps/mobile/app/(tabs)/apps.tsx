import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect, useRouter, type Href } from "expo-router";
import {
  isTerminalRunStatus, NOBODY,
  type AgentRole, type AppRemovedNotice, type AppSummary, type HubCatalogueApp, type TriggerView, type WebApp,
} from "@helm/protocol";
import {
  Button, DelayedSpinner, EmptyState, ErrorLine, Field, FilterStrip, Icon, IconButton, Menu, OfflineBanner, Row, ScreenHeader, Section, Sheet, StatusDot, Text,
  type MenuItem, type StatusTone,
} from "../../src/components/kit";
import { SitesList, openOnPhone } from "../../src/components/sites-list";
import { loadAppsListCache, saveAppsListCache } from "../../src/components/apps/offline-cache";
import { isRealUpdateWords, shortClockTime, timeAgo } from "../../src/components/apps/types";
import { runStatusLabel } from "../../src/components/chat";
import { useDraft } from "../../src/lib/drafts";
import { useHelm, usePodNames, usePolled } from "../../src/lib/helm";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { layout, radius, space, useThemeColors } from "../../src/lib/theme";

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
): { label: string; tone: StatusTone; detail?: string } | undefined {
  const run = item.lastRun;
  if (!run) return undefined;
  const label = runStatusLabel(run, { modelConfig });
  if (!isTerminalRunStatus(run.status) && run.podId === NOBODY) {
    return item.waits ? undefined : { label, tone: "warn" };
  }
  switch (run.status) {
    case "completed": return { label: `${label} · ${timeAgo(run.finishedAt ?? run.startedAt)}`, tone: "ok" };
    case "failed": return { label, tone: "danger", detail: run.error?.trim() };
    case "skipped": {
      const err = run.error?.trim();
      if (err) return /^missed\b/i.test(err) ? { label: err, tone: "warn" } : { label, tone: "warn", detail: err };
      const summary = run.summary?.trim();
      return { label, tone: "neutral", detail: summary && summary.toLowerCase() !== "called off" ? summary : undefined };
    }
    case "cancelled": return { label, tone: "neutral" };
    case "running": return { label, tone: "accent" };
    case "waiting_input": return { label, tone: "warn" };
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
  const c = useThemeColors();
  const { connection, pod, pods, refresh: streamRefresh } = useHelm("trigger hub");
  const podNamesById = usePodNames();
  const online = connection.state === "online";
  const [tab, setTab] = useState<Tab>("apps");
  const [search, setSearch] = useState("");
  const [newAppOpen, setNewAppOpen] = useState(false);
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
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState<string>();
  const [actionError, setActionError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [scheduleMenu, setScheduleMenu] = useState<TriggerView>();

  usePolled(() => (apps ?? []).map((app) => timeAgo(app.updatedAt)).join());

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
        setError(cause);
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
    setActionError(undefined);
    try {
      const name = deriveAppNameFromIdea(idea);
      const created = await pod.appsApi().create({ name, description: idea.slice(0, 200) });
      clearNewIdea();
      setNewAppOpen(false);
      setApps((prev) => [created.summary, ...(prev ?? [])]);
      router.push(`/app/${created.summary.id}?change=1&prompt=${encodeURIComponent(idea)}` as Href);
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusy(undefined);
    }
  }

  async function installCatalogueApp(item: HubCatalogueApp) {
    if (!online || busy) return;
    setBusy(`install-${item.hubAppId}`);
    setActionError(undefined);
    setNotice(undefined);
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
      setNotice(`Added ${installed.summary.name}`);
      router.push(`/app/${installed.summary.id}` as Href);
    } catch (cause) {
      setActionError(cause);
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
      setActionError(cause);
    } finally {
      setBusy(undefined);
    }
  }

  async function runScheduleNow(item: TriggerView) {
    setBusy(`sched-run-${item.id}`);
    setActionError(undefined);
    setNotice(undefined);
    try {
      await pod.callSystem("triggers.runNow", { id: item.id });
      setNotice(`Started ${item.name}`);
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusy(undefined);
    }
  }

  function openUrl(url: string) {
    setActionError(undefined);
    openOnPhone(url).catch((cause: unknown) => setActionError(cause));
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
          item.state === "live" &&
          !item.installedAppId &&
          !installedHubIds.has(item.hubAppId) &&
          matchesSearch(item.name, item.about),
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
    const baseSub = app.about
      ? copyTag ? `${copyTag} · ${app.about}` : app.about
      : copyTag ? `${copyTag} · Updated ${timeAgo(app.updatedAt)}` : `Updated ${timeAgo(app.updatedAt)}`;

    return (
      <Row
        key={app.id}
        title={app.name}
        accessibilityLabel={app.name}
        meta={app.about ? timeAgo(app.updatedAt) : undefined}
        leading={
          <View style={[styles.glyphTile, { backgroundColor: app.origin ? c.accentSoft : c.surface, borderRadius: radius.sm }]}>
            <Text variant="body" weight="semibold" style={{ color: app.origin ? c.accent : c.text }}>
              {appGlyph(app.icon, app.name)}
            </Text>
          </View>
        }
        subtitle={
          <View style={styles.subStack}>
            <Text variant="meta" tone="muted" numberOfLines={1}>
              {baseSub}
            </Text>
            {hasRealNews ? (
              <Text variant="caption" weight="medium" tone="accent" numberOfLines={1}>
                {newsSummary ? `What's new: ${newsSummary}` : "What's new"}
              </Text>
            ) : null}
            {app.conflictCount > 0 ? (
              <Text variant="caption" weight="medium" tone="warn" numberOfLines={1}>
                {app.conflictCount === 1 ? "1 question" : `${app.conflictCount} questions`}
              </Text>
            ) : null}
          </View>
        }
        trailing={hasRealNews ? <StatusDot tone="accent" size={7} /> : undefined}
        chevron
        onPress={() => router.push(`/app/${app.id}` as Href)}
      />
    );
  };

  const scheduleRow = (item: TriggerView, past = false) => {
    const tz = item.when.kind === "event" ? undefined : item.when.timezone;
    const computer = item.runOn ? resolveMobilePodLabel(item.runOn.podId, podNamesById, pods) : undefined;
    const cachedRoles = pod.cached("agents.list", {})?.roles;
    const lastRole = item.lastRun ? cachedRoles?.find((r) => r.id === item.lastRun!.agentId) ?? cachedRoles?.[0] : undefined;
    const last = scheduleLastSummary(item, lastRole?.modelConfig);
    const whenText = item.next ? formatNextTime(item.next, tz) : !item.enabled && !past ? "Paused" : item.inWords;
    const metaParts = [whenText, computer ? `${computer}${item.runOn?.only ? "" : " first"}` : undefined].filter(Boolean);

    const dotTone =
      item.lastRun?.status === "running"
        ? "accent"
        : item.lastRun?.status === "failed"
          ? "danger"
          : undefined;

    return (
      <Row
        key={item.id}
        title={item.name}
        accessibilityLabel={item.name}
        leading={dotTone ? <StatusDot tone={dotTone} size={8} /> : undefined}
        subtitle={
          <View style={styles.subStack}>
            <Text variant="meta" tone="muted" numberOfLines={1}>
              {metaParts.join(" · ")}
            </Text>
            {item.waits ? (
              <Text variant="caption" tone="warn" numberOfLines={1}>
                {item.waits}
              </Text>
            ) : null}
            {last ? (
              <Text variant="caption" tone={last.tone === "danger" ? "danger" : last.tone === "warn" ? "warn" : "subtle"} numberOfLines={1}>
                {last.label}
                {last.detail ? ` · ${last.detail}` : ""}
              </Text>
            ) : null}
          </View>
        }
        trailing={
          <View style={styles.schedActions}>
            {!past ? (
              <Switch
                accessibilityLabel={`${item.name} enabled`}
                value={item.enabled}
                disabled={busy === `sched-toggle-${item.id}` || !online}
                onValueChange={(enabled) => void toggleSchedule(item, enabled)}
                thumbColor={item.enabled ? c.ok : c.subtle}
                trackColor={{ false: c.surface, true: c.okSoft }}
              />
            ) : null}
            <IconButton
              icon="more"
              size="sm"
              accessibilityLabel={`Actions for ${item.name}`}
              loading={busy === `sched-run-${item.id}`}
              onPress={() => setScheduleMenu(item)}
            />
          </View>
        }
        onPress={() => router.push(`/schedule/${item.id}` as Href)}
        onLongPress={() => setScheduleMenu(item)}
      />
    );
  };

  const hasAnyApps = (apps?.length ?? 0) > 0 || moreFromCompany.length > 0;
  const hasMatches = personalApps.length > 0 || companyApps.length > 0 || moreFromCompany.length > 0;

  if (!connection.url) {
    return (
      <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right"]}>
        <ScreenHeader title="Apps" />
        <EmptyState
          icon="computer"
          title="Connect your computer"
          body="Open Settings › Computers › Add phone on your computer and scan the QR code or paste the link."
          actionLabel="Connect"
          onAction={() => router.push("/join")}
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right"]}>
      <ScreenHeader
        title="Apps"
        right={
          tab === "apps" ? (
            <IconButton
              icon="plus"
              accessibilityLabel="New app"
              disabled={!online}
              onPress={() => {
                setActionError(undefined);
                setNewAppOpen(true);
              }}
            />
          ) : tab === "schedules" ? (
            <IconButton
              icon="plus"
              accessibilityLabel="New schedule"
              disabled={!online}
              onPress={() => router.push("/schedule/new" as Href)}
            />
          ) : undefined
        }
      />

      <View style={styles.stripWrap}>
        <FilterStrip options={TABS} value={tab} onChange={setTab} />
      </View>

      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.subtle} colors={[c.accent]} />
        }
      >
        <View style={styles.inner}>
          {!online ? (
            <OfflineBanner
              computerName={pods.find((saved) => saved.url === connection.url)?.name}
              savedAt={savedAt ? shortClockTime(savedAt) : undefined}
              whatWorks="Saved apps stay readable. Creating or getting apps waits until your computer reconnects."
              onRetry={() => {
                setRefreshing(true);
                void pod.refreshHealth().then(() => load(tab)).finally(() => setRefreshing(false));
              }}
              retrying={refreshing}
              showSavedChats
            />
          ) : null}

          {online && error ? (
            <View style={styles.gutterPad}>
              <ErrorLine error={error} onRetry={() => void refresh()} />
            </View>
          ) : null}

          {actionError ? (
            <View style={styles.gutterPad}>
              <ErrorLine error={actionError} onDismiss={() => setActionError(undefined)} />
            </View>
          ) : null}

          {notice ? (
            <View style={styles.noticeRow}>
              <Text variant="meta" tone="ok" style={styles.flex1}>
                {notice}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={8} onPress={() => setNotice(undefined)}>
                <Icon name="close" size={14} color={c.subtle} />
              </Pressable>
            </View>
          ) : null}

          {tab === "sites" ? (
            webApps === undefined && (!online || error) ? null : <SitesList apps={webApps} onOpen={openUrl} />
          ) : tab === "schedules" ? (
            schedules === undefined ? (
              online && !error ? <DelayedSpinner /> : null
            ) : schedules.length === 0 ? (
              <EmptyState
                icon="clock"
                title="No schedules yet"
                body="Set up repeating checks, reminders, or automatic replies."
                actionLabel={online ? "New schedule" : undefined}
                onAction={online ? () => router.push("/schedule/new" as Href) : undefined}
              />
            ) : (
              <View style={styles.sectionStack}>
                <Section>
                  {currentSchedules.map((item) => scheduleRow(item, false))}
                </Section>
                {pastSchedules.length > 0 ? (
                  <View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Past (${pastSchedules.length})`}
                      accessibilityState={{ expanded: showPast }}
                      onPress={() => setShowPast((open) => !open)}
                    >
                      <Section title={`Past (${pastSchedules.length})`} detail={showPast ? "Hide" : "Show"} />
                    </Pressable>
                    {showPast ? pastSchedules.map((item) => scheduleRow(item, true)) : null}
                  </View>
                ) : null}
              </View>
            )
          ) : (
            <View style={styles.sectionStack}>
              {removedNotices.map((n) => (
                <View key={n.id} style={[styles.removedNotice, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
                  <View style={styles.flex1}>
                    <Text variant="meta" weight="medium" style={{ color: c.warn }}>
                      {n.appName} was {n.kind === "recalled" ? "removed" : "turned off"} by {companyName || "your company"}
                    </Text>
                    {n.reason ? <Text variant="caption" tone="muted">{n.reason}</Text> : null}
                  </View>
                  <Button size="sm" tone="ghost" label="Dismiss" onPress={() => void dismissRemovedNotice(n.id)} />
                </View>
              ))}

              {hasAnyApps ? (
                <View style={styles.gutterPad}>
                  <Field
                    value={search}
                    onChangeText={setSearch}
                    placeholder="Search apps"
                    accessibilityLabel="Search apps"
                    autoCapitalize="none"
                    autoCorrect={false}
                    leading={<Icon name="search" size={16} color={c.subtle} />}
                    onClear={() => setSearch("")}
                  />
                </View>
              ) : null}

              {apps === undefined ? (
                online && !error ? <DelayedSpinner /> : null
              ) : !hasAnyApps ? (
                <EmptyState
                  icon="apps"
                  title="No apps yet"
                  body="Describe what you need — like today’s late orders — and Helm builds it."
                />
              ) : !hasMatches ? (
                <EmptyState
                  icon="search"
                  title="No apps match"
                  body={`Nothing matched "${search}".`}
                  actionLabel="Clear search"
                  onAction={() => setSearch("")}
                />
              ) : (
                <View style={styles.sectionStack}>
                  {companyApps.length > 0 ? (
                    <Section
                      title={companyName ? `From ${companyName}` : "From your company"}
                      detail={String(companyApps.length)}
                    >
                      {companyApps.map(appRow)}
                    </Section>
                  ) : null}

                  {personalApps.length > 0 ? (
                    <Section title="Yours" detail={String(personalApps.length)}>
                      {personalApps.map(appRow)}
                    </Section>
                  ) : null}

                  {moreFromCompany.length > 0 ? (
                    <Section
                      title={companyName ? `More from ${companyName}` : "More from the company"}
                      detail={String(moreFromCompany.length)}
                    >
                      {moreFromCompany.map((item) => (
                        <Row
                          key={item.hubAppId}
                          title={item.name}
                          subtitle={item.about || `By ${item.ownerName}`}
                          leading={
                            <View style={[styles.glyphTile, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
                              <Text variant="body" weight="semibold">
                                {appGlyph(item.icon, item.name)}
                              </Text>
                            </View>
                          }
                          trailing={
                            <Button
                              size="sm"
                              tone="primary"
                              label="Get"
                              loading={busy === `install-${item.hubAppId}`}
                              disabled={!online || Boolean(busy)}
                              onPress={() => void installCatalogueApp(item)}
                            />
                          }
                        />
                      ))}
                    </Section>
                  ) : null}
                </View>
              )}
            </View>
          )}
        </View>
      </ScrollView>

      <Menu
        open={Boolean(scheduleMenu)}
        onClose={() => setScheduleMenu(undefined)}
        title={scheduleMenu?.name}
        items={
          scheduleMenu
            ? ([
                {
                  key: "run",
                  label: "Run now",
                  icon: "play",
                  disabled: !online || Boolean(busy),
                  onPress: () => void runScheduleNow(scheduleMenu),
                },
                {
                  key: "edit",
                  label: "Edit schedule",
                  icon: "edit",
                  onPress: () => router.push(`/schedule/${scheduleMenu.id}` as Href),
                },
                {
                  key: "chat",
                  label: "Open chat",
                  icon: "chats",
                  onPress: () => router.push(`/thread/${scheduleMenu.threadId}` as Href),
                },
              ] satisfies MenuItem[])
            : []
        }
      />

      <Sheet
        open={newAppOpen}
        onClose={() => setNewAppOpen(false)}
        title="New app"
        footer={
          <Button
            tone="primary"
            label="Make"
            fullWidth
            loading={busy === "create-app"}
            disabled={!online || !newIdea.trim() || Boolean(busy)}
            onPress={() => void startNewApp()}
          />
        }
      >
        <Field
          value={newIdea}
          onChangeText={setNewIdea}
          placeholder="What should it do?"
          accessibilityLabel="What should it do?"
          editable={online && busy !== "create-app"}
          multiline
          autoFocus
        />
        {!online ? (
          <Text variant="meta" tone="muted">
            Making a new app needs your computer online.
          </Text>
        ) : null}
        <ErrorLine error={actionError} />
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  stripWrap: {
    paddingTop: space.md,
    paddingBottom: space.sm,
  },
  scrollContent: {
    paddingBottom: space.xxl,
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
  sectionStack: {
    gap: space.md,
  },
  noticeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.gutter,
  },
  removedNotice: {
    marginHorizontal: space.gutter,
    padding: space.md,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  glyphTile: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  subStack: {
    gap: 2,
  },
  schedActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
  },
});
