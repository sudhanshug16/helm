import { useCallback, useEffect, useState } from "react";
import { Pressable, RefreshControl, StyleSheet, Switch, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter, type Href } from "expo-router";
import {
  isTerminalRunStatus, NOBODY, type AgentRole, type AgentRun, type RunOn, type TriggerId, type TriggerInput, type TriggerView, type When,
} from "@helm/protocol";
import { RunOnSheet } from "../../src/components/ComposerSheets";
import { runStatusLabel } from "../../src/components/chat";
import {
  Button, DelayedSpinner, EmptyState, ErrorLine, Field, FilterStrip, Icon, IconButton, Row, ScreenHeader, Section, StatusDot, Text,
  type StatusTone,
} from "../../src/components/kit";
import { useHelm, usePodNames } from "../../src/lib/helm";
import { localTimezone } from "../../src/lib/pod-client";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { layout, radius, space, useThemeColors } from "../../src/lib/theme";

const WEEKDAYS = [
  { cron: 1, short: "Mon" },
  { cron: 2, short: "Tue" },
  { cron: 3, short: "Wed" },
  { cron: 4, short: "Thu" },
  { cron: 5, short: "Fri" },
  { cron: 6, short: "Sat" },
  { cron: 0, short: "Sun" },
] as const;

const ALL_DAYS = [1, 2, 3, 4, 5, 6, 0];
const WORKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [6, 0];
const DAY_NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

const EVENT_SUGGESTIONS = [
  { topic: "slack.message", label: "Slack message" },
  { topic: "slack.mention", label: "Slack @helm" },
  { topic: "github.pull_request.merged", label: "PR merged" },
  { topic: "helm.run.failed", label: "Turn failed" },
  { topic: "helm.task.blocked", label: "Task blocked" },
  { topic: "android.sms", label: "Android SMS" },
] as const;

const sameSet = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v) => b.includes(v));

function cronFromDaysAndTime(days: readonly number[], time: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  const hour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 9;
  const minute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0;
  const unique = [...new Set(days.map((d) => (d === 7 ? 0 : d)).filter((d) => d >= 0 && d <= 6))];
  const dow = !unique.length || unique.length === 7 ? "*"
    : sameSet(unique, WORKDAYS) ? "1-5"
    : sameSet(unique, WEEKEND) ? "0,6"
    : unique.sort((a, b) => a - b).join(",");
  return `${minute} ${hour} * * ${dow}`;
}

function parseDaysAndTime(cron: string): { days: number[]; time: string } | undefined {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const [mStr, hStr, dom, mon, dow] = parts as [string, string, string, string, string];
  if (dom !== "*" || mon !== "*" || !/^\d{1,2}$/.test(mStr) || !/^\d{1,2}$/.test(hStr)) return undefined;
  const minute = Number(mStr);
  const hour = Number(hStr);
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return undefined;
  const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  if (dow === "*") return { days: [...ALL_DAYS], time };
  const days = new Set<number>();
  const parseDay = (raw: string): number | undefined => {
    const low = raw.toLowerCase();
    if (low in DAY_NAMES) return DAY_NAMES[low];
    if (!/^\d$/.test(low)) return undefined;
    const n = Number(low);
    return n === 7 ? 0 : n <= 6 ? n : undefined;
  };
  for (const part of dow.split(",")) {
    if (part.includes("/")) return undefined;
    if (part.includes("-")) {
      const [a, b] = part.split("-");
      const lo = parseDay(a ?? "");
      const hi = parseDay(b ?? "");
      if (lo === undefined || hi === undefined || lo > hi) return undefined;
      for (let d = lo; d <= hi; d++) days.add(d);
    } else {
      const d = parseDay(part);
      if (d === undefined) return undefined;
      days.add(d);
    }
  }
  return days.size ? { days: [...days], time } : undefined;
}

function defaultOnceDateTime(): { date: string; time: string } {
  const next = new Date(Date.now() + 3_600_000);
  next.setMinutes(0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`,
    time: `${pad(next.getHours())}:${pad(next.getMinutes())}`,
  };
}

function splitIso(iso: string): { date: string; time: string } {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return defaultOnceDateTime();
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`,
    time: `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`,
  };
}

