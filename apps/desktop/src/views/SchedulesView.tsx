import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  AlertTriangle, ArrowUpRight, CalendarClock, Check, ChevronDown, Clock, Laptop, Pencil, Play, Plus, RefreshCw, RotateCcw, Search, Sparkles, Square, Trash2, X, Zap,
} from "lucide-react";
import {
  classifyAiFailure, isTerminalRunStatus, NOBODY, plainErrorMessage, type AgentRole, type AgentRun, type RunOn, type TriggerDraft, type TriggerInput, type TriggerView, type When,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { describeRunStatus } from "../components/chat";
import { ResizeHandle, useResizablePane } from "../components/ResizeHandle";
import { RunOnPicker } from "../components/RunOnPicker";
import { cx, Dot, EmptyState, Modal, Pill, Segmented, Spinner, Toggle, useAction, type Tone } from "../components/ui";
import { triggersApi, type TriggersApi } from "../lib/helm-client";
import { computerName } from "../lib/pod-config";
import { formatScheduleTime, localTimezone, runDuration, shortTime } from "../lib/presentation";
import { runPause, type RunPauseInfo } from "../lib/run-place";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

/** Days in display order (Monday first) paired with their cron day-of-week number (0 = Sunday). */
export const WEEKDAYS = [
  { cron: 1, short: "Mon", full: "Monday" },
  { cron: 2, short: "Tue", full: "Tuesday" },
  { cron: 3, short: "Wed", full: "Wednesday" },
  { cron: 4, short: "Thu", full: "Thursday" },
  { cron: 5, short: "Fri", full: "Friday" },
  { cron: 6, short: "Sat", full: "Saturday" },
  { cron: 0, short: "Sun", full: "Sunday" },
] as const;

const ALL_DAYS = [1, 2, 3, 4, 5, 6, 0];
const WORKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [6, 0];

const EVENT_SUGGESTIONS = [
  { topic: "slack.message", label: "Slack message" },
  { topic: "slack.mention", label: "Slack @helm" },
  { topic: "github.pull_request.merged", label: "PR merged" },
  { topic: "helm.run.failed", label: "Run failed" },
  { topic: "helm.task.blocked", label: "Task blocked" },
  { topic: "android.sms", label: "Android SMS" },
] as const;

/** Build a 5-field cron expression from chosen weekdays (0=Sun..6=Sat) and `"HH:MM"`. */
export function cronFromDaysAndTime(days: readonly number[], time: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  const hour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 9;
  const minute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0;
  const unique = [...new Set(days.map((d) => (d === 7 ? 0 : d)).filter((d) => d >= 0 && d <= 6))];
  const dow = !unique.length || unique.length === 7
    ? "*"
    : sameSet(unique, WORKDAYS) ? "1-5"
    : sameSet(unique, WEEKEND) ? "0,6"
    : unique.sort((a, b) => a - b).join(",");
  return `${minute} ${hour} * * ${dow}`;
}

function sameSet(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v) => b.includes(v));
}

const DAY_NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** Parse a simple daily/weekly 5-field cron (`M H * * DOW`) back into `{ days, time }`, or `undefined` if custom. */
export function parseDaysAndTimeFromCron(cron: string): { days: number[]; time: string } | undefined {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const [mStr, hStr, dom, mon, dow] = parts as [string, string, string, string, string];
  if (dom !== "*" || mon !== "*") return undefined;
  if (!/^\d{1,2}$/.test(mStr) || !/^\d{1,2}$/.test(hStr)) return undefined;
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
  if (!days.size) return undefined;
  return { days: [...days], time };
}

/** True when a one-time reminder is over (no next run, and either disabled or its time has passed). */
export function isPastTrigger(trigger: Pick<TriggerView, "enabled" | "when" | "next">, now = Date.now()): boolean {
  if (trigger.when.kind !== "once") return false;
  if (trigger.next) return false;
  const at = Date.parse(trigger.when.at);
  return !trigger.enabled || (Number.isFinite(at) && at <= now);
}

/** Human status badge for a trigger's turn (delegates to canonical `describeRunStatus`). */
export const triggerRunStatus = describeRunStatus;

function triggerTimezone(when: When): string | undefined {
  return when.kind === "event" ? undefined : when.timezone;
}

function defaultOnceDateTime(now = new Date()): { date: string; time: string } {
  const next = new Date(now.getTime() + 3_600_000);
  next.setMinutes(0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`,
    time: `${pad(next.getHours())}:${pad(next.getMinutes())}`,
  };
}

/** Format an ISO instant into `{ date: "YYYY-MM-DD", time: "HH:MM" }` in the given IANA timezone (falls back to local). */
export function splitIsoInTimezone(iso: string, timeZone?: string): { date: string; time: string } {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return defaultOnceDateTime();
  const make = (tz?: string) => new Intl.DateTimeFormat("en-CA", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    ...(tz ? { timeZone: tz } : {}),
  });
  let parts: Intl.DateTimeFormatPart[];
  try { parts = make(timeZone).formatToParts(parsed); } catch { parts = make().formatToParts(parsed); }
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${hour}:${get("minute")}` };
}

/** Convert wall-clock `date` ("YYYY-MM-DD") and `time` ("HH:MM") in `timeZone` to an ISO UTC timestamp. */
export function isoFromDateTimeInTimezone(date: string, time: string, timeZone?: string): string | undefined {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const tm = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!dm || !tm) return undefined;
  const year = Number(dm[1]), month = Number(dm[2]), day = Number(dm[3]), hour = Number(tm[1]), minute = Number(tm[2]);
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  if (!Number.isFinite(guessUtc)) return undefined;
  if (!timeZone) {
    const local = new Date(year, month - 1, day, hour, minute, 0, 0);
    return Number.isNaN(local.getTime()) ? undefined : local.toISOString();
  }
  const zonedMs = (ms: number): number | undefined => {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZone,
      }).formatToParts(new Date(ms));
      const num = (t: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === t)?.value ?? 0);
      return Date.UTC(num("year"), num("month") - 1, num("day"), num("hour") === 24 ? 0 : num("hour"), num("minute"), num("second"));
    } catch {
      return undefined;
    }
  };
  const first = zonedMs(guessUtc);
  if (first === undefined) {
    const local = new Date(`${date}T${time}`);
    return Number.isNaN(local.getTime()) ? undefined : local.toISOString();
  }
  // Two-pass fixed-point adjustment handles DST boundaries cleanly.
  let utc = guessUtc + (guessUtc - first);
  const second = zonedMs(utc);
  if (second !== undefined && second !== guessUtc) utc += guessUtc - second;
  return new Date(utc).toISOString();
}

