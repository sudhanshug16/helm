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

/** Why this can not be saved, as a sentence for the owner. */
export function checkWhen(_when: When, _now: Date): string | undefined {
  return undefined;
}

/** Due times after `after`, up to and including `until`; of more than `max` the newest. Empty for events. */
export function dueBetween(_when: When, _after: Date, _until: Date, _max = 1000): Date[] {
  return [];
}

export function nextDue(_when: When, _after: Date): Date | undefined {
  return undefined;
}

/** "Weekdays at 9:00 (Kolkata)", "Once, Sat 2 January 2027 at 17:00 (Berlin)", "When github.pull_request.merged comes from acme/*" */
export function whenInWords(when: When): string {
  return JSON.stringify(when);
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
 * `noscrubs/scrubber.deactivated` matches `noscrubs.scrubber.deactivated`):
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
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

const NICKNAMES: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function parseField(src: string, min: number, max: number, names?: string[]): Set<number> {
  const out = new Set<number>();
  const val = (s: string): number => {
    const idx = names?.indexOf(s.toLowerCase()) ?? -1;
    const n = idx >= 0 ? idx + (min === 1 ? 1 : 0) : Number(s);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`cron value out of range: ${s}`);
    return n;
  };
  for (const part of src.split(",")) {
    const [range, stepStr] = part.split("/");
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) throw new Error(`invalid cron step: ${part}`);
    let lo: number;
    let hi: number;
    if (range === "*" || range === undefined) {
      lo = min;
      hi = max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-");
      lo = val(a as string);
      hi = val(b as string);
    } else {
      lo = val(range);
      hi = stepStr === undefined ? lo : max;
    }
    if (lo > hi) throw new Error(`invalid cron range: ${part}`);
    for (let i = lo; i <= hi; i += step) out.add(i);
  }
  return out;
}

export function parseCron(expr: string): CronFields {
  const parts = (NICKNAMES[expr.trim()] ?? expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron needs 5 fields: "${expr}"`);
  const [m, h, dom, mon, dow] = parts as [string, string, string, string, string];
  const dowSet = parseField(dow, 0, 7, DAYS);
  if (dowSet.has(7)) {
    dowSet.delete(7);
    dowSet.add(0);
  }
  return {
    minute: parseField(m, 0, 59),
    hour: parseField(h, 0, 23),
    dom: parseField(dom, 1, 31),
    month: parseField(mon, 1, 12, MONTHS),
    dow: dowSet,
    domRestricted: dom !== "*",
    dowRestricted: dow !== "*",
  };
}

function partsIn(date: Date, timeZone: string): { minute: number; hour: number; dom: number; month: number; dow: number } {
  if (timeZone === "UTC") {
    return { minute: date.getUTCMinutes(), hour: date.getUTCHours(), dom: date.getUTCDate(), month: date.getUTCMonth() + 1, dow: date.getUTCDay() };
  }
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    minute: "numeric",
    hour: "numeric",
    day: "numeric",
    month: "numeric",
    weekday: "short",
  }).formatToParts(date);
  const get = (t: string) => f.find((p) => p.type === t)?.value ?? "";
  return {
    minute: Number(get("minute")),
    hour: Number(get("hour")),
    dom: Number(get("day")),
    month: Number(get("month")),
    dow: DAYS.indexOf(get("weekday").toLowerCase().slice(0, 3)),
  };
}

/** Vixie-cron semantics: when both day-of-month and day-of-week are restricted, either may match. */
export function cronMatches(expr: string | CronFields, date: Date, timeZone = "UTC"): boolean {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  const p = partsIn(date, timeZone);
  if (!c.minute.has(p.minute) || !c.hour.has(p.hour) || !c.month.has(p.month)) return false;
  const domOk = c.dom.has(p.dom);
  const dowOk = c.dow.has(p.dow);
  if (c.domRestricted && c.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}
