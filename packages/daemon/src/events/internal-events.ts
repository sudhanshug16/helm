import type { HelmCore, IngestEventInput } from "@helm/core";
import type { AgentRun, PodId, PodStatus } from "@helm/protocol";
import type { Logger } from "../util/log";
import type { EventBus } from "./bus";

const OVERDUE_INTERVAL_MS = 5 * 60_000;
const PEER_CHECK_INTERVAL_MS = 15_000;
const COOLDOWN_MS = 10 * 60_000;

interface InternalEventsOptions {
  core: HelmCore;
  bus: EventBus;
  logger: Logger;
  isAnchor: () => boolean;
  cooldownMs?: number;
}

/** Converts local lifecycle changes and observed peer expiry into routable events. */
export class InternalEvents {
  private readonly peerStatuses = new Map<PodId, PodStatus>();
  private unsubscribe?: () => void;
  private overdueTimer?: ReturnType<typeof setInterval>;
  private peerTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly opts: InternalEventsOptions) {}

  start(background = true): void {
    if (this.unsubscribe) return;
    const { core } = this.opts;
    for (const pod of core.listPods().pods) this.peerStatuses.set(pod.id, pod.status);
    this.unsubscribe = core.subscribe((event, remote) => {
      if (event.type === "run.finished" && event.run.status === "failed") {
        const thread = core.getThread(event.run.threadId);
        // Background handoffs report back in their parent chat; hidden internal requests surface to their caller.
        if (!thread?.handoff && thread?.kind !== "system_internal") this.runFailed(event.run, remote);
      }
      if (!remote && event.type === "task.updated" && event.changed.includes("status")) {
        const { id, key, title, status, updatedAt, ownerRoleId, projectId } = event.task;
        if (status === "blocked" || status === "in_review") {
          this.emit({
            channelOrRepo: `task.status.${status}`,
            dedupeKey: `task.status:${id}:${status}:${updatedAt}`,
            summary: `${key} ${title} -> ${status}`,
            payload: { taskId: id, key, status, ownerRoleId, projectId },
          });
        }
      }
      if (event.type === "pod.status") this.checkPeers();
    });
    if (background) {
      this.overdueTimer = setInterval(() => this.checkOverdue(), OVERDUE_INTERVAL_MS);
      this.peerTimer = setInterval(() => core.announcePods(), PEER_CHECK_INTERVAL_MS);
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearInterval(this.overdueTimer);
    clearInterval(this.peerTimer);
    this.peerStatuses.clear();
  }

  checkOverdue(): void {
    if (!this.opts.isAnchor()) return;
    const now = this.opts.core.clock().toISOString();
    const day = now.slice(0, 10);
    for (const task of this.opts.core.tasks.listOverdue(now)) {
      this.emit({
        channelOrRepo: "task.overdue",
        dedupeKey: `task.overdue:${task.id}:${day}`,
        summary: `${task.key} ${task.title} is overdue`,
        payload: { taskId: task.id, key: task.key, status: task.status, projectId: task.projectId },
      });
    }
  }

  checkPeers(): void {
    const { core } = this.opts;
    const now = core.clock().getTime();
    for (const pod of core.listPods().pods) {
      if (pod.id === core.podId) continue;
      const previous = this.peerStatuses.get(pod.id);
      this.peerStatuses.set(pod.id, pod.status);
      if (previous !== "online" || pod.status !== "offline") continue;
      this.emit({
        channelOrRepo: "pod.offline",
        dedupeKey: `pod.offline:${pod.id}:${Math.floor(now / (this.opts.cooldownMs || COOLDOWN_MS))}`,
        summary: `Pod ${pod.name} went offline`,
        payload: { podId: pod.id, podName: pod.name },
      }, { field: "podId", key: pod.id });
    }
  }

  private runFailed(run: AgentRun, remote: boolean): void {
    const { core } = this.opts;
    // The trigger inbox is pod-local. Let the pod that ingested an event
    // classify the failure, even when another pod executed the run.
    if (run.triggerEventId) {
      const trigger = core.events.getEvent(run.triggerEventId);
      if (!trigger || trigger.source === "internal") return;
    } else if (remote || run.podId !== core.podId) {
      return;
    }
    const name = core.roles.get(run.agentId)?.name ?? run.agentId;
    const error = run.error ?? "Unknown error";
    this.emit({
      channelOrRepo: "run.failed",
      dedupeKey: `run.failed:${run.id}`,
      summary: `${name} failed: ${error}`,
      payload: { runId: run.id, agentId: run.agentId, threadId: run.threadId, taskId: run.taskId, error },
    }, { field: "agentId", key: run.agentId });
  }

  private emit(
    event: Omit<IngestEventInput, "source" | "connectorId"> & { channelOrRepo: string },
    scope?: { field: "agentId" | "podId"; key: string },
  ): void {
    const { bus, core, logger } = this.opts;
    try {
      const connectorId = bus.ensureConnector("internal", "Internal").id;
      if (scope) {
        const since = new Date(core.clock().getTime() - (this.opts.cooldownMs ?? COOLDOWN_MS)).toISOString();
        if (core.events.hasRecentInternalEvent(connectorId, event.channelOrRepo, scope, since)) return;
      }
      bus.ingest({ ...event, source: "internal", connectorId });
    } catch (error) {
      logger.error("internal lifecycle event failed", { dedupeKey: event.dedupeKey, error: String(error) });
    }
  }
}
