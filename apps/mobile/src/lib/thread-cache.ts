import type { AgentRun, ChatUi, MessageId, ThreadId, ThreadMessage } from "@helm/protocol";
import type { ChatStore } from "./chat-store";
import type { ChatSync } from "./chat-sync";
import { reconcileArray, sameValue } from "./equality";
import type { PodClient } from "./pod-client";
import { mergeMessages, mergeRuns, messageDetails, messagePage, runPage } from "./tool-preview";

export interface ThreadDataSnapshot {
  threadId: ThreadId;
  /** Messages newest-first (matching `chats.messages` and `threads.messages`). */
  messages: readonly ThreadMessage[];
  /** Messages oldest-first (chronological, ready for a feed list without re-sorting). */
  messagesChronological: readonly ThreadMessage[];
  runs: readonly AgentRun[];
  uis: readonly ChatUi[];
  cursor?: string;
  runsCursor?: string;
  hasOlder: boolean;
  /** True once at least one network page finished (cached content is already present before this). */
  loaded: boolean;
  loadingOlder: boolean;
  error?: string;
}

interface Entry {
  revision: number;
  snapshot: ThreadDataSnapshot;
  pagedOlder: boolean;
  pagedOlderRuns: boolean;
  inFlight?: Promise<void>;
  detailLoads: Map<string, Promise<void>>;
  lastUsed: number;
}

type CachePod = Pick<PodClient, "getSnapshot" | "subscribeState" | "onEvent" | "rpc" | "callSystem">;
type CacheSync = Pick<ChatSync, "onMessages">;

const MAX_IDLE_ENTRIES = 24;
const EMPTY_MESSAGES: readonly ThreadMessage[] = [];
const EMPTY_RUNS: readonly AgentRun[] = [];
const EMPTY_UIS: readonly ChatUi[] = [];

export const EMPTY_THREAD_DATA: ThreadDataSnapshot = {
  threadId: "" as ThreadId,
  messages: EMPTY_MESSAGES,
  messagesChronological: EMPTY_MESSAGES,
  runs: EMPTY_RUNS,
  uis: EMPTY_UIS,
  hasOlder: false,
  loaded: false,
  loadingOlder: false,
};

function mergeUis(prev: readonly ChatUi[], incoming: readonly ChatUi[]): readonly ChatUi[] {
  if (!incoming.length) return prev;
  if (!prev.length) return incoming;
  const byId = new Map<string, ChatUi>();
  for (const ui of prev) byId.set(ui.id, ui);
  for (const ui of incoming) byId.set(ui.id, ui);
  const next = [...byId.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id.localeCompare(b.id)));
  return reconcileArray(prev, next, (ui) => ui.id);
}

/**
 * Shared in-memory cache for open/prefetched chats.
 * - Reads SQLite synchronously on first access in both newest-first and chronological order.
 * - Coalesces `threads.messages`, `runs.list`, and `chats.uis` into ONE combined commit so cache + network
 *   produce at most one update (and zero updates when the network reply equals what is already shown).
 * - Preserves object/array identity on equal payloads and notifies only subscribers of the changed thread.
 */
export class ThreadDataCache {
  private entries = new Map<string, Entry>();
  private listeners = new Map<string, Set<() => void>>();
  private revision: number;
  private offs: (() => void)[] = [];

  constructor(
    private readonly pod: CachePod,
    private readonly chats: ChatStore,
    private readonly chatSync: CacheSync,
  ) {
    this.revision = pod.getSnapshot().revision;
  }

  start() {
    if (this.offs.length) return;
    this.offs = [
      this.pod.subscribeState(() => {
        const rev = this.pod.getSnapshot().revision;
        if (rev !== this.revision) {
          this.revision = rev;
          this.resetForRevision(rev);
        }
      }),
      this.chatSync.onMessages((arrived) => this.applyMessages(arrived)),
      this.pod.onEvent((event) => {
        if (event.type === "run.started" || event.type === "run.updated" || event.type === "run.finished") {
          this.applyRun(event.run);
        } else if (event.type === "message.ui") {
          this.applyUi(event.ui);
        }
      }),
    ];
  }

  stop() {
    for (const off of this.offs) off();
    this.offs = [];
  }

  clear() {
    const affected = [...this.entries.keys()];
    this.entries.clear();
    for (const threadId of affected) this.notify(threadId);
  }

  private resetForRevision(revision: number) {
    const activeIds = [...this.listeners.keys()];
    this.entries.clear();
    for (const threadId of activeIds) {
      this.ensureEntry(threadId as ThreadId, revision);
      this.notify(threadId);
    }
  }

  private ensureListening() {
    if (!this.offs.length) this.start();
  }

