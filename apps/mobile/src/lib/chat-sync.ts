import type { AgentRun, HelmStreamEvent, RpcInput, RpcMethod, RpcOutput, ThreadStatus } from "@helm/protocol";
import type { ChatStore } from "./chat-store";
import type { PodClient } from "./pod-client";
import type { StreamPod } from "./stream-store";
import { TOOL_BUDGET_CHARS, TOOL_PREVIEW_REQUEST_CHARS, messagePage } from "./tool-preview";

type SyncPod = Pick<PodClient, "getSnapshot" | "subscribe" | "onEvent" | "rpc" | "callSystem">;
/** Read chats whose messages are downloaded ahead, so they open offline too. Unread ones always are. */
const RECENT_CHATS = 20;
/** How long the phone waits for pods to catch up with it, before it takes what they have: see `pull`. */
const WAIT_FOR_PODS_MS = 24 * 60 * 60_000;

/**
 * Keeps `ChatStore` up to date: live events while connected, and after any gap whatever changed since the stored cursor.
 * It is the pod that `HelmStreamStore` sees, whose chat lists then come from the phone's disk.
 */
export class ChatSync implements StreamPod {
  private running?: Promise<void>;
  /** Asked for again while `running`: what prompted that may be missing from its answer. */
  private next?: Promise<void>;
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
   * A pod that is `behind` sends threads without the changes it lacks. The phone takes what it can and continues from
   * there (`ahead`), but its cursor stays: once a pod has everything, the same changes come again, complete.
   *
   * No pod ever may, when the machine that made a change is gone. After `WAIT_FOR_PODS_MS` the cursor therefore goes back
   * to what the pod does have, which brings the rest as that pod has it. Should the missing changes turn up after all,
   * they are new to that cursor and come too.
   */
  private async pull(): Promise<void> {
    const { revision } = this.pod.getSnapshot();
    for (let more = true; more;) {
      const ahead = this.store.ahead();
      const cursor = ahead?.cursor ?? this.store.cursor();
      const page = await this.pod.rpc("threads.changes", {
        ...(cursor && { cursor }), toolPreviewChars: TOOL_PREVIEW_REQUEST_CHARS, toolBudgetChars: TOOL_BUDGET_CHARS,
      });
      if (this.pod.getSnapshot().revision !== revision) return;
      const behind = Object.keys(page.behind).length > 0;
      if (ahead && (!behind || Date.now() - ahead.since >= WAIT_FOR_PODS_MS)) {
        this.store.settle(page.behind);
        continue;
      }
      this.behind = behind;
      this.store.save(page, {
        behind, replace: page.full, ...(behind ? { ahead: { cursor: page.cursor, since: ahead?.since ?? Date.now() } } : { cursor: page.cursor }),
      });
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
