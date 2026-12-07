import type { HelmCore, IngestEventInput, IngestEventResult } from "@helm/core";
import type { ConnectorConfig, ConnectorKind, RunId, ThreadId } from "@helm/protocol";
import type { Logger } from "../util/log";

export interface BusIngestResult extends IngestEventResult {
  /** Agent run woken by a `wake_role` rule. */
  runId?: RunId;
  threadId?: ThreadId;
}

/**
 * Push-first, zero-LLM event bus. Every connector normalizes its payload into
 * `core.ingestEvent` (deduped per source/connector/dedupeKey in SQLite, routed
 * by deterministic `EventRoutingRule`s). Only a matched rule spends tokens:
 * `wake_role` posts the event into the role's main thread and starts a run;
 * `create_task` lands on the Task Board without any model call; everything
 * else stays in the inbox (`pending`) or is `filtered`.
 */
export class EventBus {
  private readonly listeners = new Set<(r: BusIngestResult) => void>();

  constructor(
    private readonly core: HelmCore,
    private readonly logger: Logger,
  ) {}

  onIngest(fn: (r: BusIngestResult) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Find (by kind + name) or create the connector record used as an ingest key. */
  ensureConnector(kind: ConnectorKind, name: string, config: Record<string, unknown> = {}): ConnectorConfig {
    const existing = this.core.listConnectors().connectors.find((c) => c.kind === kind && c.name === name);
    if (existing) return existing;
    return this.core.upsertConnector({ connector: { kind, name, enabled: true, config } }).connector;
  }

  ingest(input: IngestEventInput, opts: { body?: string } = {}): BusIngestResult {
    const result: BusIngestResult = this.core.ingestEvent(input);
    if (result.duplicate) return result;
    const rule = result.rule;
    if (rule?.action === "wake_role") {
      try {
        const ev = result.event;
        const thread = this.core.ensureRoleMainThread(rule.targetRoleId);
        const where = ev.channelOrRepo ? ` ${ev.channelOrRepo}` : "";
        this.core.replyToThread(thread.id, {
          authorType: ev.isOwner ? "owner" : ev.source === "cron" || ev.source === "internal" ? "system" : "team_member",
          authorId: ev.actorId || ev.source,
          authorName: ev.actorName || ev.actorId || ev.source,
          content: `[${ev.source}${where}] ${opts.body ?? ev.summary}`.trim(),
        });
        const run = this.core.startRun({ agentId: rule.targetRoleId, threadId: thread.id, triggerEventId: ev.id });
        result.runId = run.id;
        result.threadId = thread.id;
      } catch (e) {
        this.logger.error("event wake failed", { eventId: result.event.id, error: (e as Error).message });
      }
    }
    for (const fn of this.listeners) {
      try {
        fn(result);
      } catch {
        // ignore
      }
    }
    return result;
  }
}
