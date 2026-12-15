import type { HelmCore } from "@helm/core";
import { z } from "zod";
import type { ConnectorConfig } from "@helm/protocol";
import type { Logger } from "../../util/log";
import type { EventBus } from "../bus";

/* ========================================================================== */
/* 5-field cron expressions                                                   */
/* ========================================================================== */

interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

const AUTOMATIONS: Record<string, string> = {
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
  const parts = (AUTOMATIONS[expr.trim()] ?? expr).trim().split(/\s+/);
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

/** Next matching minute strictly after `from` (searches up to ~1 year). */
export function nextCronRun(expr: string, from: Date, timeZone = "UTC"): Date | undefined {
  const c = parseCron(expr);
  const d = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(c, d, timeZone)) return d;
    d.setTime(d.getTime() + 60_000);
  }
  return undefined;
}

/* ========================================================================== */
/* Scheduler                                                                  */
/* ========================================================================== */

export const CronJob = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/),
  schedule: z.string().min(1),
  timezone: z.string().default("UTC"),
  /** Event summary; routing rules match `"<name>:<summary>"` with `source: "cron"`. */
  summary: z.string().default("scheduled tick"),
  enabled: z.boolean().default(true),
});
export type CronJob = z.infer<typeof CronJob>;

const JOBS_SETTING = "daemon.cron.jobs";

/**
 * Lightweight scheduler for genuinely schedule-shaped work (audits, digests).
 * Jobs live in replicated settings; each minute tick is emitted as a `cron`
 * event into the bus (routing rules decide whether it wakes a role or files a
 * task). Only the mesh anchor fires, and a per-tick fenced lease plus the
 * event dedupe key guarantee one emission per tick.
 */
export class CronScheduler {
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly opts: {
      core: HelmCore;
      bus: EventBus;
      logger: Logger;
      isAnchor: () => boolean;
      clock?: () => Date;
    },
  ) {
    if (!opts.core.events.hasConnectorKind("cron")) opts.bus.ensureConnector("cron", "Cron");
  }

  get connector(): ConnectorConfig | undefined {
    return this.opts.core.events.getConnectorByKind("cron", "Cron");
  }

  list(): CronJob[] {
    return this.opts.core.settings.get<CronJob[]>(JOBS_SETTING, []);
  }

  upsert(input: unknown): CronJob {
    const job = CronJob.parse(input);
    parseCron(job.schedule);
    const jobs = this.list().filter((j) => j.name !== job.name);
    this.opts.core.settings.set(JOBS_SETTING, [...jobs, job].sort((a, b) => a.name.localeCompare(b.name)));
    return job;
  }

  remove(name: string): boolean {
    const jobs = this.list();
    const next = jobs.filter((j) => j.name !== name);
    this.opts.core.settings.set(JOBS_SETTING, next);
    return next.length !== jobs.length;
  }

  start(): void {
    const schedule = () => {
      const now = (this.opts.clock ?? (() => new Date()))().getTime();
      const delay = 60_000 - (now % 60_000) + 50;
      this.timer = setTimeout(() => {
        void this.tick();
        schedule();
      }, delay);
    };
    schedule();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  /** Fire jobs due at `at` (minute resolution). Returns names fired by this pod. */
  async tick(at: Date = (this.opts.clock ?? (() => new Date()))()): Promise<string[]> {
    const minute = Math.floor(at.getTime() / 60_000);
    const connector = this.connector;
    if (!connector?.enabled || !this.opts.isAnchor()) return [];
    const fired: string[] = [];
    const minuteIso = new Date(minute * 60_000).toISOString();
    for (const job of this.list()) {
      if (!job.enabled) continue;
      try {
        if (!cronMatches(job.schedule, new Date(minute * 60_000), job.timezone)) continue;
      } catch (e) {
        this.opts.logger.warn("invalid cron job", { job: job.name, error: (e as Error).message });
        continue;
      }
      const lease = this.opts.core.acquireLease(`cron:${job.name}:${minuteIso}`, this.opts.core.podId, 5 * 60_000);
      if (!lease.ok) continue;
      const r = this.opts.bus.ingest({
        source: "cron",
        connectorId: connector.id,
        dedupeKey: `${job.name}@${minuteIso}`,
        actorId: "cron",
        actorName: "Scheduler",
        isOwner: false,
        channelOrRepo: job.name,
        summary: job.summary,
        payload: { job: job.name, schedule: job.schedule, scheduledFor: minuteIso },
        receivedAt: at.toISOString(),
      });
      if (!r.duplicate) fired.push(job.name);
    }
    return fired;
  }
}
