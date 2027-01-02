import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, RefreshControl, ScrollView, Switch, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter, type Href } from "expo-router";
import {
  isTerminalRunStatus, NOBODY, type AgentRole, type AgentRun, type RunOn, type TriggerId, type TriggerInput, type TriggerView, type When,
} from "@helm/protocol";
import { RunOnSheet } from "../../src/components/ComposerSheets";
import { runStatusLabel } from "../../src/components/chat";
import {
  BackHeader, Banner, Button, Chip, EmptyState, Feedback, Field, Panel, SectionHeader, SegmentedControl, StatusDot, useUi, type Tone,
} from "../../src/components/ui";
import { errorText, useHelm, usePodNames } from "../../src/lib/helm";
import { localTimezone } from "../../src/lib/pod-client";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { useThemeColors } from "../../src/lib/theme";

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
): { label: string; tone: Tone; detail?: string } {
  const label = runStatusLabel(run, { modelConfig });
  if (!isTerminalRunStatus(run.status) && run.podId === NOBODY) {
    return { label: "Waiting", tone: "gold", detail: label };
  }
  switch (run.status) {
    case "completed": return { label, tone: "green", detail: run.summary };
    case "failed": return { label, tone: "red", detail: run.error?.trim() || "Stopped without a reason" };
    case "skipped": {
      if (run.error?.trim()) return { label, tone: "gold", detail: run.error.trim() };
      const summary = run.summary?.trim();
      return { label, tone: "neutral", detail: summary && summary.toLowerCase() !== "called off" ? summary : undefined };
    }
    case "cancelled": return { label, tone: "neutral" };
    case "waiting_input": return { label, tone: "gold" };
    case "running": return { label, tone: "accent" };
    case "queued": return { label, tone: "neutral" };
  }
}