  private ensureEntry(threadId: ThreadId, revision = this.pod.getSnapshot().revision): Entry {
    if (revision !== this.revision) {
      this.revision = revision;
      this.entries.clear();
    }
    let entry = this.entries.get(threadId);
    if (entry && entry.revision === revision) {
      entry.lastUsed = Date.now();
      return entry;
    }
    const cached = this.chats.openSnapshot(threadId);
    const messages = cached.messages.length ? cached.messages : EMPTY_MESSAGES;
    const messagesChronological = cached.messagesChronological.length ? cached.messagesChronological : EMPTY_MESSAGES;
    const runs = cached.runs.length ? cached.runs : EMPTY_RUNS;
    const uis = cached.uis.length ? cached.uis : EMPTY_UIS;
    entry = {
      revision,
      snapshot: {
        threadId,
        messages,
        messagesChronological,
        runs,
        uis,
        hasOlder: false,
        loaded: false,
        loadingOlder: false,
      },
      pagedOlder: false,
      pagedOlderRuns: false,
      detailLoads: new Map(),
      lastUsed: Date.now(),
    };
    this.entries.set(threadId, entry);
    this.evictIdle();
    return entry;
  }

  private evictIdle() {
    if (this.entries.size <= MAX_IDLE_ENTRIES) return;
    const idle: [string, Entry][] = [];
    for (const pair of this.entries) {
      if (!this.listeners.has(pair[0])) idle.push(pair);
    }
    idle.sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    while (this.entries.size > MAX_IDLE_ENTRIES && idle.length > 0) {
      const [id] = idle.shift()!;
      this.entries.delete(id);
    }
  }

  private commit(entry: Entry, patch: Partial<ThreadDataSnapshot>) {
    const prev = entry.snapshot;
    const messages = patch.messages ?? prev.messages;
    const messagesChronological = messages === prev.messages
      ? prev.messagesChronological
      : (messages.length ? [...messages].reverse() : EMPTY_MESSAGES);
    const runs = patch.runs ?? prev.runs;
    const uis = patch.uis ?? prev.uis;
    const cursor = "cursor" in patch ? patch.cursor : prev.cursor;
    const runsCursor = "runsCursor" in patch ? patch.runsCursor : prev.runsCursor;
    const hasOlder = Boolean(cursor);
    const loaded = patch.loaded ?? prev.loaded;
    const loadingOlder = patch.loadingOlder ?? prev.loadingOlder;
    const error = "error" in patch ? patch.error : prev.error;

    if (
      messages === prev.messages
      && runs === prev.runs
      && uis === prev.uis
      && cursor === prev.cursor
      && runsCursor === prev.runsCursor
      && hasOlder === prev.hasOlder
      && loaded === prev.loaded
      && loadingOlder === prev.loadingOlder
      && error === prev.error
    ) {
      return;
    }
    entry.snapshot = {
      threadId: prev.threadId,
      messages,
      messagesChronological,
      runs,
      uis,
      cursor,
      runsCursor,
      hasOlder,
      loaded,
      loadingOlder,
      error,
    };
    this.notify(prev.threadId);
  }

  private notify(threadId: string) {
    const set = this.listeners.get(threadId);
    if (!set || set.size === 0) return;
    for (const listener of set) listener();
  }

  getSnapshot = (threadId: ThreadId | undefined): ThreadDataSnapshot => {
    if (!threadId) return EMPTY_THREAD_DATA;
    return this.ensureEntry(threadId).snapshot;
  };

  subscribe = (threadId: ThreadId | undefined, listener: () => void): (() => void) => {
    if (!threadId) return () => undefined;
    this.ensureListening();
    this.ensureEntry(threadId);
    let set = this.listeners.get(threadId);
    if (!set) {
      set = new Set();
      this.listeners.set(threadId, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) {
        this.listeners.delete(threadId);
        this.evictIdle();
      }
    };
  };

