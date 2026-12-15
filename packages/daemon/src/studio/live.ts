import { AsyncLocalStorage } from "node:async_hooks";
import { redactChatDebugText, type StudioLivePhase, type StudioLiveTrace } from "@helm/protocol";

/**
 * In-memory live state of Studio App Editor requests, for chat debug links:
 * which phase a request is in (MCP metadata, ACP launch / initialize / session /
 * prompt, direct LLM wait, validation, applying), since when, with which
 * provider / harness / model, how much the model has said so far and the
 * underlying (redacted) error. Nothing here is persisted; the newest few traces
 * per App survive the request so a failed edit can still be inspected.
 *
 * The model call itself runs through `AgentRuntime.complete()` (purpose
 * `studio_suggest`); this only observes it and changes nothing about how it runs.
 */

const KEEP_PER_APP = 8;
const MAX_ERROR_CHARS = 2_000;

export interface StudioTraceHandle {
  readonly trace: StudioLiveTrace;
  phase(phase: StudioLivePhase): void;
  configure(info: { provider?: string; harness?: string; model?: string }): void;
  chars(n: number): void;
  rejectedToolUse(tool: string): void;
  /** Record the underlying error; an earlier, more specific error is kept unless `overwrite`. */
  error(e: unknown, overwrite?: boolean): void;
  finish(outcome: "applied" | "failed" | "cancelled"): void;
}

const errorText = (e: unknown) => (e instanceof Error ? `${e.name !== "Error" ? `${e.name}: ` : ""}${e.message}` : String(e));

export class StudioLiveTracker {
  private readonly byApp = new Map<string, StudioLiveTrace[]>();

  constructor(private readonly clock: () => Date = () => new Date()) {}

  /** Start tracing one request (a queued or running turn). Re-beginning the same turn reuses its trace. */
  begin(appId: string, turnId?: string, phase: StudioLivePhase = "queued"): StudioTraceHandle {
    const now = this.clock().toISOString();
    const list = this.byApp.get(appId) ?? [];
    let trace = turnId ? list.find((t) => t.turnId === turnId) : undefined;
    if (!trace) {
      trace = { appId, ...(turnId ? { turnId } : {}), phase, outcome: "running", startedAt: now, phaseStartedAt: now, charsReceived: 0, phases: [{ phase, at: now }] };
      list.push(trace);
      while (list.length > KEEP_PER_APP) list.shift();
      this.byApp.set(appId, list);
    }
    return this.handle(trace);
  }

  private handle(trace: StudioLiveTrace): StudioTraceHandle {
    const clock = this.clock;
    return {
      trace,
      phase(phase) {
        if (trace.outcome !== "running" || trace.phase === phase) return;
        const at = clock().toISOString();
        trace.phase = phase;
        trace.phaseStartedAt = at;
        trace.phases.push({ phase, at });
        if (trace.phases.length > 40) trace.phases.splice(0, trace.phases.length - 40);
      },
      configure(info) {
        if (info.provider) trace.provider = info.provider;
        if (info.harness) trace.harness = redactChatDebugText(info.harness).slice(0, 200);
        if (info.model) trace.model = info.model;
      },
      chars(n) {
        if (n > 0) trace.charsReceived += n;
      },
      rejectedToolUse(tool) {
        trace.rejectedToolUse ??= redactChatDebugText(tool).slice(0, 300);
      },
      error(e, overwrite = false) {
        if (trace.rawError && !overwrite) return;
        trace.rawError = redactChatDebugText(errorText(e)).slice(0, MAX_ERROR_CHARS);
      },
      finish(outcome) {
        if (trace.outcome !== "running") return;
        trace.outcome = outcome;
        trace.finishedAt = clock().toISOString();
      },
    };
  }

  /** The trace for `turnId`, else the App's running request, else its most recent one. Copies, never live objects. */
  get(appId: string, turnId?: string): StudioLiveTrace | undefined {
    const list = this.byApp.get(appId) ?? [];
    const found = (turnId && list.find((t) => t.turnId === turnId))
      || [...list].reverse().find((t) => t.outcome === "running")
      || list.at(-1);
    return found ? structuredClone(found) : undefined;
  }

  clear(appId: string): void {
    this.byApp.delete(appId);
  }
}

const current = new AsyncLocalStorage<StudioTraceHandle>();

/** Run `fn` with `handle` as the current Studio trace (read by the App Builder's model call). */
export function withStudioTrace<T>(handle: StudioTraceHandle | undefined, fn: () => T): T {
  return handle ? current.run(handle, fn) : fn();
}

/** The trace of the Studio request this code runs for, if any. Capture it synchronously before callbacks. */
export function currentStudioTrace(): StudioTraceHandle | undefined {
  return current.getStore();
}
