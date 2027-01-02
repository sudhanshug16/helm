import { z } from "zod";
import { globMatch, Timestamp } from "./common";

/** When a trigger starts: again and again, once, or whenever something happens. */
export const When = z.discriminatedUnion("kind", [
  /** `cron`: 5 fields, read in `timezone`. */
  z.object({ kind: z.literal("repeat"), cron: z.string(), timezone: z.string() }),
  z.object({ kind: z.literal("once"), at: Timestamp, timezone: z.string() }),
  /** `topic`: a glob as in `topicMatches`. `about`: globs over what it is about (a repository, a channel, a sender); one that begins with "!" excludes. */
  z.object({ kind: z.literal("event"), topic: z.string().min(1), about: z.array(z.string().min(1)).default([]) }),
]);
export type When = z.infer<typeof When>;

/** A due time is done up to this late. After that it was missed. */
export const LATE_MS = 2 * 3_600_000;

/** The fewest minutes between two due times of a repeat. */
const SHORTEST = 5;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** 29 February is at most this many days away. */
const FAR = 8 * 366;

/** Why this can not be saved, as a sentence for the owner. */
export function checkWhen(when: When, now: Date): string | undefined {
  if (when.kind === "event") return undefined;
  try {
    offsetAt(now.getTime(), when.timezone);
  } catch {
    return `There is no time zone "${when.timezone}". One is called "Europe/Berlin", for example.`;
  }
  if (when.kind === "once") return Date.parse(when.at) > now.getTime() ? undefined : "This time is over already.";
  let times: number[];
  try {
    times = timesOfDay(parseCron(when.cron));
  } catch (e) {
    return `"${when.cron}" is not a time that repeats: ${(e as Error).message}.`;
  }
  if (times.some((time, i) => (times[i + 1] ?? times[0]! + 24 * 60) - time < SHORTEST)) return `Every ${SHORTEST} minutes is the most often.`;
  if (!nextDue(when, now)) return "This date never comes.";
  return undefined;
}

/**
 * Due times after `after`, up to and including `until`; of more than `max` the newest. Empty for events. Like `nextDue`
 * it throws when this computer does not know the time zone, which another one may have saved.
 */
export function dueBetween(when: When, after: Date, until: Date, max = 1000): Date[] {
  const [from, to] = [after.getTime(), until.getTime()];
  const due = new Set<number>();
  if (when.kind === "once") due.add(Date.parse(when.at));
  if (when.kind === "repeat") {
    const cron = parseCron(when.cron);
    // Backwards, so that a long time ends at `max`. The days around both ends, for the zone may be ahead or behind.
    for (let day = dayOf(to) + DAY; day >= dayOf(from) - DAY && due.size < max; day -= DAY) {
      for (const time of dueOn(cron, day, when.timezone)) if (time > from && time <= to) due.add(time);
    }
  }
  return [...due].filter((time) => time > from && time <= to).sort((a, b) => a - b).slice(-max).map((time) => new Date(time));
}

export function nextDue(when: When, after: Date): Date | undefined {
  const from = after.getTime();
  if (when.kind === "once") return Date.parse(when.at) > from ? new Date(when.at) : undefined;
  if (when.kind === "event") return undefined;
  const cron = parseCron(when.cron);
  for (let day = dayOf(from) - DAY; day <= from + FAR * DAY; day += DAY) {
    const time = dueOn(cron, day, when.timezone).find((t) => t > from);
    if (time !== undefined) return new Date(time);
  }
  return undefined;
}

