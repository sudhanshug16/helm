import { randomUUID } from "node:crypto";
import type { HelmCore, IngestEventInput, IngestEventResult } from "@helm/core";
import type { ConnectorConfig, ConnectorId, ConnectorKind, DaemonSystemOutput, RunId, TaskId, ThreadId } from "@helm/protocol";
import type { Logger } from "../util/log";

export interface BusIngestResult extends IngestEventResult {
  /** Agent run woken by routing. */
  runId?: RunId;
  threadId?: ThreadId;
}

/**
 * Deterministic IDs for built-in default connectors so pods booted before
 * pairing converge onto one row per connector instead of duplicating on sync.
 */
const DEFAULT_CONNECTOR_IDS: Partial<Record<string, ConnectorId>> = {
  "slack:Slack": "conn_00000000000000000000000001",
  "github:GitHub": "conn_00000000000000000000000002",
  "cron:Cron": "conn_00000000000000000000000003",
  "android:Android": "conn_00000000000000000000000004",
  "webhook:Webhook": "conn_00000000000000000000000005",
  "board:Board": "conn_00000000000000000000000006",
  "internal:Internal": "conn_00000000000000000000000007",
};

/**
 * Push-first, zero-LLM event bus. Every connector normalizes its payload into
 * `core.ingestEvent` (deduped per source/connector/dedupeKey in SQLite, routed
 * by deterministic `EventRoutingRule`s). Only a matched rule spends tokens:
 * `wake_role` starts a run in the role's main thread or the dispatched task's thread.
 * `create_task_and_wake` starts a run in the resulting task thread.
 * `create_task` queues work on the board without starting a run.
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
    const id = DEFAULT_CONNECTOR_IDS[`${kind}:${name}`];
    return this.core.upsertConnector({ connector: { ...(id ? { id } : {}), kind, name, enabled: true, config } }).connector;
  }

  /** Repeating a `requestId` answers with the first dispatch. */
  dispatchBoardTask(taskId: TaskId, body?: string, requestId: string = randomUUID()): DaemonSystemOutput<"board.dispatch"> {
    const { task } = this.core.getTask({ id: taskId });
    const project = task.projectId ? this.core.getProject(task.projectId) : undefined;
    const text = body || task.description || task.title;
    const result = this.ingest({
      source: "board",
      connectorId: this.ensureConnector("board", "Board").id,
      dedupeKey: `board:${task.id}:${requestId}`,
      actorId: "owner",
      actorName: "Owner",
      isOwner: true,
      channelOrRepo: project?.slug ?? "global",
      summary: task.title,
      payload: { taskId: task.id, ...(task.projectId ? { projectId: task.projectId } : {}) },
    }, { body: text });
    if (result.duplicate) {
      const first = this.core.runs.forEvent(result.event.id);
      if (first) Object.assign(result, { threadId: first.threadId, runId: first.id });
      // The event was stored but the pod stopped before waking Helm.
      else this.wake(Object.assign(result, { task }), text);
    }
    const { event, rule, threadId, runId } = result;
    return { task: this.core.getTask({ id: taskId }).task, event, matchedRuleId: rule?.id, action: rule?.action, threadId, runId };
  }

  ingest(input: IngestEventInput, opts: { body?: string } = {}): BusIngestResult {
    const result: BusIngestResult = this.core.ingestEvent(input);
    if (result.duplicate) return result;
    this.wake(result, opts.body);
    for (const fn of this.listeners) {
      try {
        fn(result);
      } catch {
        // ignore
      }
    }
    return result;
  }

  /** Post the event and start Helm on it when its rule says so; adds the thread and run to `result`. */
  private wake(result: BusIngestResult, body?: string): void {
    const rule = result.rule;
    if (rule?.action === "wake_role" || (rule?.action === "create_task_and_wake" && result.task)) {
      try {
        const ev = result.event;
        const task = ev.source === "board" || rule.action === "create_task_and_wake" ? result.task : undefined;
        // Helm is the only agent: every wake runs it, whatever a legacy rule targets.
        const agentId = this.core.getDefaultRoleId() ?? rule.targetRoleId;
        const thread = task
          ? this.core.ensureTaskDispatchThread(task.id)
          : this.core.ensureRoleMainThread(agentId);
        result.threadId = thread.id;
        if (task) result.task = this.core.tasks.require(task.id);
        const where = ev.channelOrRepo ? ` ${ev.channelOrRepo}` : "";
        result.runId = this.core.sendToThread(thread.id, {
          authorType: ev.isOwner ? "owner" : ev.source === "cron" || ev.source === "internal" ? "system" : "team_member",
          authorId: ev.actorId || ev.source,
          authorName: ev.actorName || ev.actorId || ev.source,
          // The board is called Work wherever people read it.
          content: `[${ev.source === "board" ? "work" : ev.source}${where}] ${body ?? ev.summary}`.trim(),
          delivery: "followup",
          triggerEventId: ev.id,
        }).runId;
      } catch (e) {
        this.logger.error("event wake failed", { eventId: result.event.id, error: (e as Error).message });
      }
    }
  }
}
