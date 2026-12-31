import type { AgentRun, HelmStreamEvent, RpcInput, RpcMethod, RpcOutput, SyncCursor, ThreadStatus } from "@helm/protocol";
import type { ChatStore } from "./chat-store";
import type { PodClient } from "./pod-client";
import type { StreamPod } from "./stream-store";
import { TOOL_BUDGET_CHARS, TOOL_PREVIEW_REQUEST_CHARS, messagePage } from "./tool-preview";

type SyncPod = Pick<PodClient, "getSnapshot" | "subscribe" | "onEvent" | "rpc" | "callSystem">;
/** Read chats whose messages are downloaded ahead, so they open offline too. Unread ones always are. */
const RECENT_CHATS = 20;

/**
 * Keeps `ChatStore` up to date: live events while connected, and after any gap whatever changed since the stored cursor.
 * It is the pod that `HelmStreamStore` sees, whose chat lists then come from the phone's disk.
 */
export class ChatSync implements StreamPod {
  private running?: Promise<void>;
  /** Asked for again while `running`: what prompted that may be missing from its answer. */
  private next?: Promise<void>;
  /** How far this phone got on a pod that lacks something the phone has. Never stored: see `pull`. */
  private ahead?: { revision: number; cursor: SyncCursor };
  private behind = false;
  private prefetching = false;
  private off?: () => void;

  constructor(
    private readonly pod: SyncPod,
    private readonly store: ChatStore,
    /** Runs that a sync brought, as if they had just changed. */
    private readonly onRuns: (runs: AgentRun[]) => void = () => undefined,
  ) {}

  getSnapshot = () => this.pod.getSnapshot();
  subscribe = (listener: () => void) => this.pod.subscribe(listener);
  onEvent = (listener: (event: HelmStreamEvent) => void) => this.pod.onEvent(listener);
  callSystem: PodClient["callSystem"] = (method, input, signal) => this.pod.callSystem(method, input, signal);

  async rpc<M extends RpcMethod>(method: M, input: RpcInput<M>): Promise<RpcOutput<M>> {
    if (method !== "threads.list" || !this.store.durable) return this.pod.rpc(method, input);
    await this.sync();
    const { status = "active", limit = 100 } = input as { status?: ThreadStatus; limit?: number };
    const items = this.store.threads(status, limit + 1);
    return { items: items.slice(0, limit), ...(items.length > limit && { nextCursor: "more" }) } as RpcOutput<M>;
  }

  start() {
    if (this.off) return;
    let { url } = this.pod.getSnapshot();
    const offPod = this.pod.subscribe(() => {
      const next = this.pod.getSnapshot().url;
      // The owner removed the last pod: its chats leave the phone too.
      if (url && !next) this.store.clear();
      url = next;
    });
    const offEvents = this.pod.onEvent((event) => this.record(event));
    this.off = () => { offPod(); offEvents(); };
  }

  stop() {
    this.off?.();
    this.off = undefined;
  }

  private record(event: HelmStreamEvent) {
    const { behind } = this;
    switch (event.type) {
      case "thread.created":
      case "thread.updated":
        if (event.thread.kind !== "system_internal") this.store.save({ threads: [event.thread] }, { behind });
        return;
      case "message.created":
        this.store.save({ messages: [event.message] });
        return;
      case "run.started":
      case "run.updated":
      case "run.finished": {
        // Progress and token counts arrive with every tool call.
        const known = this.store.run(event.run.threadId);
        if (known?.id !== event.run.id || known.status !== event.run.status) this.store.save({ runs: [event.run] });
      }
    }
  }

  /** Downloads what changed since the last sync, then the messages of chats that are not on the phone yet. */
  sync(): Promise<void> {
    if (this.running) return this.next ??= this.running.catch(() => undefined).then(() => this.sync());
    const run = this.pull().finally(() => { this.running = this.next = undefined; });
    this.running = run;
    void run.then(() => this.prefetch(), () => undefined);
    return run;
  }

  /**
   * A pod that is `behind` sends threads without the changes it lacks. The phone takes what it can, but does not store
   * that it has them: once that pod caught up, the same changes come again, complete.
   */
  private async pull(): Promise<void> {
    const { revision } = this.pod.getSnapshot();
    if (this.ahead?.revision !== revision) this.ahead = undefined;
    for (let more = true; more;) {
      const cursor = this.ahead?.cursor ?? this.store.cursor();
      const page = await this.pod.rpc("threads.changes", {
        ...(cursor && { cursor }), toolPreviewChars: TOOL_PREVIEW_REQUEST_CHARS, toolBudgetChars: TOOL_BUDGET_CHARS,
      });
      if (this.pod.getSnapshot().revision !== revision) return;
      this.behind = page.behind;
      if (!page.behind && this.ahead) {
        this.ahead = undefined;
        continue;
      }
      this.store.save(page, { behind: page.behind, replace: page.full, ...(!page.behind && { cursor: page.cursor }) });
      if (page.behind) this.ahead = { revision, cursor: page.cursor };
      this.onRuns(page.runs.filter((run) => this.store.run(run.threadId)?.id === run.id));
      more = page.more;
    }
  }

  /** Best effort: whatever is missing is downloaded when its chat is opened, or after the next sync. */
  private async prefetch() {
    if (this.prefetching || !this.store.durable) return;
    this.prefetching = true;
    const { revision } = this.pod.getSnapshot();
    try {
      for (const threadId of this.store.unpaged(RECENT_CHATS)) {
        const { items } = await this.pod.rpc("threads.messages", messagePage(threadId));
        if (this.pod.getSnapshot().revision !== revision) return;
        this.store.savePage(threadId, items);
      }
    } catch {
      // Offline again.
    } finally {
      this.prefetching = false;
    }
  }
}
