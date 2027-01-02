import type { AgentRun, HelmStreamEvent, RpcInput, RpcMethod, RpcOutput, SyncCursor, ThreadMessage, ThreadStatus } from "@helm/protocol";
import type { ChatStore } from "./chat-store";
import { PodRpcError, type PodClient } from "./pod-client";
import type { StreamPod } from "./stream-store";
import { TOOL_BUDGET_CHARS, TOOL_PREVIEW_REQUEST_CHARS, messagePage } from "./tool-preview";

type SyncPod = Pick<PodClient, "getSnapshot" | "subscribe" | "onEvent" | "rpc" | "callSystem"> & {
  subscribeState?: PodClient["subscribeState"];
};
/** Read chats whose messages are downloaded ahead, so they open offline too. Unread ones always are. */
const RECENT_CHATS = 20;
/** How long the phone waits for pods to catch up with it, before it takes what they have: see `pull`. */
const WAIT_FOR_PODS_MS = 24 * 60 * 60_000;

/** A sync brought something that the phone has no room for. */
class NoRoomError extends Error {}

/**
 * Keeps `ChatStore` up to date: live events while connected, and after any gap whatever changed since the stored cursor.
 * It is the pod that `HelmStreamStore` sees, whose chat lists then come from the phone's disk.
 */
export class ChatSync implements StreamPod {
  private running?: Promise<void>;
  /** Asked for again while `running`: what prompted that may be missing from its answer. */
  private next?: Promise<void>;
  private behind = false;
  private prefetching?: Promise<void>;
  private off?: () => void;
  private readonly messageListeners = new Set<(messages: readonly ThreadMessage[]) => void>();

  constructor(
    private readonly pod: SyncPod,
    private readonly store: ChatStore,
    /** Runs that a sync brought, as if they had just changed. */
    private readonly onRuns: (runs: AgentRun[]) => void = () => undefined,
  ) {}

  getSnapshot = () => this.pod.getSnapshot();
  subscribe = (listener: () => void) => this.pod.subscribe(listener);
  subscribeState = (listener: () => void) => (this.pod.subscribeState ? this.pod.subscribeState(listener) : this.pod.subscribe(listener));
  onEvent = (listener: (event: HelmStreamEvent) => void) => this.pod.onEvent(listener);
  /** Every message that reaches the phone: a pod sends no event for one that came to it in a large batch, but the next sync brings it. */
  onMessages = (listener: (messages: readonly ThreadMessage[]) => void) => {
    this.messageListeners.add(listener);
    const off = this.pod.onEvent((event) => { if (event.type === "message.created") listener([event.message]); });
    return () => {
      this.messageListeners.delete(listener);
      off();
    };
  };
  /** Messages arriving for one specific thread only (ignores activity in other chats). */
  onThreadMessages = (threadId: string, listener: (messages: readonly ThreadMessage[]) => void) => {
    return this.onMessages((messages) => {
      const matched = messages.filter((message) => message.threadId === threadId);
      if (matched.length) listener(matched);
    });
  };
  callSystem: PodClient["callSystem"] = (method, input, signal) => this.pod.callSystem(method, input, signal);

  async rpc<M extends RpcMethod>(method: M, input: RpcInput<M>): Promise<RpcOutput<M>> {
    if (method === "threads.list" && this.store.durable && await this.syncs()) {
      const { status = "active", limit = 100 } = input as { status?: ThreadStatus; limit?: number };
      const items = this.store.threads(status, limit + 1);
      // Unless the store turned out to be damaged.
      if (this.store.durable) return { items: items.slice(0, limit), ...(items.length > limit && { nextCursor: "more" }) } as RpcOutput<M>;
    }
    return this.pod.rpc(method, input);
  }

  /** False when the phone has no room for what a sync brought. Then a list has to come from the pod. */
  private async syncs(): Promise<boolean> {
    try {
      await this.sync();
      return true;
    } catch (error) {
      if (error instanceof NoRoomError) return false;
      throw error;
    }
  }

  start() {
    if (this.off) return;
    let { url } = this.pod.getSnapshot();
    const offPod = this.pod.subscribe(() => {
      const next = this.pod.getSnapshot().url;
      // The owner removed the last pod: its chats and unsent messages leave the phone too.
      if (url && !next) {
        this.store.clear();
        this.store.clearOutbox();
      }
      url = next;
    });
    const offEvents = this.pod.onEvent((event) => this.record(event));
    this.off = () => { offPod(); offEvents(); };
  }

