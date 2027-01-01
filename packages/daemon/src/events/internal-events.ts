import type { HelmCore } from "@helm/core";
import type { AgentRun, PodId, Task } from "@helm/protocol";
import type { TriggerEvent, TriggerEvents } from "../triggers/events";
import { errorMessage, type Logger } from "../util/log";

const OVERDUE_INTERVAL_MS = 5 * 60_000;
const PEER_CHECK_INTERVAL_MS = 15_000;
/** Shorter than this, a computer was not away: one that wakes up, or loses its network, does not hear the others for a moment. */
const AWAY_MS = 60_000;
/** A computer that comes and goes is one event in this time. */
const AWAY_AGAIN_MS = 10 * 60_000;

interface InternalEventsOptions {
  core: HelmCore;
  events: TriggerEvents;
  logger: Logger;
  /** Whether this pod tells what every pod can see. */
  leads: () => boolean;
}

/** What happens in Helm itself, for triggers: a turn that failed, a task that changed or is overdue, a computer that went away. */
export class InternalEvents {
  private readonly online = new Map<PodId, boolean>();
  /** Computers that went away and were not told of yet, and since when. */
  private readonly gone = new Map<PodId, number>();
  private unsubscribe?: () => void;
  private overdueTimer?: ReturnType<typeof setInterval>;
  private peerTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly opts: InternalEventsOptions) {}

  start(background = true): void {
    if (this.unsubscribe) return;
    const { core } = this.opts;
    for (const { podId, online } of core.listPods().computers) this.online.set(podId, online);
    this.unsubscribe = core.subscribe((event, remote) => {
      // The computer where it happened tells it.
      if (!remote && event.type === "run.finished" && event.run.status === "failed") this.runFailed(event.run);
      if (!remote && event.type === "task.updated" && event.changed.includes("status")) {
        const { id, status, updatedAt } = event.task;
        if (status === "blocked" || status === "in_review") {
          const phrase = status === "blocked" ? "is blocked" : "is ready for review";
          this.offer(`task.${status}`, `task.status:${id}:${status}:${updatedAt}`, this.project(event.task), `${event.task.key} ${event.task.title} ${phrase}`, event.byRunId);
        }
      }
      if (event.type === "pod.status") this.checkPeers();
    });
    if (background) {
      this.overdueTimer = setInterval(() => this.checkOverdue(), OVERDUE_INTERVAL_MS);
      this.peerTimer = setInterval(() => {
        core.announcePods();
        this.checkPeers();
      }, PEER_CHECK_INTERVAL_MS);
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearInterval(this.overdueTimer);
    clearInterval(this.peerTimer);
    this.online.clear();
    this.gone.clear();
  }

  checkOverdue(): void {
    const { core, leads } = this.opts;
    if (!leads()) return;
    const now = core.clock().toISOString();
    for (const task of core.tasks.listOverdue(now)) {
      this.offer("task.overdue", `task.overdue:${task.id}:${now.slice(0, 10)}`, this.project(task), `${task.key} ${task.title} is overdue`);
    }
  }

  checkPeers(): void {
    const { core, leads } = this.opts;
    const now = core.clock().getTime();
    for (const { podId, online } of core.listPods().computers) {
      if (podId === core.podId) continue;
      if (online) this.gone.delete(podId);
      else if (this.online.get(podId)) this.gone.set(podId, now);
      this.online.set(podId, online);
    }
    for (const [podId, since] of this.gone) {
      // Keep the entry while this computer does not lead (e.g. while the Hub is silent) and look again once it does.
      if (now - since < AWAY_MS || !leads()) continue;
      this.gone.delete(podId);
      const name = core.podName(podId) ?? podId;
      this.offer("computer.offline", `pod.offline:${podId}:${Math.floor(since / AWAY_AGAIN_MS)}`, name, `${name} went offline`);
    }
  }

  private runFailed(run: AgentRun): void {
    const { core } = this.opts;
    const thread = core.getThread(run.threadId);
    // A background agent reports back in the chat that started it, and a hidden request to what asked for it.
    if (!thread || thread.handoff || thread.kind === "system_internal") return;
    const task = run.taskId ? core.tasks.get(run.taskId) : undefined;
    this.offer("run.failed", `run.failed:${run.id}`, this.project({ projectId: thread.projectId ?? task?.projectId }),
      `A turn in "${thread.title || "Untitled"}" failed: ${run.error ?? "Unknown error"}`, run.id);
  }

  private project({ projectId }: Pick<Task, "projectId">): string {
    return (projectId && this.opts.core.getProject(projectId)?.slug) || "global";
  }

  private offer(what: string, key: string, about: string, text: string, causedBy?: TriggerEvent["causedBy"]): void {
    const { core, events, logger } = this.opts;
    try {
      events.offer({
        key, topic: `helm.${what}`, about, at: core.clock().toISOString(), causedBy,
        author: { type: "system", id: "helm", name: "Helm" }, text,
      });
    } catch (error) {
      logger.error("an event of Helm itself was lost", { topic: what, key, error: errorMessage(error) });
    }
  }
}