function formatWhen(iso?: string, timeZone?: string): string {
  if (!iso) return "—";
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

function runStatus(
  run: AgentRun,
  modelConfig?: Pick<AgentRole["modelConfig"], "provider" | "acpPreset" | "acpCommand" | "acpCwd">,
): { label: string; tone: StatusTone; detail?: string } {
  const label = runStatusLabel(run, { modelConfig });
  if (!isTerminalRunStatus(run.status) && run.podId === NOBODY) {
    return { label: "Waiting", tone: "warn", detail: label };
  }
  switch (run.status) {
    case "completed": return { label, tone: "ok", detail: run.summary };
    case "failed": return { label, tone: "danger", detail: run.error?.trim() || "Stopped without a reason" };
    case "skipped": {
      if (run.error?.trim()) return { label, tone: "warn", detail: run.error.trim() };
      const summary = run.summary?.trim();
      return { label, tone: "neutral", detail: summary && summary.toLowerCase() !== "called off" ? summary : undefined };
    }
    case "cancelled": return { label, tone: "neutral" };
    case "waiting_input": return { label, tone: "warn" };
    case "running": return { label, tone: "accent" };
    case "queued": return { label, tone: "neutral" };
  }
}

export default function ScheduleScreen() {
  const router = useRouter();
  const c = useThemeColors();
  const { id: rawId } = useLocalSearchParams<{ id: string }>();
  const id = String(rawId ?? "new");
  const isNew = id === "new";
  const { connection, pod, pods } = useHelm("trigger");
  const podNamesById = usePodNames();
  const online = connection.state === "online";

  const defaultTz = localTimezone() ?? "UTC";
  const initialOnce = defaultOnceDateTime();

  const [trigger, setTrigger] = useState<TriggerView>();
  const [runs, setRuns] = useState<AgentRun[]>();
  const [loading, setLoading] = useState(!isNew);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<unknown>();
  const [formError, setFormError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [runOnSheet, setRunOnSheet] = useState(false);
  const [showMore, setShowMore] = useState(false);

  const [kind, setKind] = useState<When["kind"]>("repeat");
  const [name, setName] = useState("");
  const [say, setSay] = useState("");
  const [days, setDays] = useState<number[]>([...WORKDAYS]);
  const [time, setTime] = useState("09:00");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [customCron, setCustomCron] = useState(false);
  const [onceDate, setOnceDate] = useState(initialOnce.date);
  const [onceTime, setOnceTime] = useState(initialOnce.time);
  const [timezone, setTimezone] = useState(defaultTz);
  const [topic, setTopic] = useState("slack.message");
  const [aboutText, setAboutText] = useState("");
  const [runOn, setRunOn] = useState<RunOn | undefined>();

  const hydrateForm = useCallback((item: TriggerView) => {
    setKind(item.when.kind);
    setName(item.name);
    setSay(item.say);
    setRunOn(item.runOn);
    if (item.when.kind === "repeat") {
      setCron(item.when.cron);
      setTimezone(item.when.timezone);
      const parsed = parseDaysAndTime(item.when.cron);
      if (parsed) {
        setDays(parsed.days);
        setTime(parsed.time);
        setCustomCron(false);
      } else {
        setCustomCron(true);
        setShowMore(true);
      }
    } else if (item.when.kind === "once") {
      const split = splitIso(item.when.at);
      setOnceDate(split.date);
      setOnceTime(split.time);
      setTimezone(item.when.timezone);
    } else {
      setTopic(item.when.topic);
      setAboutText(item.when.about.join(", "));
    }
  }, []);

  const load = useCallback(async () => {
    if (isNew || pod.getSnapshot().state !== "online") return;
    setLoading(true);
    try {
      const [{ items }, recent] = await Promise.all([
        pod.callSystem("triggers.list", {}),
        pod.rpc("runs.list", { triggerId: id as TriggerId, limit: 20 }),
      ]);
      const found = items.find((item) => item.id === id);
      if (!found) {
        setError("This schedule was not found.");
      } else {
        setTrigger(found);
        hydrateForm(found);
        setRuns(recent.items);
        setError(undefined);
      }
    } catch (cause) {
      setError(cause);
    } finally {
      setLoading(false);
    }
  }, [hydrateForm, id, isNew, pod]);

  useEffect(() => { if (online && !isNew) void load(); }, [connection.revision, isNew, load, online]);

  async function refresh() {
    setRefreshing(true);
    try { await load(); } finally { setRefreshing(false); }
  }

  const toggleDay = (day: number) => {
    const next = days.includes(day) ? days.filter((d) => d !== day) : [...days, day];
    setDays(next);
    setCustomCron(false);
    setCron(cronFromDaysAndTime(next, time));
  };

  const setPreset = (preset: readonly number[]) => {
    setDays([...preset]);
    setCustomCron(false);
    setCron(cronFromDaysAndTime(preset, time));
  };

  const updateTime = (next: string) => {
    setTime(next);
    setCustomCron(false);
    setCron(cronFromDaysAndTime(days, next));
  };

  const updateCron = (next: string) => {
    setCron(next);
    const parsed = parseDaysAndTime(next);
    if (parsed) {
      setDays(parsed.days);
      setTime(parsed.time);
      setCustomCron(false);
    } else {
      setCustomCron(true);
    }
  };

  async function save() {
    setFormError(undefined);
    setNotice(undefined);
    const trimmedName = name.trim() || say.trim().split(/\r?\n/)[0]?.trim().slice(0, 60) || (kind === "event" ? topic.trim() : "");
    if (!trimmedName) { setFormError("Add a name or what should be done."); return; }
    if (kind !== "event" && !say.trim()) { setFormError("Write what Helm should do."); return; }
    const tz = timezone.trim() || defaultTz;
    let when: When;
    if (kind === "repeat") {
      const expr = (customCron ? cron : cronFromDaysAndTime(days, time)).trim();
      if (!expr) { setFormError("Choose when this repeats."); return; }
      when = { kind: "repeat", cron: expr, timezone: tz };
    } else if (kind === "once") {
      const parsed = new Date(`${onceDate}T${onceTime}`);
      if (!onceDate || !onceTime || Number.isNaN(parsed.getTime())) {
        setFormError("Enter a valid date (YYYY-MM-DD) and time (HH:MM).");
        return;
      }
      when = { kind: "once", at: parsed.toISOString(), timezone: tz };
    } else {
      if (!topic.trim()) { setFormError("Enter an event topic."); return; }
      when = { kind: "event", topic: topic.trim(), about: aboutText.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean) };
    }
    setBusy("save");
    try {
      const input: TriggerInput = {
        ...(!isNew && { id: id as TriggerId }),
        name: trimmedName,
        when,
        say: say.trim(),
        runOn: runOn ?? null,
      };
      const { item } = await pod.callSystem("triggers.save", input);
      setTrigger(item);
      setNotice(isNew ? `Created ${item.name}` : `Saved ${item.name}`);
      if (isNew) router.replace(`/schedule/${item.id}` as Href);
    } catch (cause) {
      setFormError(cause);
    } finally {
      setBusy(undefined);
    }
  }

  async function toggleEnabled(enabled: boolean) {
    if (!trigger) return;
    setBusy("toggle");
    try {
      const { item } = await pod.callSystem("triggers.save", { id: trigger.id, enabled });
      setTrigger(item);
    } catch (cause) {
      setFormError(cause);
    } finally {
      setBusy(undefined);
    }
  }

  async function runNow() {
    if (!trigger) return;
    setBusy("run");
    setFormError(undefined);
    setNotice(undefined);
    try {
      await pod.callSystem("triggers.runNow", { id: trigger.id });
      setNotice(`Started ${trigger.name}`);
      void load();
    } catch (cause) {
      setFormError(cause);
    } finally {
      setBusy(undefined);
    }
  }

  async function remove() {
    if (!trigger) return;
    if (!confirmDelete) { setConfirmDelete(true); return; }
    setBusy("delete");
    try {
      await pod.callSystem("triggers.delete", { id: trigger.id });
      router.back();
    } catch (cause) {
      setFormError(cause);
      setConfirmDelete(false);
    } finally {
      setBusy(undefined);
    }
  }

  const computerLabel = runOn
    ? `${resolveMobilePodLabel(runOn.podId, podNamesById, pods) ?? runOn.podId}${runOn.only ? "" : " (first)"}`
    : "Auto";
  const tz = trigger && trigger.when.kind !== "event" ? trigger.when.timezone : timezone;

  const pillToggle = (label: string, selected: boolean, onPress: () => void, compact = false) => (
    <Pressable
      key={label}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.togglePill,
        compact ? styles.dayPill : undefined,
        {
          backgroundColor: selected ? c.accentSoft : pressed ? c.press : c.surface,
          borderRadius: radius.sm,
        },
      ]}
    >
      <Text variant="meta" weight={selected ? "semibold" : "medium"} tone={selected ? "accent" : "muted"} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right", "bottom"]}>
      <ScreenHeader
        back
        title={isNew ? "New schedule" : (trigger?.name ?? "Schedule")}
        subtitle={trigger ? (trigger.next ? `Next: ${formatWhen(trigger.next, tz)}` : trigger.inWords) : undefined}
        right={!isNew ? <IconButton icon="refresh" accessibilityLabel="Refresh" loading={refreshing} onPress={() => void refresh()} /> : undefined}
      />
      <KeyboardAwareScrollView
        style={styles.safe}
        bottomOffset={28}
        extraKeyboardSpace={16}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.scrollContent}
        refreshControl={!isNew ? <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.subtle} colors={[c.accent]} /> : undefined}
      >
          <View style={styles.inner}>
            {!connection.url ? (
              <EmptyState icon="computer" title="No computer connected" body="Connect your computer in Settings to manage schedules." />
            ) : !online ? (
              <View style={[styles.warnStrip, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
                <Icon name="wifi-off" size={15} color={c.warn} />
                <Text variant="meta" tone="muted" style={styles.flex1}>
                  Computer offline. Schedules load and save when it reconnects.
                </Text>
              </View>
            ) : null}

            {online && error ? (
              <View style={styles.gutterPad}>
                <ErrorLine error={error} onRetry={() => void load()} />
              </View>
            ) : null}
            {formError ? (
              <View style={styles.gutterPad}>
                <ErrorLine error={formError} onDismiss={() => setFormError(undefined)} />
              </View>
            ) : null}
            {notice ? (
              <View style={styles.gutterPad}>
                <Text variant="meta" tone="ok">{notice}</Text>
              </View>
            ) : null}

            {loading && !trigger && online ? <DelayedSpinner /> : null}

            {trigger?.waits ? (
              <View style={[styles.warnStrip, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
                <Icon name="clock" size={15} color={c.warn} />
                <Text variant="meta" tone="warn" style={styles.flex1}>{trigger.waits}</Text>
              </View>
            ) : null}

            {trigger ? (
              <View style={styles.statusGroup}>
                <Row
                  title={trigger.enabled ? "Active" : "Paused"}
                  subtitle={trigger.next ? `Next: ${formatWhen(trigger.next, tz)}` : trigger.inWords}
                  trailing={
                    <Switch
                      accessibilityLabel="Enabled"
                      value={trigger.enabled}
                      disabled={busy === "toggle" || !online}
                      onValueChange={(enabled) => void toggleEnabled(enabled)}
                      thumbColor={trigger.enabled ? c.ok : c.subtle}
                      trackColor={{ false: c.surface, true: c.okSoft }}
                    />
                  }
                />
                <View style={styles.actionRow}>
                  <Button size="sm" tone="secondary" label="Run now" icon="play" loading={busy === "run"} disabled={!online || Boolean(busy)} onPress={() => void runNow()} />
                  <Button size="sm" tone="secondary" label="Open chat" icon="chats" onPress={() => router.push(`/thread/${trigger.threadId}` as Href)} />
                  <Button
                    size="sm"
                    tone={confirmDelete ? "danger" : "ghost"}
                    label={confirmDelete ? "Delete?" : "Delete"}
                    loading={busy === "delete"}
                    disabled={!online || Boolean(busy)}
                    onPress={() => void remove()}
                  />
                </View>
              </View>
            ) : null}

            {(isNew || trigger) ? (
              <View style={styles.form}>
                <FilterStrip
                  value={kind}
                  onChange={setKind}
                  options={[
                    { value: "repeat", label: "Repeat" },
                    { value: "once", label: "Once" },
                    { value: "event", label: "Event" },
                  ]}
                  style={styles.noPad}
                />

                <Field
                  label="Name"
                  value={name}
                  onChangeText={setName}
                  maxLength={120}
                  placeholder={kind === "once" ? "Follow up with Alex" : kind === "event" ? "Merged PRs" : "Morning brief"}
                />
                <Field
                  label="What should Helm do?"
                  value={say}
                  onChangeText={setSay}
                  multiline
                  placeholder={kind === "event" ? "Optional — leave blank to let the event speak for itself" : "Summarize my calendar and open tasks."}
                />

                {kind === "repeat" ? (
                  <View style={styles.subGroup}>
                    <Text variant="meta" weight="medium" tone="muted">Days</Text>
                    <View style={styles.wrapRow}>
                      {pillToggle("Every day", !customCron && sameSet(days, ALL_DAYS), () => setPreset(ALL_DAYS))}
                      {pillToggle("Weekdays", !customCron && sameSet(days, WORKDAYS), () => setPreset(WORKDAYS))}
                      {pillToggle("Weekends", !customCron && sameSet(days, WEEKEND), () => setPreset(WEEKEND))}
                    </View>
                    <View style={styles.dayRow}>
                      {WEEKDAYS.map((day) => pillToggle(day.short, !customCron && days.includes(day.cron), () => toggleDay(day.cron), true))}
                    </View>
                    <Field
                      label="Time (24-hour, HH:MM)"
                      value={time}
                      onChangeText={updateTime}
                      placeholder="09:00"
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                    <Button size="sm" tone="ghost" style={styles.selfStart} label={showMore ? "Hide more" : "More"} onPress={() => setShowMore((open) => !open)} />
                    {showMore ? (
                      <View style={styles.subGroup}>
                        <Field label="Cron expression" value={cron} onChangeText={updateCron} placeholder="0 9 * * 1-5" autoCapitalize="none" autoCorrect={false} />
                        <Field label="Timezone" value={timezone} onChangeText={setTimezone} placeholder={defaultTz} autoCapitalize="none" autoCorrect={false} />
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {kind === "once" ? (
                  <View style={styles.subGroup}>
                    <Field label="Date (YYYY-MM-DD)" value={onceDate} onChangeText={setOnceDate} placeholder="2027-01-04" autoCapitalize="none" autoCorrect={false} />
                    <Field label="Time (24-hour, HH:MM)" value={onceTime} onChangeText={setOnceTime} placeholder="09:00" autoCapitalize="none" autoCorrect={false} />
                    <Button size="sm" tone="ghost" style={styles.selfStart} label={showMore ? "Hide more" : "More"} onPress={() => setShowMore((open) => !open)} />
                    {showMore ? (
                      <Field label="Timezone" value={timezone} onChangeText={setTimezone} placeholder={defaultTz} autoCapitalize="none" autoCorrect={false} />
                    ) : null}
                  </View>
                ) : null}

                {kind === "event" ? (
                  <View style={styles.subGroup}>
                    <Field label="Event" value={topic} onChangeText={setTopic} placeholder="github.pull_request.merged" autoCapitalize="none" autoCorrect={false} />
                    <View style={styles.wrapRow}>
                      {EVENT_SUGGESTIONS.map((item) => pillToggle(item.label, topic === item.topic, () => setTopic(item.topic)))}
                    </View>
                    <Field
                      label="Only from / leave out (optional)"
                      value={aboutText}
                      onChangeText={setAboutText}
                      placeholder="acme/*, !#random"
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </View>
                ) : null}

                <Row
                  title="Computer"
                  value={computerLabel}
                  inset={false}
                  leading={<Icon name="computer" size={17} color={c.subtle} />}
                  chevron={online}
                  disabled={!online}
                  onPress={() => setRunOnSheet(true)}
                />

                <Button
                  tone="primary"
                  fullWidth
                  label={isNew ? "Create schedule" : "Save changes"}
                  loading={busy === "save"}
                  disabled={!online || Boolean(busy)}
                  onPress={() => void save()}
                />
              </View>
            ) : null}

            {!isNew && runs ? (
              <Section title="Recent runs" detail={runs.length ? String(runs.length) : undefined}>
                {runs.length === 0 ? (
                  <View style={styles.gutterPad}>
                    <Text variant="meta" tone="muted">Has not run yet. Tap Run now to try it.</Text>
                  </View>
                ) : (
                  runs.map((run) => {
                    const cachedRoles = pod.cached("agents.list", {})?.roles;
                    const runRole = cachedRoles?.find((r) => r.id === run.agentId) ?? cachedRoles?.[0];
                    const status = runStatus(run, runRole?.modelConfig);
                    const computer = run.podId === NOBODY ? undefined : resolveMobilePodLabel(run.podId, podNamesById, pods);
                    return (
                      <Row
                        key={run.id}
                        title={status.label}
                        meta={formatWhen(run.dueAt ?? run.finishedAt ?? run.startedAt, tz)}
                        leading={<StatusDot tone={status.tone} size={8} />}
                        subtitle={[computer, status.detail].filter(Boolean).join(" · ") || undefined}
                      />
                    );
                  })
                )}
              </Section>
            ) : null}
          </View>
      </KeyboardAwareScrollView>

      <RunOnSheet visible={runOnSheet} value={runOn} noun="schedule" onPick={(next) => setRunOn(next ?? undefined)} onClose={() => setRunOnSheet(false)} />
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
  warnStrip: {
    marginHorizontal: space.gutter,
    padding: space.md,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  statusGroup: {
    gap: space.xs,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
    paddingHorizontal: space.gutter,
  },
  form: {
    paddingHorizontal: space.gutter,
    gap: space.md,
  },
  subGroup: {
    gap: space.sm,
  },
  wrapRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  dayRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  togglePill: {
    minHeight: 36,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  dayPill: {
    flexGrow: 1,
    flexBasis: "12%",
    minWidth: 38,
    paddingHorizontal: 4,
  },
  noPad: {
    paddingHorizontal: 0,
  },
  flex1: {
    flex: 1,
  },
  selfStart: {
    alignSelf: "flex-start",
  },
});