  stop() {
    this.off?.();
    this.off = undefined;
  }

  /** All the phone holds, with what live events brought since the last sync. `undefined` when it holds nothing. */
  async known(): Promise<SyncCursor | undefined> {
    if (!this.store.durable) return undefined;
    await this.sync().catch(() => undefined);
    await this.prefetching;
    return this.store.ahead()?.cursor ?? this.store.cursor();
  }

  private record(event: HelmStreamEvent) {
    try {
      this.keepEvent(event);
    } catch (error) {
      // The phone is full, say. The chat on screen still gets the event, and the next sync brings it again.
      console.warn("Helm could not keep a chat on this phone:", error instanceof Error ? error.message : error);
    }
  }

  private keepEvent(event: HelmStreamEvent) {
    const { behind } = this;
    switch (event.type) {
      case "thread.created":
      case "thread.updated":
        if (event.thread.kind !== "system_internal") this.store.save({ threads: [event.thread] }, { behind });
        return;
      case "message.created":
      case "message.updated":
        this.store.save({ messages: [event.message] });
        return;
      case "message.ui":
        this.store.saveUis([event.ui]);
        return;
      case "run.started":
      case "run.updated":
      case "run.finished": {
        // Progress and token counts arrive with every tool call.
        const known = this.store.run(event.run.threadId);
        if (known?.id !== event.run.id || known.status !== event.run.status || known.epoch !== event.run.epoch) this.store.save({ runs: [event.run] });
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
    // Without a store there is no cursor, and each page would be the first.
    for (let more = true; more && this.store.durable;) {
      const ahead = this.store.ahead();
      const cursor = ahead?.cursor ?? this.store.cursor();
      const { replaced } = this.store;
      const page = await this.pod.rpc("threads.changes", {
        ...(cursor && { cursor }), toolPreviewChars: TOOL_PREVIEW_REQUEST_CHARS, toolBudgetChars: TOOL_BUDGET_CHARS,
      });
      if (this.pod.getSnapshot().revision !== revision) return;
      // A new database has nothing, so this page alone would leave a gap.
      if (this.store.replaced !== replaced) continue;
      const behind = Object.keys(page.behind).length > 0;
      if (ahead && (!behind || Date.now() - ahead.since >= WAIT_FOR_PODS_MS)) {
        this.keep(() => this.store.settle(page.behind));
        continue;
      }
      this.behind = behind;
      this.handOn(page.messages);
      this.keep(() => this.store.save(page, {
        behind, replace: page.full, ...(behind ? { ahead: { cursor: page.cursor, since: ahead?.since ?? Date.now() } } : { cursor: page.cursor }),
      }));
      this.onRuns(page.runs.filter((run) => this.store.run(run.threadId)?.id === run.id));
      more = page.more || this.store.replaced !== replaced;
    }
  }

  private keep(write: () => void) {
    try {
      write();
    } catch (error) {
      throw new NoRoomError(error instanceof Error ? error.message : String(error));
    }
  }

  private handOn(messages: readonly ThreadMessage[]) {
    if (messages.length) this.messageListeners.forEach((listener) => listener(messages));
  }

  /** Best effort: whatever is missing is downloaded when its chat is opened, or after the next sync. */
  private prefetch() {
    if (!this.store.durable) return;
    this.prefetching ??= this.loadPages().finally(() => { this.prefetching = undefined; });
  }

  private async loadPages() {
    const { revision } = this.pod.getSnapshot();
    try {
      for (const threadId of this.store.unpaged(RECENT_CHATS)) {
        const page = await this.pod.rpc("threads.messages", messagePage(threadId)).catch((error: unknown) => {
          // This pod doesn't have that chat yet. It may have the others.
          if (error instanceof PodRpcError) return undefined;
          throw error;
        });
        if (this.pod.getSnapshot().revision !== revision) return;
        if (!page) continue;
        this.handOn(page.items);
        if (!this.store.savePage(threadId, page.items)) return;
      }
    } catch {
      // Offline again.
    }
  }
}