  /**
   * Fetches messages, runs, and inline UIs for `threadId` in parallel and commits them in ONE update.
   * Deduplicates concurrent calls (so press-in `prefetchThread` and mount share a single fetch).
   */
  refresh(threadId: ThreadId): Promise<void> {
    this.ensureListening();
    const snap = this.pod.getSnapshot();
    if (snap.state !== "online") return Promise.resolve();
    const entry = this.ensureEntry(threadId, snap.revision);
    if (entry.inFlight) return entry.inFlight;
    const revision = snap.revision;
    const run = (async () => {
      const [messagesRes, runsRes, uisRes] = await Promise.allSettled([
        this.pod.rpc("threads.messages", messagePage(threadId)),
        this.pod.rpc("runs.list", runPage(threadId)),
        this.pod.callSystem("chats.uis", { threadId, includePayloads: true }),
      ]);
      if (this.pod.getSnapshot().revision !== revision || this.entries.get(threadId) !== entry) return;

      const patch: Partial<ThreadDataSnapshot> = {};
      if (messagesRes.status === "fulfilled") {
        this.chats.savePage(threadId, messagesRes.value.items);
        patch.messages = mergeMessages(entry.snapshot.messages, messagesRes.value.items);
        if (!entry.pagedOlder) patch.cursor = messagesRes.value.nextCursor;
        patch.loaded = true;
        patch.error = undefined;
      } else {
        const failure = messagesRes.reason;
        patch.error = failure instanceof Error ? failure.message : "Something went wrong";
      }
      if (runsRes.status === "fulfilled") {
        this.chats.saveRuns(runsRes.value.items);
        patch.runs = mergeRuns(entry.snapshot.runs, runsRes.value.items);
        if (!entry.pagedOlderRuns) patch.runsCursor = runsRes.value.nextCursor;
      }
      if (uisRes.status === "fulfilled") {
        this.chats.saveUis(uisRes.value.items);
        patch.uis = mergeUis(entry.snapshot.uis, uisRes.value.items);
      }
      this.commit(entry, patch);
    })().finally(() => {
      if (entry.inFlight === run) entry.inFlight = undefined;
    });
    entry.inFlight = run;
    return run;
  }

  /** Loads the next older page of messages (and matching older runs) in one update. */
  async loadOlder(threadId: ThreadId): Promise<void> {
    const snap = this.pod.getSnapshot();
    if (snap.state !== "online") return;
    const entry = this.ensureEntry(threadId, snap.revision);
    const { cursor, runsCursor, loadingOlder } = entry.snapshot;
    if (!cursor || loadingOlder) return;
    const revision = snap.revision;
    this.commit(entry, { loadingOlder: true });
    try {
      const [page, olderRuns] = await Promise.all([
        this.pod.rpc("threads.messages", messagePage(threadId, cursor)),
        runsCursor ? this.pod.rpc("runs.list", runPage(threadId, runsCursor)).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      if (this.pod.getSnapshot().revision !== revision || this.entries.get(threadId) !== entry) return;
      entry.pagedOlder = true;
      const patch: Partial<ThreadDataSnapshot> = {
        messages: mergeMessages(entry.snapshot.messages, page.items),
        cursor: page.nextCursor,
        loadingOlder: false,
        error: undefined,
      };
      if (olderRuns) {
        this.chats.saveRuns(olderRuns.items);
        entry.pagedOlderRuns = true;
        patch.runs = mergeRuns(entry.snapshot.runs, olderRuns.items);
        patch.runsCursor = olderRuns.nextCursor;
      }
      this.commit(entry, patch);
    } catch (failure) {
      if (this.entries.get(threadId) !== entry) return;
      this.commit(entry, {
        loadingOlder: false,
        error: failure instanceof Error ? failure.message : "Something went wrong",
      });
    }
  }

  /** Loads omitted tool inputs/outputs for one message and merges them in place. */
  loadDetails(threadId: ThreadId, messageId: MessageId): Promise<void> {
    const entry = this.ensureEntry(threadId);
    const existing = entry.detailLoads.get(messageId);
    if (existing) return existing;
    const revision = entry.revision;
    const load = this.pod.rpc("threads.message", messageDetails(threadId, messageId)).then(({ message }) => {
      if (this.pod.getSnapshot().revision !== revision || this.entries.get(threadId) !== entry) return;
      if (!entry.snapshot.messages.some((known) => known.id === messageId)) return;
      this.commit(entry, { messages: mergeMessages(entry.snapshot.messages, [message]) });
    }).finally(() => {
      entry.detailLoads.delete(messageId);
    });
    entry.detailLoads.set(messageId, load);
    return load;
  }

  private applyMessages(arrived: readonly ThreadMessage[]) {
    const grouped = new Map<string, ThreadMessage[]>();
    for (const message of arrived) {
      if (!this.entries.has(message.threadId)) continue;
      let list = grouped.get(message.threadId);
      if (!list) {
        list = [];
        grouped.set(message.threadId, list);
      }
      list.push(message);
    }
    for (const [threadId, batch] of grouped) {
      const entry = this.entries.get(threadId);
      if (!entry) continue;
      this.commit(entry, { messages: mergeMessages(entry.snapshot.messages, batch) });
    }
  }

  private applyRun(run: AgentRun) {
    const entry = this.entries.get(run.threadId);
    if (!entry) return;
    const prev = entry.snapshot.runs.find((candidate) => candidate.id === run.id);
    if (prev && sameValue(prev, run)) return;
    this.commit(entry, { runs: mergeRuns(entry.snapshot.runs, [run]) });
  }

  private applyUi(ui: ChatUi) {
    const entry = this.entries.get(ui.threadId);
    if (!entry) return;
    this.commit(entry, { uis: mergeUis(entry.snapshot.uis, [ui]) });
  }
}
