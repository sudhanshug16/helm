/**
 * Keeps this computer's helmd running for as long as the app does. Ardia's pages come from it, so when it cannot run,
 * only the app itself can say so ({@link EngineFacts}, shown by the setup window and the menu bar item).
 */
import type { EngineFacts } from "../src/lib/setup-state";
import { diag } from "./diagnostics";
import type { LocalPodStatus, Sidecar } from "./sidecar";

export interface EngineOptions {
  sidecar: Pick<Sidecar, "ensure" | "forceRestart">;
  port: number;
  /** helmd answers `/app/` with Helm's interface. */
  servesPages: () => Promise<boolean>;
  onChange: (facts: EngineFacts) => void;
  /** Times in ms, shorter in tests. */
  watchMs?: number; retryMs?: number; maxRetryMs?: number; linkMs?: number;
}

/** Why helmd did not come up, in the words the setup window understands. */
export function engineReason(status: LocalPodStatus): NonNullable<EngineFacts["reason"]> {
  if (status.otherService) return "portTaken";
  if (status.unresponsive) return !status.blockingCommand || /helmd/.test(status.blockingCommand) ? "stuck" : "portTaken";
  if (!status.bundled && !status.binaryPath) return "missing";
  return "stopped";
}

export class Engine {
  facts: EngineFacts;
  private timer?: ReturnType<typeof setTimeout>;
  private busy?: Promise<void>;
  private failures = 0;
  private stopped = false;
  private linked = false;
  private linkLostAt = Date.now();
  private misses = 0;
  private running = false;
  private pid?: number;
  /** When a new helmd was seen, in the last minute. */
  private starts: number[] = [];

  constructor(private readonly opts: EngineOptions) { this.facts = { state: "starting", port: opts.port }; }

  start(): Promise<void> { return this.look(() => this.opts.sidecar.ensure()); }
  /** The person asked: from the start, without the wait that repeated failures built up. */
  again(): Promise<void> { this.failures = 0; this.starts = []; return this.start(); }
  async restart(): Promise<void> {
    this.failures = 0;
    this.starts = [];
    // Never lost in a check that is just running.
    while (this.busy) await this.busy;
    return this.look(() => this.opts.sidecar.forceRestart());
  }
  stop(): void { this.stopped = true; clearTimeout(this.timer); }

  /** The app's own link to helmd came up or went down. Down is the first sign of a crash, so look at once. */
  link(up: boolean): void {
    if (up === this.linked) return;
    this.linked = up;
    if (!up) this.linkLostAt = Date.now();
    // While it keeps failing, the longer waits stand.
    if (!this.busy && (up || this.facts.state === "ready")) this.next(up ? 0 : 200);
  }

  private look(run: () => Promise<LocalPodStatus>): Promise<void> {
    if (this.stopped) return Promise.resolve();
    clearTimeout(this.timer);
    return this.busy ??= (async () => {
      let next: EngineFacts;
      try {
        next = await this.judge(await run());
      } catch (error) {
        diag.error("sidecar", "engine check failed", { error });
        next = { state: "failed", reason: "stopped", port: this.opts.port };
      }
      this.busy = undefined;
      if (this.stopped) return;
      const { watchMs = 5000, retryMs = 2000, maxRetryMs = 60_000 } = this.opts;
      // A helmd that is busy for a moment is not a broken one. Only the third silence in a row counts.
      if (this.facts.state === "ready" && (next.reason === "noPages" || next.reason === "stuck") && ++this.misses < 3) { this.next(retryMs); return; }
      this.misses = 0;
      this.set(next);
      this.failures = next.state === "failed" ? this.failures + 1 : 0;
      // A crashing helmd is started again, each time after a longer wait. Someone else's port is only looked at.
      this.next(next.state === "failed" ? Math.min(retryMs * 2 ** (this.failures - 1), next.reason === "stopped" ? maxRetryMs : 10_000) : watchMs);
    })();
  }

  private async judge(status: LocalPodStatus): Promise<EngineFacts> {
    const { port, linkMs = 20_000 } = this.opts;
    if (!status.running) this.running = false;
    if (!status.running) return { state: "failed", reason: engineReason(status), port, ...(status.blockingCommand && { holder: status.blockingCommand }) };
    // The link has its time from when helmd is there.
    if (!this.running) { this.running = true; if (!this.linked) this.linkLostAt = Date.now(); }
    if (status.pid !== undefined && status.pid !== this.pid) { this.pid = status.pid; this.starts.push(Date.now()); }
    this.starts = this.starts.filter((at) => Date.now() - at < 60_000);
    // It comes up and dies, again and again.
    if (this.starts.length > 3) return { state: "failed", reason: "stopped", port };
    if (!(await this.opts.servesPages())) return { state: "failed", reason: "noPages", port };
    if (!this.linked && Date.now() - this.linkLostAt > linkMs) return { state: "failed", reason: "refused", port };
    return { state: "ready", port };
  }

  private next(ms: number): void {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(() => { void this.start(); }, ms);
  }

  private set(next: EngineFacts): void {
    const before = this.facts;
    if (before.state === next.state && before.reason === next.reason && before.holder === next.holder) return;
    this.facts = next;
    diag[next.state === "failed" ? "warn" : "info"]("sidecar", "engine", { state: next.state, reason: next.reason, holder: next.holder });
    this.opts.onChange(next);
  }
}