export default function ScheduleScreen() {
  const router = useRouter();
  const s = useUi();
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
  const [error, setError] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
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
      setError(errorText(cause));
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
    setFeedback(undefined);
    const trimmedName = name.trim() || say.trim().split(/\r?\n/)[0]?.trim().slice(0, 60) || (kind === "event" ? topic.trim() : "");
    if (!trimmedName) { setFeedback({ text: "Add a name or what should be done.", error: true }); return; }
    if (kind !== "event" && !say.trim()) { setFeedback({ text: "Write what Helm should do.", error: true }); return; }
    const tz = timezone.trim() || defaultTz;
    let when: When;
    if (kind === "repeat") {
      const expr = (customCron ? cron : cronFromDaysAndTime(days, time)).trim();
      if (!expr) { setFeedback({ text: "Choose when this repeats.", error: true }); return; }
      when = { kind: "repeat", cron: expr, timezone: tz };
    } else if (kind === "once") {
      const parsed = new Date(`${onceDate}T${onceTime}`);
      if (!onceDate || !onceTime || Number.isNaN(parsed.getTime())) {
        setFeedback({ text: "Enter a valid date (YYYY-MM-DD) and time (HH:MM).", error: true });
        return;
      }
      when = { kind: "once", at: parsed.toISOString(), timezone: tz };
    } else {
      if (!topic.trim()) { setFeedback({ text: "Enter an event topic.", error: true }); return; }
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
      setFeedback({ text: isNew ? `Created ${item.name}` : `Saved ${item.name}` });
      if (isNew) router.replace(`/schedule/${item.id}` as Href);
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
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
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function runNow() {
    if (!trigger) return;
    setBusy("run");
    setFeedback(undefined);
    try {
      await pod.callSystem("triggers.runNow", { id: trigger.id });
      setFeedback({ text: `Started ${trigger.name}` });
      void load();
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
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
      setFeedback({ text: errorText(cause), error: true });
      setConfirmDelete(false);
    } finally {
      setBusy(undefined);
    }
  }

  const computerLabel = runOn
    ? `${resolveMobilePodLabel(runOn.podId, podNamesById, pods) ?? runOn.podId}${runOn.only ? "" : " (first)"}`
    : "Auto";
  const tz = trigger && trigger.when.kind !== "event" ? trigger.when.timezone : timezone;

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader
        title={isNew ? "New schedule" : (trigger?.name ?? "Schedule")}
        subtitle={trigger ? (trigger.next ? `Next: ${formatWhen(trigger.next, tz)}` : trigger.inWords) : undefined}
        right={!isNew ? <Button size="sm" tone="ghost" label="↻" accessibilityLabel="Refresh" loading={refreshing} onPress={() => void refresh()} /> : undefined}
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}
          refreshControl={!isNew ? <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} /> : undefined}
        >
          {!connection.url ? <EmptyState title="No pod paired" body="Pair a pod on the Device tab to manage schedules." />
            : !online ? <Banner tone="gold" title="Pod offline" body="Schedules load and save when your pod reconnects." /> : null}
          {error ? <Banner tone="red" title="Couldn't load schedule" body={error} /> : null}
          {loading && !trigger && online ? <View style={s.row}><ActivityIndicator color={c.muted} /><Text style={s.muted}>Loading…</Text></View> : null}
          <Feedback {...feedback} />

          {trigger?.waits ? <Banner tone="gold" title="Waiting" body={trigger.waits} /> : null}

          {trigger ? (
            <Panel>
              <View style={s.spread}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={s.label}>{trigger.enabled ? "Active" : "Paused"}</Text>
                  <Text style={s.muted}>{trigger.next ? `Next: ${formatWhen(trigger.next, tz)}` : trigger.inWords}</Text>
                </View>
                <Switch
                  accessibilityLabel="Enabled" value={trigger.enabled} disabled={busy === "toggle" || !online}
                  onValueChange={(enabled) => void toggleEnabled(enabled)}
                  thumbColor={trigger.enabled ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }}
                />
              </View>
              <View style={s.actions}>
                <Button size="sm" tone="primary" label="Run now" loading={busy === "run"} disabled={!online || Boolean(busy)} onPress={() => void runNow()} />
                <Button size="sm" label="Open chat" onPress={() => router.push(`/thread/${trigger.threadId}` as Href)} />
                <Button size="sm" tone={confirmDelete ? "danger" : "ghost"} label={confirmDelete ? "Delete?" : "Delete"}
                  loading={busy === "delete"} disabled={!online || Boolean(busy)} onPress={() => void remove()} />
              </View>
            </Panel>
          ) : null}

          {(isNew || trigger) ? (
            <Panel>
              <SegmentedControl
                value={kind}
                onChange={setKind}
                options={[
                  { value: "repeat", label: "Repeat" },
                  { value: "once", label: "Once" },
                  { value: "event", label: "Event" },
                ]}
              />

              <Field label="Name" value={name} onChangeText={setName} maxLength={120}
                placeholder={kind === "once" ? "Follow up with Alex" : kind === "event" ? "Merged PRs" : "Morning brief"} />
              <Field label="What should Helm do?" value={say} onChangeText={setSay} multiline style={{ minHeight: 88, textAlignVertical: "top" }}
                placeholder={kind === "event" ? "Optional — leave blank to let the event speak for itself" : "Summarize my calendar and open tasks."} />

              {kind === "repeat" ? (
                <View style={{ gap: 10 }}>
                  <View style={s.spread}>
                    <Text style={s.label}>Days</Text>
                    <View style={s.actions}>
                      <Chip label="Every day" selected={!customCron && sameSet(days, ALL_DAYS)} onPress={() => setPreset(ALL_DAYS)} />
                      <Chip label="Weekdays" selected={!customCron && sameSet(days, WORKDAYS)} onPress={() => setPreset(WORKDAYS)} />
                      <Chip label="Weekends" selected={!customCron && sameSet(days, WEEKEND)} onPress={() => setPreset(WEEKEND)} />
                    </View>
                  </View>
                  <View style={s.actions}>
                    {WEEKDAYS.map((day) => (
                      <Chip key={day.cron} label={day.short} selected={!customCron && days.includes(day.cron)} onPress={() => toggleDay(day.cron)} />
                    ))}
                  </View>
                  <Field label="Time (24-hour, HH:MM)" value={time} onChangeText={updateTime} placeholder="09:00" autoCapitalize="none" autoCorrect={false} />
                  <Button size="sm" tone="ghost" label={showMore ? "Hide more" : "More"} onPress={() => setShowMore((open) => !open)} />
                  {showMore ? (
                    <View style={{ gap: 10 }}>
                      <Field label="Cron expression" value={cron} onChangeText={updateCron} placeholder="0 9 * * 1-5" autoCapitalize="none" autoCorrect={false} />
                      <Field label="Timezone" value={timezone} onChangeText={setTimezone} placeholder={defaultTz} autoCapitalize="none" autoCorrect={false} />
                    </View>
                  ) : null}
                </View>
              ) : null}

              {kind === "once" ? (
                <View style={{ gap: 10 }}>
                  <Field label="Date (YYYY-MM-DD)" value={onceDate} onChangeText={setOnceDate} placeholder="2027-01-04" autoCapitalize="none" autoCorrect={false} />
                  <Field label="Time (24-hour, HH:MM)" value={onceTime} onChangeText={setOnceTime} placeholder="09:00" autoCapitalize="none" autoCorrect={false} />
                  <Button size="sm" tone="ghost" label={showMore ? "Hide more" : "More"} onPress={() => setShowMore((open) => !open)} />
                  {showMore ? <Field label="Timezone" value={timezone} onChangeText={setTimezone} placeholder={defaultTz} autoCapitalize="none" autoCorrect={false} /> : null}
                </View>
              ) : null}

              {kind === "event" ? (
                <View style={{ gap: 10 }}>
                  <Field label="Event" value={topic} onChangeText={setTopic} placeholder="github.pull_request.merged" autoCapitalize="none" autoCorrect={false} />
                  <View style={s.actions}>
                    {EVENT_SUGGESTIONS.map((item) => (
                      <Chip key={item.topic} label={item.label} selected={topic === item.topic} onPress={() => setTopic(item.topic)} />
                    ))}
                  </View>
                  <Field label="Only from / leave out (optional)" value={aboutText} onChangeText={setAboutText}
                    placeholder="acme/*, !#random" autoCapitalize="none" autoCorrect={false} />
                </View>
              ) : null}

              <View style={s.spread}>
                <Text style={s.label}>Computer</Text>
                <Chip label={computerLabel} disabled={!online} onPress={() => setRunOnSheet(true)} />
              </View>

              <Button tone="primary" label={isNew ? "Create schedule" : "Save changes"} loading={busy === "save"} disabled={!online || Boolean(busy)} onPress={() => void save()} />
            </Panel>
          ) : null}

          {!isNew && runs ? (
            <>
              <SectionHeader title="Recent turns" detail={runs.length ? String(runs.length) : undefined} />
              {runs.length === 0 ? (
                <Panel><Text style={s.muted}>No turns yet. Tap Run now to try it.</Text></Panel>
              ) : runs.map((run) => {
                const cachedRoles = pod.cached("agents.list", {})?.roles;
                const runRole = cachedRoles?.find((r) => r.id === run.agentId) ?? cachedRoles?.[0];
                const status = runStatus(run, runRole?.modelConfig);
                const computer = run.podId === NOBODY ? undefined : resolveMobilePodLabel(run.podId, podNamesById, pods);
                return (
                  <View key={run.id} style={[s.panel, { padding: 12, gap: 6 }]}>
                    <View style={s.spread}>
                      <View style={[s.row, { flexShrink: 1 }]}>
                        <StatusDot tone={status.tone} />
                        <Chip label={status.label} tone={status.tone} selected />
                        {computer ? <Text style={s.muted} numberOfLines={1}>{computer}</Text> : null}
                      </View>
                      <Text style={s.muted}>{formatWhen(run.dueAt ?? run.finishedAt ?? run.startedAt, tz)}</Text>
                    </View>
                    {status.detail ? <Text style={status.tone === "red" ? s.error : s.muted}>{status.detail}</Text> : null}
                  </View>
                );
              })}
            </>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      <RunOnSheet visible={runOnSheet} value={runOn} noun="schedule" onPick={(next) => setRunOn(next ?? undefined)} onClose={() => setRunOnSheet(false)} />
    </SafeAreaView>
  );
}