function deriveName(name: string, say: string, kind: When["kind"], topic: string): string {
  const trimmed = name.trim();
  if (trimmed) return trimmed.slice(0, 120);
  const firstLine = say.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine) return firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine;
  if (kind === "event" && topic.trim()) return topic.trim().slice(0, 120);
  return "";
}

export interface SchedulesViewInitial {
  items?: TriggerView[];
  selectedId?: TriggerView["id"];
  runs?: AgentRun[];
  editing?: TriggerView | "new";
}

export interface ScheduleDisplayState {
  label: string;
  tone: Tone;
  waiting: boolean;
  computer?: string;
  since?: string;
}

/**
 * Canonical state badge for a schedule: `Waiting for <computer>`, `Failed`, `Off`, or `On`.
 * Never shows `On`/`Active`/`Working` when waiting on an offline computer or when the latest turn failed.
 */
export function scheduleDisplayState(
  item: TriggerView,
  opts: { past: boolean; pause?: RunPauseInfo; computerLabel?: string },
): ScheduleDisplayState {
  const { past, pause, computerLabel } = opts;
  if (pause) {
    return {
      label: pause.computer ? `Waiting for ${pause.computer}` : "Waiting",
      tone: "warn",
      waiting: true,
      computer: pause.computer,
      since: pause.since,
    };
  }
  if (item.waits) {
    const named = computerLabel ?? /^Waits for ([^,.\n]+)/.exec(item.waits)?.[1]?.trim();
    const isHub = named && /helm hub/i.test(named);
    return {
      label: named && !isHub ? `Waiting for ${named}` : "Waiting",
      tone: "warn",
      waiting: true,
      ...(named && !isHub ? { computer: named } : {}),
      since: item.lastRun?.dueAt ?? item.lastRun?.createdAt,
    };
  }
  if (past || !item.enabled) return { label: "Off", tone: "quiet", waiting: false };
  if (item.lastRun && (item.lastRun.status === "failed" || (item.lastRun.status === "skipped" && Boolean(item.lastRun.error)))) {
    return { label: "Failed", tone: "bad", waiting: false };
  }
  return { label: "On", tone: "ok", waiting: false };
}

/* ------------------------------ list item ------------------------------ */

function ScheduleListItem({ item, active, status, computerLabel, onSelect }: {
  item: TriggerView; active: boolean; status: ScheduleDisplayState; computerLabel?: string; onSelect: () => void;
}) {
  const tz = triggerTimezone(item.when);
  const nextLine = item.next ? formatScheduleTime(item.next, tz) : item.inWords;
  return <button type="button" onClick={onSelect} aria-current={active ? "true" : undefined} data-schedule-id={item.id}
    className={cx("group flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors", active ? "bg-active" : "hover:bg-hover")}>
    <span className={cx("mt-0.5 grid size-7 shrink-0 place-items-center rounded-md border border-line bg-surface", active ? "text-fg" : "text-fg-3")}>
      {item.when.kind === "event" ? <Zap size={13} strokeWidth={1.8} /> : <Clock size={13} strokeWidth={1.8} />}
    </span>
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-1.5">
        <Dot tone={status.tone} />
        <span className={cx("truncate text-sm font-medium", active ? "text-fg" : "text-fg-2 group-hover:text-fg")}>{item.name}</span>
      </span>
      <span className={cx("mt-0.5 block truncate text-xs", active ? "text-fg-2" : "text-fg-3")}>{item.say.trim() || item.inWords}</span>
      <span className="mt-1 flex flex-wrap items-center gap-1">
        <span className="truncate text-2xs text-fg-2 tnum">{nextLine}</span>
        {computerLabel && !status.waiting && <Pill className="h-[18px]">{computerLabel}</Pill>}
        {status.label !== "On" && <Pill className="h-[18px]" tone={status.tone}>{status.label}</Pill>}
      </span>
    </span>
  </button>;
}

/* ------------------------------ editor modal ------------------------------ */