const EVENT_TOPIC_WORDS: Record<string, string> = {
  "slack.*": "a Slack message arrives",
  "slack.**": "a Slack message arrives",
  "slack.message": "a Slack message arrives",
  "slack.mention": "@helm is mentioned on Slack",
  "github.pull_request.merged": "a pull request is merged",
  "github.pull_request.opened": "a pull request is opened",
  "github.*": "a GitHub event arrives",
  "github.**": "a GitHub event arrives",
  "helm.run.failed": "a turn fails",
  "helm.task.blocked": "a task is blocked",
  "helm.task.in_review": "a task is ready for review",
  "helm.task.overdue": "a task is overdue",
  "helm.computer.offline": "a computer goes offline",
  "android.sms": "a text message arrives",
  "android.notification": "a phone notification arrives",
};

function eventTopicInWords(topic: string): string {
  const exact = EVENT_TOPIC_WORDS[topic.trim().toLowerCase()];
  if (exact) return exact;
  const cleaned = topic.trim().replace(/\.\*+$/, "").replace(/[._]+/g, " ").trim();
  return `${cleaned || topic} arrives`;
}

/**
 * "Weekdays at 9:00 (Kolkata)", "Once, Sat 2 January 2027 at 17:00 (Berlin)", "When a pull request is merged from
 * acme/*". Never throws.
 */
export function whenInWords(when: When): string {
  if (when.kind === "event") {
    const from = when.about.filter((glob) => !glob.startsWith("!"));
    const not = when.about.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
    return `When ${eventTopicInWords(when.topic)}${from.length ? ` from ${listed(from, "or")}` : ""}${not.length ? `${from.length ? "," : ""} except ${listed(not, "or")}` : ""}`;
  }
  if (when.kind === "once") {
    const { day, year, time, zone } = local(new Date(when.at), when.timezone);
    return `Once, ${day} ${year} at ${time} (${zone})`;
  }
  let words: string | undefined;
  try {
    words = repeatInWords(parseCron(when.cron));
  } catch { /* As it is written. */ }
  return `${words ?? `Cron ${when.cron}`} (${zoneName(when.timezone)})`;
}

/** "Mon 28 December, 9:00" */
export function momentInWords(at: Date, timezone: string): string {
  const { day, time } = local(at, timezone);
  return `${day}, ${time}`;
}

/** Whether the event is one that `when` waits for: by its topic, and by one of the globs in `about`, if there is one that includes. */
export function matchesEvent(when: When, event: { topic: string; about: string }): boolean {
  if (when.kind !== "event" || !topicMatches(when.topic, event.topic)) return false;
  const excluded = when.about.filter((glob) => glob.startsWith("!"));
  const included = when.about.filter((glob) => !glob.startsWith("!"));
  return !excluded.some((glob) => globMatch(glob.slice(1), event.about)) && (!included.length || included.some((glob) => globMatch(glob, event.about)));
}

/**
 * Glob over dotted/slash-delimited topics (`/` and `.` are equivalent so URL-style
 * `acme/courier.deactivated` matches `acme.courier.deactivated`):
 * `*` matches one segment (or part of one, e.g. `pull_*`), `**` matches zero or more segments.
 */
export function topicMatches(pattern: string, topic: string): boolean {
  const p = pattern.trim().replaceAll("/", ".").replace(/^\.+|\.+$/g, "").split(".").filter(Boolean);
  const t = topic.trim().replaceAll("/", ".").replace(/^\.+|\.+$/g, "").split(".").filter(Boolean);
  const seg = (pat: string, s: string) => {
    if (pat === "*") return s.length > 0;
    if (!pat.includes("*")) return pat === s;
    const re = new RegExp(`^${pat.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^.]*")}$`);
    return re.test(s);
  };
  const match = (i: number, j: number): boolean => {
    if (i === p.length) return j === t.length;
    if (p[i] === "**") {
      for (let k = j; k <= t.length; k++) if (match(i + 1, k)) return true;
      return false;
    }
    return j < t.length && seg(p[i] as string, t[j] as string) && match(i + 1, j + 1);
  };
  return match(0, 0);
}

/* ------------------------------------------------------------------------ */
/* 5-field cron expressions                                                 */
/* ------------------------------------------------------------------------ */

