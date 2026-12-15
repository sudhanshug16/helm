import type { AutomationSource } from "@helm/protocol";
import { cronMatches, parseCron } from "../events/connectors/cron";
import type { Logger } from "../util/log";

export interface AutomationCronDeps {
  list: () => AutomationSource[];
  run: (source: AutomationSource, scheduledFor: string) => Promise<unknown>;
  logger?: Logger;
  clock?: () => Date;
  /** Only the mesh anchor fires scheduled automations (default: always). */
  isAnchor?: () => boolean;
  /** Pod-local zone used when a trigger has no `timezone`. */
  defaultTimeZone?: string;
}

const localZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/**
 * Fires enabled automations with `cron` triggers on the daemon's minute timer. A per-minute
 * dedupe key (`<automationId>@<minuteIso>`) makes each automation run at most once per matching
 * minute, even with several matching triggers or repeated ticks.
 */
export class AutomationCronRunner {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly fired = new Map<string, number>();

  constructor(private readonly deps: AutomationCronDeps) {}

  private clock(): Date {
    return this.deps.clock?.() ?? new Date();
  }

  start(): void {
    const schedule = () => {
      const now = this.clock().getTime();
      this.timer = setTimeout(() => {
        void this.tick().catch((e) => this.deps.logger?.warn("automation cron tick failed", { error: (e as Error).message }));
        schedule();
      }, 60_000 - (now % 60_000) + 100);
      (this.timer as { unref?: () => void }).unref?.();
    };
    schedule();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Run automations due in the minute containing `at`; returns ids started. */
  async tick(at: Date = this.clock()): Promise<string[]> {
    if (this.deps.isAnchor && !this.deps.isAnchor()) return [];
    const minute = Math.floor(at.getTime() / 60_000);
    const minuteDate = new Date(minute * 60_000);
    const minuteIso = minuteDate.toISOString();
    for (const [key, m] of this.fired) if (m < minute - 5) this.fired.delete(key);
    const due: AutomationSource[] = [];
    for (const source of this.deps.list()) {
      const { manifest } = source;
      if (!manifest.enabled) continue;
      const key = `${manifest.id}@${minuteIso}`;
      if (this.fired.has(key)) continue;
      const matches = manifest.triggers.some((t) => {
        if (t.kind !== "cron") return false;
        try {
          return cronMatches(parseCron(t.expression), minuteDate, t.timezone ?? this.deps.defaultTimeZone ?? localZone());
        } catch (e) {
          this.deps.logger?.warn("invalid automation cron trigger", { automationId: manifest.id, expression: t.expression, error: (e as Error).message });
          return false;
        }
      });
      if (!matches) continue;
      this.fired.set(key, minute);
      due.push(source);
    }
    for (const source of due) {
      try {
        await this.deps.run(source, minuteIso);
      } catch (e) {
        this.deps.logger?.warn("scheduled automation failed", { automationId: source.manifest.id, error: (e as Error).message });
      }
    }
    return due.map((s) => s.manifest.id);
  }
}