export function ScheduleEditorModal({ trigger, draft, api, onClose, onSaved }: {
  trigger?: TriggerView; draft?: Partial<Pick<TriggerDraft, "name" | "when" | "say" | "runOn">>; api: TriggersApi; onClose: () => void; onSaved: (item: TriggerView) => void;
}) {
  const defaultTz = localTimezone() ?? "UTC";
  const seedWhen = trigger?.when ?? draft?.when;
  const initialKind: When["kind"] = seedWhen?.kind ?? "repeat";
  const parsedCron = seedWhen?.kind === "repeat" ? parseDaysAndTimeFromCron(seedWhen.cron) : undefined;
  const initialOnce = seedWhen?.kind === "once" ? splitIsoInTimezone(seedWhen.at, seedWhen.timezone) : defaultOnceDateTime();

  const [kind, setKind] = useState<When["kind"]>(initialKind);
  const [name, setName] = useState(trigger?.name ?? draft?.name ?? "");
  const [say, setSay] = useState(trigger?.say ?? draft?.say ?? "");
  const [days, setDays] = useState<number[]>(parsedCron?.days ?? [...WORKDAYS]);
  const [time, setTime] = useState(parsedCron?.time ?? "09:00");
  const [cron, setCron] = useState(seedWhen?.kind === "repeat" ? seedWhen.cron : cronFromDaysAndTime(WORKDAYS, "09:00"));
  const [customCron, setCustomCron] = useState(seedWhen?.kind === "repeat" && !parsedCron);
  const [onceDate, setOnceDate] = useState(initialOnce.date);
  const [onceTime, setOnceTime] = useState(initialOnce.time);
  const [timezone, setTimezone] = useState(seedWhen && seedWhen.kind !== "event" ? seedWhen.timezone : defaultTz);
  const [topic, setTopic] = useState(seedWhen?.kind === "event" ? seedWhen.topic : "slack.message");
  const [aboutText, setAboutText] = useState(seedWhen?.kind === "event" ? seedWhen.about.join(", ") : "");
  const [runOn, setRunOn] = useState<RunOn | undefined>(trigger?.runOn ?? draft?.runOn);
  const [error, setError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  const saving = useAction();

  useEffect(() => {
    const id = requestAnimationFrame(() => nameRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  const toggleDay = (day: number) => {
    const next = days.includes(day) ? days.filter((d) => d !== day) : [...days, day];
    setDays(next);
    setCustomCron(false);
    setCron(cronFromDaysAndTime(next, time));
  };
  const setDayPreset = (preset: readonly number[]) => {
    setDays([...preset]);
    setCustomCron(false);
    setCron(cronFromDaysAndTime(preset, time));
  };
  const updateTime = (nextTime: string) => {
    setTime(nextTime);
    setCustomCron(false);
    setCron(cronFromDaysAndTime(days, nextTime));
  };
  const updateCron = (nextCron: string) => {
    setCron(nextCron);
    const parsed = parseDaysAndTimeFromCron(nextCron);
    if (parsed) {
      setDays(parsed.days);
      setTime(parsed.time);
      setCustomCron(false);
    } else {
      setCustomCron(true);
    }
  };

  async function save() {
    setError("");
    const finalName = deriveName(name, say, kind, topic);
    if (!finalName) { setError("Add a name or what should be done."); return; }
    if (kind !== "event" && !say.trim()) { setError("Write what Helm should do."); return; }
    const tz = timezone.trim() || defaultTz;
    let when: When;
    if (kind === "repeat") {
      const expr = (customCron ? cron : cronFromDaysAndTime(days, time)).trim();
      if (!expr) { setError("Choose when this repeats."); return; }
      when = { kind: "repeat", cron: expr, timezone: tz };
    } else if (kind === "once") {
      if (!onceDate || !onceTime) { setError("Choose a date and time."); return; }
      const atIso = isoFromDateTimeInTimezone(onceDate, onceTime, tz);
      if (!atIso) { setError("Enter a valid date and time."); return; }
      when = { kind: "once", at: atIso, timezone: tz };
    } else {
      const cleanTopic = topic.trim();
      if (!cleanTopic) { setError("Choose which event starts this."); return; }
      const about = aboutText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      when = { kind: "event", topic: cleanTopic, about };
    }
    const input: TriggerInput = {
      ...(trigger ? { id: trigger.id } : {}),
      name: finalName,
      when,
      say: say.trim(),
      runOn: runOn ?? null,
    };
    try {
      const { item } = await api.save(input);
      onSaved(item);
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  const presetClass = (preset: readonly number[]) => cx(
    "rounded px-1.5 py-0.5 transition-colors",
    !customCron && sameSet(days, preset) ? "bg-active font-medium text-fg" : "text-fg-3 hover:bg-hover hover:text-fg",
  );

  return <Modal title={trigger ? "Edit schedule" : "New schedule"}
    description="Starts a turn in its chat when due." width={540} onClose={onClose}>
    <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void saving.run(save); }}>
      <div className="self-start">
        <Segmented label="Schedule type" value={kind} onChange={setKind} options={[
          { value: "repeat", label: "Repeat" },
          { value: "once", label: "Once" },
          { value: "event", label: "Event" },
        ]} />
      </div>

      <label className="label">Name
        <input ref={nameRef} className="field text-sm" aria-label="Name" autoFocus value={name} maxLength={120}
          placeholder={kind === "once" ? "Follow up with Alex" : kind === "event" ? "Merged PRs" : "Morning brief"}
          onChange={(e) => setName(e.target.value)} />
      </label>

      <label className="label">What should Helm do?
        <textarea className="field min-h-[84px] text-sm" aria-label="What should Helm do?" value={say} maxLength={16_000}
          placeholder={kind === "event" ? "Optional — leave blank to let the event speak for itself" : "Check my calendar and open tasks, then send a short summary."}
          onChange={(e) => setSay(e.target.value)} />
      </label>

      {kind === "repeat" && <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-fg-2">Days</span>
            <div className="ml-auto flex items-center gap-1 text-2xs">
              <button type="button" className={presetClass(ALL_DAYS)} onClick={() => setDayPreset(ALL_DAYS)}>Every day</button>
              <button type="button" className={presetClass(WORKDAYS)} onClick={() => setDayPreset(WORKDAYS)}>Weekdays</button>
              <button type="button" className={presetClass(WEEKEND)} onClick={() => setDayPreset(WEEKEND)}>Weekends</button>
            </div>
          </div>
          <div role="group" aria-label="Days of the week" className="grid grid-cols-7 gap-1">
            {WEEKDAYS.map((day) => {
              const pressed = !customCron && days.includes(day.cron);
              return <button key={day.cron} type="button" aria-label={day.full} aria-pressed={pressed} onClick={() => toggleDay(day.cron)}
                className={cx("h-8 rounded-lg border text-xs font-medium transition-colors",
                  pressed ? "border-line-2 bg-active text-fg" : "border-line bg-field text-fg-3 hover:bg-hover hover:text-fg-2")}>
                {day.short}
              </button>;
            })}
          </div>
        </div>

        <label className="label">Time
          <input className="field h-8 w-[140px] text-sm tnum" type="time" aria-label="Time" value={time}
            onChange={(e) => updateTime(e.target.value)} />
        </label>

        <details open={customCron} className="group rounded-lg border border-line bg-field/40 px-3 py-2">
          <summary className="flex cursor-default list-none items-center gap-1.5 text-xs font-medium text-fg-2 select-none hover:text-fg [&::-webkit-details-marker]:hidden">
            <ChevronDown size={12} className="-rotate-90 transition-transform group-open:rotate-0" /> More
          </summary>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="label">Cron expression
              <input className="field h-7 font-mono text-xs" aria-label="Cron expression" value={cron} spellCheck={false}
                placeholder="0 9 * * 1-5" onChange={(e) => updateCron(e.target.value)} />
              <span className="text-2xs font-normal text-fg-3">5 fields: minute, hour, day, month, weekday.</span>
            </label>
            <label className="label">Timezone
              <input className="field h-7 text-xs" aria-label="Timezone" value={timezone} spellCheck={false}
                placeholder={defaultTz} onChange={(e) => setTimezone(e.target.value)} />
            </label>
          </div>
        </details>
      </div>}

      {kind === "once" && <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <label className="label">Date
            <input className="field h-8 text-sm tnum" type="date" aria-label="Date" value={onceDate}
              onChange={(e) => setOnceDate(e.target.value)} />
          </label>
          <label className="label">Time
            <input className="field h-8 text-sm tnum" type="time" aria-label="Time" value={onceTime}
              onChange={(e) => setOnceTime(e.target.value)} />
          </label>
        </div>
        <details className="group rounded-lg border border-line bg-field/40 px-3 py-2">
          <summary className="flex cursor-default list-none items-center gap-1.5 text-xs font-medium text-fg-2 select-none hover:text-fg [&::-webkit-details-marker]:hidden">
            <ChevronDown size={12} className="-rotate-90 transition-transform group-open:rotate-0" /> More
          </summary>
          <div className="mt-3">
            <label className="label">Timezone
              <input className="field h-7 text-xs" aria-label="Timezone" value={timezone} spellCheck={false}
                placeholder={defaultTz} onChange={(e) => setTimezone(e.target.value)} />
            </label>
          </div>
        </details>
      </div>}

      {kind === "event" && <div className="flex flex-col gap-3">
        <label className="label">Event
          <input className="field h-8 font-mono text-xs" aria-label="Event" value={topic} spellCheck={false}
            placeholder="github.pull_request.merged" onChange={(e) => setTopic(e.target.value)} />
        </label>
        <div className="flex flex-wrap gap-1.5">
          {EVENT_SUGGESTIONS.map((item) => <button key={item.topic} type="button" onClick={() => setTopic(item.topic)}
            className={cx("pill transition-colors", topic === item.topic ? "bg-active text-fg" : "hover:bg-hover")}>
            {item.label}
          </button>)}
        </div>
        <label className="label">
          <span>Only from / leave out <span className="font-normal text-fg-3">(optional)</span></span>
          <input className="field h-8 font-mono text-xs" aria-label="Filter by source" value={aboutText} spellCheck={false}
            placeholder="acme/*, !#random" onChange={(e) => setAboutText(e.target.value)} />
          <span className="text-2xs font-normal text-fg-3">Comma-separated channels, repos or senders. Put ! in front to leave something out.</span>
        </label>
      </div>}

      <div className="flex items-center gap-3">
        <span className="text-xs font-medium text-fg-2">Computer</span>
        <RunOnPicker value={runOn} onPick={setRunOn} placement="down" noun="schedule" />
      </div>

      {error && <p role="alert" className="text-xs text-bad selectable">{error}</p>}

      <div className="flex justify-end gap-2 border-t border-line pt-4">
        <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={saving.busy}>
          {saving.busy && <Spinner size={12} className="text-primary-ink" />} {trigger ? "Save" : "Create"}
        </button>
      </div>
    </form>
  </Modal>;
}

/* ------------------------------ detail pane ------------------------------ */

function TurnRow({ run, modelConfig, computerLabel, timeZone, pause, onOpenChat, onTryAgain, onRunHere, onStop, busy }: {
  run: AgentRun; modelConfig?: Pick<AgentRole["modelConfig"], "provider" | "acpPreset" | "acpCommand" | "acpCwd">; computerLabel?: string; timeZone?: string; pause?: RunPauseInfo;
  onOpenChat: () => void; onTryAgain?: () => void; onRunHere?: () => void; onStop?: () => void; busy?: boolean;
}) {
  const status = triggerRunStatus(run, modelConfig);
  const terminal = isTerminalRunStatus(run.status);
  const whenIso = run.dueAt ?? run.finishedAt ?? run.startedAt ?? run.createdAt;
  const whenText = whenIso ? (run.dueAt ? formatScheduleTime(run.dueAt, timeZone) : shortTime(whenIso)) : "—";
  const badgeTone: Tone = pause ? "warn" : status.tone;
  const badgeLabel = pause ? (pause.computer ? `Waiting for ${pause.computer}` : "Waiting") : status.label;
  return <li data-schedule-turn={run.id} className="flex flex-col gap-1.5 border-b border-line px-4 py-2.5 last:border-0">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <Pill tone={badgeTone}>{badgeLabel}</Pill>
      {computerLabel && !pause?.computer && <span className="inline-flex items-center gap-1 text-xs text-fg-2"><Laptop size={11} className="text-fg-3" />{computerLabel}</span>}
      <span className="text-xs text-fg-3 tnum">
        {pause?.since && !pause.checking ? `since ${shortTime(pause.since)}` : whenText}
      </span>
      {!pause && run.startedAt && <span className="text-2xs text-fg-3 tnum">{runDuration(run)}</span>}
      <div className="ml-auto flex flex-wrap items-center gap-1">
        {pause && onRunHere && <button type="button" data-turn-run-here className="btn h-7 px-2.5 text-xs" disabled={busy} onClick={onRunHere}>
          Run it here instead
        </button>}
        {!terminal && onStop && <button type="button" data-turn-stop className="btn btn-ghost h-7 px-2.5 text-xs text-bad hover:bg-bad-soft" disabled={busy} onClick={onStop}>
          <Square size={9} fill="currentColor" /> Stop
        </button>}
        {terminal && onTryAgain && <button type="button" data-turn-try-again className="btn btn-ghost h-7 px-2.5 text-xs text-fg-2 hover:text-fg" disabled={busy} onClick={onTryAgain}>
          <RotateCcw size={11} /> Try again
        </button>}
        <button type="button" data-turn-open-chat className="btn btn-ghost h-7 px-2.5 text-xs text-fg-2 hover:text-fg" onClick={onOpenChat}>
          Open chat <ArrowUpRight size={11} />
        </button>
      </div>
    </div>
    {pause?.computer
      ? <p className="text-xs text-warn selectable">{pause.why}</p>
      : status.detail && <p className={cx("text-xs selectable", status.tone === "bad" ? "text-bad" : status.tone === "warn" ? "text-warn" : "text-fg-3")}>
          {run.status === "failed"
            ? (classifyAiFailure(status.detail)?.summary ?? (plainErrorMessage(status.detail) || status.detail))
            : status.detail}
        </p>}
  </li>;
}

/* ------------------------------ workspace ------------------------------ */

export function SchedulesWorkspace({ initial, api: apiOverride }: {
  initial?: SchedulesViewInitial;
  api?: TriggersApi;
}) {
  const state = useHelmStore(useShallow((s) => ({
    call: s.call, callSystem: s.callSystem, session: s.session, notify: s.notify, openThread: s.openThread,
    triggersRevision: s.triggersRevision, pods: s.pods, podNames: s.podNames, computers: s.computers,
    podConfig: s.podConfig, origin: s.origin, connectedPodId: s.connectedPodId,
    checkingRuns: s.checkingRuns, threads: s.threads, roles: s.roles, storeRuns: s.runs,
  })));
  const api = useMemo(() => apiOverride ?? triggersApi(state.callSystem), [apiOverride, state.callSystem]);

  const [items, setItems] = useState<TriggerView[] | undefined>(initial?.items);
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<TriggerView["id"] | undefined>(initial?.selectedId ?? initial?.items?.[0]?.id);
  const [runs, setRuns] = useState<AgentRun[] | undefined>(initial?.runs);
  const [runsLoading, setRunsLoading] = useState(false);
  const [editing, setEditing] = useState<TriggerView | "new" | { draft: Partial<Pick<TriggerDraft, "name" | "when" | "say" | "runOn">> } | undefined>(initial?.editing);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [showPast, setShowPast] = useState(false);
  const [quickPrompt, setQuickPrompt] = useState("");
  const [pendingDraft, setPendingDraft] = useState<TriggerDraft | undefined>();
  const [draftError, setDraftError] = useState("");
  const listPane = useResizablePane("schedules-list", { defaultSize: 300, min: 220, max: 440 });
  const header = useAction();
  const drafting = useAction();
  const confirming = useAction();
  const initialSelected = useRef(initial?.selectedId ?? initial?.items?.[0]?.id);
  const deleteBtnRef = useRef<HTMLButtonElement>(null);

  const loadList = useCallback(async (signal?: AbortSignal) => {
    const { items: loaded } = await api.list(signal);
    if (signal?.aborted) return;
    setItems(loaded);
    useHelmStore.setState({ triggers: loaded });
    setSelectedId((current) => current && loaded.some((item) => item.id === current) ? current : loaded[0]?.id);
    setLoadError("");
  }, [api]);

  const preloaded = !!initial?.items;
  useEffect(() => {
    if (preloaded && state.triggersRevision === 0) return;
    const controller = new AbortController();
    void loadList(controller.signal).catch((reason) => {
      if (!controller.signal.aborted) { setItems((prev) => prev ?? []); setLoadError(errorText(reason)); }
    });
    return () => controller.abort();
  }, [loadList, preloaded, state.session, state.triggersRevision]);

  const selected = items?.find((item) => item.id === selectedId);

  const loadRuns = useCallback(async (triggerId: TriggerView["id"], signal?: AbortSignal) => {
    setRunsLoading(true);
    try {
      const page = await state.call("runs.list", { triggerId, limit: 20 }, signal);
      if (!signal?.aborted) setRuns(page.items);
    } catch {
      if (!signal?.aborted) setRuns((prev) => prev ?? []);
    } finally {
      if (!signal?.aborted) setRunsLoading(false);
    }
  }, [state.call]);

  const hasInitialRuns = !!initial?.runs;
  useEffect(() => {
    if (!selectedId) { setRuns(undefined); return; }
    if (hasInitialRuns && selectedId === initialSelected.current) return;
    const controller = new AbortController();
    void loadRuns(selectedId, controller.signal);
    return () => controller.abort();
  }, [hasInitialRuns, loadRuns, selectedId]);

  useEffect(() => { setConfirmDelete(false); }, [selectedId]);

  const term = search.trim().toLowerCase();
  const filtered = (items ?? []).filter((item) =>
    !term || [item.name, item.say, item.inWords].some((field) => field.toLowerCase().includes(term)),
  );
  const now = Date.now();
  const currentItems = filtered.filter((item) => !isPastTrigger(item, now));
  const pastItems = filtered.filter((item) => isPastTrigger(item, now));

  const computerLabelFor = (podId?: string) => {
    if (!podId || podId === NOBODY) return undefined;
    if (podId === state.connectedPodId) return "This computer";
    const name = computerName(podId, state);
    return name === "This machine" ? "This computer" : name;
  };
  const runOnBadge = (runOn?: RunOn) => {
    if (!runOn) return undefined;
    const name = computerLabelFor(runOn.podId);
    return name ? `${name}${runOn.only ? "" : " first"}` : undefined;
  };

  const liveRunFor = (item: TriggerView, extraRuns?: readonly AgentRun[]): AgentRun | undefined => {
    const candidates = [
      ...(extraRuns ?? []),
      ...state.storeRuns.filter((r) => r.triggerId === item.id),
      ...(item.lastRun ? [item.lastRun] : []),
    ];
    return candidates.find((r) => !isTerminalRunStatus(r.status));
  };

  const statusFor = (item: TriggerView, past: boolean, extraRuns?: readonly AgentRun[]) => {
    const live = liveRunFor(item, extraRuns);
    const pause = live ? runPause(state, live) : undefined;
    const fallbackComputer = item.runOn?.podId ? computerLabelFor(item.runOn.podId) : undefined;
    return {
      liveRun: live,
      pause,
      status: scheduleDisplayState(item, { past, pause, computerLabel: fallbackComputer }),
    };
  };

  async function toggleEnabled(item: TriggerView, enabled: boolean) {
    const { item: updated } = await api.save({ id: item.id, enabled });
    setItems((prev) => prev?.map((entry) => entry.id === updated.id ? updated : entry));
    state.notify(enabled ? `Switched ${updated.name} on` : `Switched ${updated.name} off`);
  }

  async function updateRunOn(item: TriggerView, next: RunOn | undefined) {
    const { item: updated } = await api.save({ id: item.id, runOn: next ?? null });
    setItems((prev) => prev?.map((entry) => entry.id === updated.id ? updated : entry));
  }

  async function runNow(item: TriggerView) {
    const { threadId } = await api.runNow(item.id);
    state.notify(`Started ${item.name}`, { place: "chat", id: threadId });
    void loadRuns(item.id);
  }

  async function runHereInstead(run: AgentRun, trigger: TriggerView) {
    await state.callSystem("runs.continue_here", { runId: run.id });
    state.notify(`Running ${trigger.name} on this computer`);
    void loadRuns(trigger.id);
  }

  async function stopRun(run: AgentRun, trigger: TriggerView) {
    const { run: cancelled } = await state.call("runs.cancel", { runId: run.id });
    useHelmStore.setState((s) => ({ runs: upsert(s.runs, cancelled) }));
    setRuns((prev) => prev?.map((r) => (r.id === cancelled.id ? cancelled : r)));
    state.notify(`Stopped ${trigger.name}`);
  }

  async function remove(item: TriggerView) {
    setConfirmDelete(false);
    await api.delete(item.id);
    state.notify(`Deleted ${item.name}`);
    setItems((prev) => {
      const rest = prev?.filter((entry) => entry.id !== item.id);
      setSelectedId(rest?.[0]?.id);
      return rest;
    });
  }

  async function draftFromPrompt() {
    const text = quickPrompt.trim();
    if (!text) return;
    setDraftError("");
    setPendingDraft(undefined);
    try {
      const { draft } = await api.draft({ prompt: text, timezone: localTimezone() });
      setPendingDraft(draft);
    } catch (reason) {
      setDraftError(errorText(reason));
    }
  }

  async function confirmPendingDraft() {
    if (!pendingDraft) return;
    const { item: saved } = await api.save({
      name: pendingDraft.name,
      when: pendingDraft.when,
      say: pendingDraft.say,
      runOn: pendingDraft.runOn ?? null,
    });
    setPendingDraft(undefined);
    setQuickPrompt("");
    setDraftError("");
    setItems((prev) => {
      const list = prev ?? [];
      return list.some((entry) => entry.id === saved.id)
        ? list.map((entry) => entry.id === saved.id ? saved : entry)
        : [saved, ...list];
    });
    setSelectedId(saved.id);
    state.notify(`Created ${saved.name}`);
  }

  const displayedRuns = runs ?? (selected?.lastRun ? [selected.lastRun] : []);
  const selectedPast = selected ? isPastTrigger(selected, now) : false;
  const selectedTz = selected ? triggerTimezone(selected.when) : undefined;
  const selectedMeta = selected ? statusFor(selected, selectedPast, displayedRuns) : undefined;
  const isEmpty = Boolean(items && items.length === 0 && !loadError);

  return <div className="flex min-h-0 flex-1 flex-col" data-schedules-workspace>
    <div data-schedule-quick-bar className="shrink-0 border-b border-line bg-surface/60 px-4 py-3 md:px-5">
      <form
        className="mx-auto flex max-w-[960px] flex-wrap items-center gap-2"
        onSubmit={(event) => { event.preventDefault(); void drafting.run(draftFromPrompt); }}
      >
        <div className="relative min-w-[220px] flex-1">
          <Sparkles size={13} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-3" />
          <input
            type="text"
            aria-label="What should happen, and when?"
            placeholder="What should happen, and when?"
            value={quickPrompt}
            disabled={drafting.busy}
            onChange={(e) => { setQuickPrompt(e.target.value); if (draftError) setDraftError(""); }}
            className="field h-9 w-full pr-3 pl-8 text-sm"
          />
        </div>
        <button type="submit" className={cx("btn h-9 px-3 text-xs", quickPrompt.trim() && "btn-primary")} disabled={drafting.busy || !quickPrompt.trim()}>
          {drafting.busy ? <Spinner size={12} className="text-primary-ink" /> : <Sparkles size={12} />} Create
        </button>
        <button type="button" className="btn h-9 px-2.5 text-xs" aria-label="New schedule" title="Create a schedule by hand" onClick={() => setEditing("new")}>
          <Plus size={12} /> By hand
        </button>
      </form>

      {draftError && (
        <div role="alert" data-schedule-draft-error className="mx-auto mt-2 flex max-w-[960px] flex-wrap items-center gap-2 rounded-lg border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft px-3 py-2 text-xs text-fg">
          <AlertTriangle size={13} className="shrink-0 text-bad" />
          <span className="min-w-0 flex-1">{draftError}</span>
          <button type="button" className="btn h-6 px-2 text-xs" onClick={() => {
            setDraftError("");
            setEditing({ draft: { say: quickPrompt.trim() } });
          }}>Enter by hand</button>
          <button type="button" className="icon-btn size-6" aria-label="Dismiss" onClick={() => setDraftError("")}><X size={12} /></button>
        </div>
      )}

      {pendingDraft && (
        <div data-schedule-draft-confirm className="mx-auto mt-2.5 flex max-w-[960px] flex-col gap-2 rounded-xl border border-line-2 bg-raised px-4 py-3 shadow-card animate-fade-in sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-fg">{pendingDraft.name}</span>
              <Pill tone="info">{pendingDraft.inWords}</Pill>
              {pendingDraft.runOn && <Pill>{runOnBadge(pendingDraft.runOn)}</Pill>}
            </div>
            {pendingDraft.say && <p className="mt-1 line-clamp-2 text-xs text-fg-2">{pendingDraft.say}</p>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <button type="button" data-confirm-schedule-draft className="btn btn-primary h-7 px-3 text-xs" disabled={confirming.busy}
              onClick={() => void confirming.run(confirmPendingDraft)}>
              {confirming.busy ? <Spinner size={11} className="text-primary-ink" /> : <Check size={12} />} Confirm
            </button>
            <button type="button" className="btn h-7 px-2.5 text-xs" disabled={confirming.busy} onClick={() => {
              const draft = pendingDraft;
              setPendingDraft(undefined);
              setEditing({ draft });
            }}>Edit by hand</button>
            <button type="button" className="btn btn-ghost h-7 px-2 text-xs" disabled={confirming.busy} onClick={() => setPendingDraft(undefined)}>Cancel</button>
          </div>
        </div>
      )}
    </div>

    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
    {!isEmpty && <>
      <aside aria-label="Schedules"
        style={{ "--pane-w": `${listPane.size}px` } as CSSProperties}
        className="flex max-h-[240px] min-h-0 shrink-0 flex-col border-b border-line md:max-h-none md:w-[var(--pane-w)] md:border-r md:border-b-0">
        <div className="flex items-center gap-1.5 border-b border-line p-3">
          <label className="relative min-w-0 flex-1">
            <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-3" />
            <input className="field h-7 pl-7 text-sm" type="search" aria-label="Search schedules" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {!items ? <div className="grid h-24 place-items-center"><Spinner /></div>
            : filtered.length ? <div className="flex flex-col gap-0.5">
                {currentItems.map((item) => {
                  const meta = statusFor(item, false);
                  return <ScheduleListItem key={item.id} item={item} active={item.id === selectedId}
                    status={meta.status} computerLabel={runOnBadge(item.runOn)} onSelect={() => setSelectedId(item.id)} />;
                })}
                {pastItems.length > 0 && <div className="mt-2 border-t border-line pt-2" data-past-schedules>
                  <button type="button" aria-expanded={showPast || currentItems.length === 0}
                    onClick={() => setShowPast((open) => !open)}
                    className="flex w-full items-center gap-1.5 px-2 py-1 text-2xs font-medium tracking-wide text-fg-3 uppercase hover:text-fg-2">
                    <ChevronDown size={11} className={cx("transition-transform", !(showPast || currentItems.length === 0) && "-rotate-90")} />
                    Past <span className="ml-auto tnum">{pastItems.length}</span>
                  </button>
                  {(showPast || currentItems.length === 0) && <div className="mt-0.5 flex flex-col gap-0.5">
                    {pastItems.map((item) => {
                      const meta = statusFor(item, true);
                      return <ScheduleListItem key={item.id} item={item} active={item.id === selectedId}
                        status={meta.status} computerLabel={runOnBadge(item.runOn)} onSelect={() => setSelectedId(item.id)} />;
                    })}
                  </div>}
                </div>}
              </div>
            : <EmptyState compact icon={CalendarClock} title="No matches">Try another search.</EmptyState>}
        </div>
      </aside>

      <ResizeHandle orientation="vertical" edge="end" size={listPane.size} min={220} max={440} defaultSize={300}
        onResize={listPane.setSize} onReset={listPane.reset} onDraggingChange={listPane.setDragging}
        label="Resize schedules list" className="hidden md:block" />
    </>}

    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      {loadError && !items?.length ? <EmptyState icon={CalendarClock} title="Couldn’t load schedules">{loadError}</EmptyState>
        : !selected || !selectedMeta ? <EmptyState icon={CalendarClock} title="No schedules yet"
            action={<button type="button" className="btn btn-primary" onClick={() => setEditing("new")}><Plus size={12} /> New schedule</button>}>
            Describe what should happen above, or create a repeating check, reminder, or event rule by hand.
          </EmptyState>
        : <div className="mx-auto flex max-w-[820px] flex-col gap-4 px-4 py-4 md:px-6 md:py-5">
            <header className="flex flex-wrap items-start gap-3">
              <div className="min-w-[220px] flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="break-words text-lg font-semibold tracking-[-0.01em] text-fg">{selected.name}</h2>
                  <span data-schedule-status>
                    <Pill tone={selectedMeta.status.tone}>
                      {selectedMeta.status.label}
                    </Pill>
                  </span>
                </div>
                <p className="mt-1 text-sm text-fg-2">{selected.inWords}</p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {!selectedPast && <div className="mr-1 flex h-7 items-center">
                  <Toggle checked={selected.enabled} disabled={header.busy}
                    onChange={(enabled) => void header.run(() => toggleEnabled(selected, enabled))}
                    label={<span className="text-xs font-normal text-fg-2">{selected.enabled ? "On" : "Off"}</span>} />
                </div>}
                <button type="button" className={cx("btn h-7 px-2.5 text-xs", !quickPrompt.trim() && "btn-primary")} disabled={header.busy}
                  onClick={() => void header.run(() => runNow(selected))}>
                  {header.busy ? <Spinner size={11} className={!quickPrompt.trim() ? "text-primary-ink" : undefined} /> : <Play size={11} />} Run now
                </button>
                <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setEditing(selected)}>
                  <Pencil size={11} /> Edit
                </button>
                <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => state.openThread(selected.threadId)}>
                  Open chat <ArrowUpRight size={11} />
                </button>
                {confirmDelete
                  ? <button type="button" className="btn btn-danger h-7 px-2.5 text-xs" autoFocus disabled={header.busy}
                      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setConfirmDelete(false); requestAnimationFrame(() => deleteBtnRef.current?.focus()); } }}
                      onBlur={() => setConfirmDelete(false)} onClick={() => void header.run(() => remove(selected))}>
                      Delete?
                    </button>
                  : <button ref={deleteBtnRef} type="button" className="icon-btn size-7 hover:text-bad" aria-label={`Delete ${selected.name}`} title="Delete"
                      onClick={() => setConfirmDelete(true)}><Trash2 size={13} /></button>}
              </div>
            </header>

            {(selectedMeta.status.waiting || selected.waits) && <div role="status" data-schedule-waits
              className="flex flex-wrap items-center gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--c-warn)_35%,transparent)] bg-warn-soft px-4 py-3 text-sm text-fg">
              <AlertTriangle size={15} className="shrink-0 text-warn" />
              <span className="min-w-0 flex-1">
                {selectedMeta.pause?.computer
                  ? <>
                      {selectedMeta.pause.text} (offline)
                      {selectedMeta.pause.since && !selectedMeta.pause.checking && <span className="text-fg-2 tnum"> · since {shortTime(selectedMeta.pause.since)}</span>}
                    </>
                  : selected.waits ?? selectedMeta.pause?.text}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {(selectedMeta.liveRun || selected.say.trim()) && (
                  <button type="button" data-schedule-run-here className="btn h-7 px-2.5 text-xs" disabled={header.busy}
                    onClick={() => void header.run(() => selectedMeta.liveRun ? runHereInstead(selectedMeta.liveRun, selected) : runNow(selected))}>
                    Run it here instead
                  </button>
                )}
                {selectedMeta.liveRun && (
                  <button type="button" data-schedule-stop className="btn btn-danger h-7 px-2.5 text-xs" disabled={header.busy}
                    onClick={() => void header.run(() => stopRun(selectedMeta.liveRun!, selected))}>
                    <Square size={9} fill="currentColor" /> Stop
                  </button>
                )}
              </div>
            </div>}

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <section className="card flex flex-col gap-1.5 p-4">
                <h3 className="section-title">What it does</h3>
                <p className="break-words text-sm whitespace-pre-wrap text-fg selectable">
                  {selected.say.trim() || <span className="text-fg-3">Uses the incoming event.</span>}
                </p>
              </section>
              <section className="card flex flex-col gap-2.5 p-4">
                <h3 className="section-title">Schedule</h3>
                <dl className="flex flex-col gap-2 text-sm">
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="text-xs text-fg-3">Next run</dt>
                    <dd className="text-right font-medium text-fg tnum">
                      {selected.next ? formatScheduleTime(selected.next, selectedTz) : selectedPast ? "Done" : selected.when.kind === "event" ? "When it happens" : "Off"}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-xs text-fg-3">Computer</dt>
                    <dd>
                      {state.computers.length >= 2 || selected.runOn
                        ? <RunOnPicker value={selected.runOn} onPick={(next) => updateRunOn(selected, next)} placement="down" noun="schedule" />
                        : <span className="text-xs text-fg-2">Auto</span>}
                    </dd>
                  </div>
                </dl>
              </section>
            </div>

            <section className="card flex flex-col overflow-hidden">
              <header className="flex h-10 items-center gap-2 border-b border-line px-4">
                <Clock size={13} className="text-fg-3" />
                <h3 className="text-sm font-semibold text-fg">Recent turns</h3>
                <span className="text-2xs text-fg-3 tnum">{displayedRuns.length}</span>
                <button type="button" className="icon-btn ml-auto size-7" aria-label="Reload turns" disabled={runsLoading}
                  onClick={() => void loadRuns(selected.id)}>
                  {runsLoading ? <Spinner size={12} /> : <RefreshCw size={13} />}
                </button>
              </header>
              {runsLoading && !displayedRuns.length ? <div className="grid h-20 place-items-center"><Spinner /></div>
                : displayedRuns.length ? <ul>
                    {displayedRuns.map((run) => {
                      const pause = runPause(state, run);
                      const role = state.roles.find((r) => r.id === run.agentId);
                      return <TurnRow key={run.id} run={run} modelConfig={role?.modelConfig} timeZone={selectedTz}
                        computerLabel={computerLabelFor(run.podId)}
                        pause={pause}
                        busy={header.busy}
                        onOpenChat={() => state.openThread(run.threadId)}
                        onTryAgain={selected.say.trim() ? () => void header.run(() => runNow(selected)) : undefined}
                        onRunHere={pause ? () => void header.run(() => runHereInstead(run, selected)) : undefined}
                        onStop={!isTerminalRunStatus(run.status) ? () => void header.run(() => stopRun(run, selected)) : undefined} />;
                    })}
                  </ul>
                : <EmptyState compact icon={Clock} title="No turns yet">
                    Turns appear here once this schedule runs, or if one is missed.
                  </EmptyState>}
            </section>
          </div>}
    </div>
    </div>

    {editing && <ScheduleEditorModal
      trigger={editing === "new" || "draft" in editing ? undefined : editing}
      draft={typeof editing === "object" && "draft" in editing ? editing.draft : undefined}
      api={api}
      onClose={() => setEditing(undefined)}
      onSaved={(saved) => {
        setEditing(undefined);
        setItems((prev) => {
          const list = prev ?? [];
          return list.some((entry) => entry.id === saved.id)
            ? list.map((entry) => entry.id === saved.id ? saved : entry)
            : [saved, ...list];
        });
        setSelectedId(saved.id);
        state.notify(editing === "new" || (typeof editing === "object" && "draft" in editing) ? `Created ${saved.name}` : `Saved ${saved.name}`);
      }} />}
  </div>;
}