interface CronFields {
  minute: number[];
  hour: number[];
  dom: number[];
  month: number[];
  dow: number[];
  /** When both are named, a day that fits one of them is enough. A field that begins with `*` names no day. */
  domNamed: boolean;
  dowNamed: boolean;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The values of one field, in order. `names`: of the values from `min` on. */
function parseField(field: string, min: number, max: number, names: string[] = []): number[] {
  const out = new Set<number>();
  const value = (text: string): number => {
    const name = names.findIndex((n) => n.slice(0, 3).toLowerCase() === text.toLowerCase());
    const n = name >= 0 ? name + min : /^\d+$/.test(text) ? Number(text) : NaN;
    if (!(n >= min && n <= max)) throw new Error(`"${text}" does not fit there`);
    return n;
  };
  for (const part of field.split(",")) {
    const [, from, to, every] = /^([^-/]+)(?:-([^-/]+))?(?:\/(\d+))?$/.exec(part) ?? [];
    if (!from || (from === "*" && to) || every === "0") throw new Error(`"${part}" can not be read`);
    const low = from === "*" ? min : value(from);
    let high = from === "*" || (every && !to) ? max : value(to ?? from);
    // Until Sunday, which is 0 and 7.
    if (names === WEEKDAYS && low > 0 && high === 0) high = 7;
    if (low > high) throw new Error(`"${part}" ends before it begins`);
    for (let n = low; n <= high; n += Number(every ?? 1)) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

function parseCron(text: string): CronFields {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("it needs 5 fields");
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  return {
    minute: parseField(minute, 0, 59),
    hour: parseField(hour, 0, 23),
    dom: parseField(dom, 1, 31),
    month: parseField(month, 1, 12, MONTHS),
    dow: [...new Set(parseField(dow, 0, 7, WEEKDAYS).map((day) => day % 7))].sort(),
    domNamed: !dom.startsWith("*"),
    dowNamed: !dow.startsWith("*"),
  };
}

/** In minutes since midnight. */
const timesOfDay = (c: CronFields): number[] => c.hour.flatMap((hour) => c.minute.map((minute) => hour * 60 + minute));

/** Midnight of the day, in UTC. */
const dayOf = (time: number): number => Math.floor(time / DAY) * DAY;

/**
 * The due times on one day of the calendar, in order. `day` is its midnight as if the zone were UTC. Where the clock is
 * put forward, a time that does not exist is due right after the gap. Where it is put back, a time that comes twice is due
 * the first time. What repeats in every hour goes on as if nobody touched the clock.
 */
function dueOn(c: CronFields, day: number, timezone: string): number[] {
  const date = new Date(day);
  const [dom, dow] = [c.dom.includes(date.getUTCDate()), c.dow.includes(date.getUTCDay())];
  if (!c.month.includes(date.getUTCMonth() + 1) || !(c.domNamed && c.dowNamed ? dom || dow : dom && dow)) return [];
  // No zone is a whole day away from UTC: the one is before every time of this day, the other one after.
  const before = offsetAt(day - DAY, timezone);
  const after = offsetAt(day + 2 * DAY, timezone);
  const times = timesOfDay(c).map((time) => day + time * MINUTE);
  if (before === after) return times.map((time) => time - before);
  const due = times.flatMap((time) => {
    const real = [before, after].map((offset) => ({ at: time - offset, offset })).filter(({ at, offset }) => offsetAt(at, timezone) === offset).map(({ at }) => at);
    if (c.hour.length === 24) return real;
    return real[0] ?? changeBetween(day - DAY, day + 2 * DAY, timezone);
  });
  return [...new Set(due)].sort((a, b) => a - b);
}

/** When the zone changes its clock between the two. */
function changeBetween(low: number, high: number, timezone: string): number {
  const before = offsetAt(low, timezone);
  while (high - low > MINUTE) {
    const middle = Math.floor((low + high) / 2 / MINUTE) * MINUTE;
    if (offsetAt(middle, timezone) === before) low = middle;
    else high = middle;
  }
  return high;
}

const formats = new Map<string, Intl.DateTimeFormat>();

/** How far the zone is ahead of UTC then. Throws when there is no such zone. */
function offsetAt(time: number, timezone: string): number {
  let format = formats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    formats.set(timezone, format);
  }
  const part = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year!, part.month! - 1, part.day, part.hour, part.minute, part.second) - Math.floor(time / 1000) * 1000;
}

/* ------------------------------------------------------------------------ */
/* In words                                                                 */
/* ------------------------------------------------------------------------ */

const listed = (items: string[], word = "and"): string => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}`);
const clockTime = (minutes: number): string => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
/** "Kolkata" */
const zoneName = (timezone: string): string => timezone.split("/").at(-1)!.replaceAll("_", " ");
const capital = (text: string): string => text[0]!.toUpperCase() + text.slice(1);
const ordinal = (n: number): string => `${n}${(n % 100 > 10 && n % 100 < 14) ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;

function local(at: Date, timezone: string): { day: string; year: number; time: string; zone: string } {
  let offset = 0;
  let zone = "UTC";
  try {
    offset = offsetAt(at.getTime(), timezone);
    zone = zoneName(timezone);
  } catch { /* A zone that this computer does not know: in UTC, and it says so. */ }
  const date = new Date(at.getTime() + offset);
  return {
    day: `${WEEKDAYS[date.getUTCDay()]!.slice(0, 3)} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`, year: date.getUTCFullYear(),
    time: clockTime(date.getUTCHours() * 60 + date.getUTCMinutes()), zone,
  };
}

/** Undefined when words would be harder to read than the cron text. */
function repeatInWords(c: CronFields): string | undefined {
  const days = daysInWords(c);
  if (!days) return undefined;
  const times = timesOfDay(c);
  const [first, last] = [times[0]!, times.at(-1)!];
  const step = times.length > 2 ? times[1]! - first : 0;
  const even = step > 0 && times.every((time, i) => time === first + i * step);
  const allDay = even && last + step === first + 24 * 60;
  if (!allDay && times.length <= 4) return `${capital(days)} at ${listed(times.map(clockTime))}`;
  if (!even) return undefined;
  const every = step % 60 ? `Every ${step} minutes` : step === 60 ? "Every hour" : `Every ${step / 60} hours`;
  const which = !allDay ? ` from ${clockTime(first)} to ${clockTime(last)}` : step < 60 || !first ? "" : step === 60 ? ` at ${clockTime(first).slice(1)}` : ` from ${clockTime(first)} on`;
  return `${every}${which}${days === "every day" ? "" : `, ${days}`}`;
}

function daysInWords({ dom, month, dow, domNamed, dowNamed }: CronFields): string | undefined {
  const [someDates, someWeekdays, someMonths] = [dom.length < 31, dow.length < 7, month.length < 12];
  // "*/2" leaves days out, though it names none.
  if ((someDates && !domNamed) || (someWeekdays && !dowNamed) || (someDates && dom.length > 5) || (domNamed && dowNamed && !(someDates && someWeekdays))) return undefined;
  const months = listed(month.map((m) => MONTHS[m - 1]!));
  const names = [...dow].sort((a, b) => (a + 6) % 7 - (b + 6) % 7).map((day) => `${WEEKDAYS[day]}s`);
  const named = dow.join("") === "12345" ? "weekdays" : dow.join("") === "06" ? "weekends" : listed(names);
  const weekdays = `${someWeekdays ? named : "every day"}${someMonths ? ` in ${months}` : ""}`;
  if (!someDates) return weekdays;
  const dates = `on the ${listed(dom.map(ordinal))} of ${someMonths ? months : "every month"}`;
  return someWeekdays ? `${dates} and on ${weekdays}` : dates;
}
