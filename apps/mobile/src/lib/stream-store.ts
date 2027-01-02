import { useMemo, useSyncExternalStore } from "react";
import {
  isTerminalRunStatus, NOBODY, REPLICATION_EVENT_LIMIT, RUN_CHECKING_TEXT, runningCallsText, runWaitingForComputer, runWaitingText,
  type AgentRun, type ChatUi, type HelmStreamEvent, type MessageOrder, type ModelConfig, type PodId, type RunComputer, type SecretRequest, type Thread, type ThreadId, type ThreadStatus, type ToolCall,
} from "@helm/protocol";
import { reconcileArray, reconcileRecord, reconcileStrings, sameValue } from "./equality";
import type { PodClient } from "./pod-client";
import { localTimezone } from "./timezone";
import { THREAD_LIST_LIMIT, applyThread, countUnread, reconcileThreadList, type ThreadList } from "./thread-list";

/** The slice of `PodClient` the live store needs (keeps the store unit-testable with a fake pod). */
export type StreamPod = Pick<PodClient, "onEvent" | "subscribe" | "getSnapshot" | "rpc" | "callSystem"> & {
  subscribeState?: PodClient["subscribeState"];
};

/** Assistant output streaming into a thread before `message.created` finalizes it. */
export interface LiveStream {
  messageId: string;
  runId: string;
  text: string;
  /** Tool calls with the character offset in `text` where each appeared (matches `LiveMessage.tools`). */
  tools: { at: number; call: ToolCall }[];
  /** Convenience flat view of `tools.map(t => t.call)` kept in sync for callers. */
  toolCalls: ToolCall[];
  /** Interleaved text/tool order matching stored `ThreadMessage.order`. */
  order?: MessageOrder;
  /** Inline UIs emitted for this live reply via `message.ui` or `message.live`. */
  uis?: ChatUi[];
  startedAt: number;
  updatedAt: number;
  /** The connection dropped: text is missing here unless the pod sends `message.live` (pods before it do not). */
  cut?: boolean;
}

export interface Badges {
  unreadThreads: number;
  needsYouThreads: number;
  activeRuns: number;
}

export interface StreamSnapshot {
  /** Pod revision this state belongs to. */
  revision: number;
  streamingByThread: Record<string, LiveStream>;
  /** Non-terminal runs (`queued`, `running`, `waiting_input`) by thread. */
  activeRunsByThread: Record<string, AgentRun>;
  /** The runs that wait for a thread's active one, the next one first. */
  queuedRunsByThread: Record<string, AgentRun[]>;
  /** Most recent run seen per thread (terminal or not), so the UI can offer Retry after a failure. */
  lastRunByThread: Record<string, AgentRun>;
  pendingSecrets: SecretRequest[];
  /** The chat lists, kept current by thread events. They outlive a disconnect, so chats stay readable offline. */
  threads: Partial<Record<ThreadStatus, ThreadList>>;
  /** Why the last chat list download failed (a new object per failure). */
  threadsError?: { message: string };
  badges: Badges;
  /** Display names for known pods (`mesh.pods.list`), kept stable across ticks unless changed. */
  podNamesById: Record<string, string>;
  /** Computers that are off or asleep: a run on one of them waits. */
  awayPods: readonly string[];
  /** Runs the connected pod holds still until the Hub answers (`run.checking`). */
  checkingRunIds: readonly string[];
  /** Inline UIs received live (`message.ui`) per thread so they appear before `chats.uis` refetches. */
  uisByThread: Record<string, ChatUi[]>;
  /** Live computer move for an active turn before its first message from the new pod arrives. */
  movedByThread: Record<string, { runId: string; from: PodId; to: PodId; back: boolean; seen: PodId[] }>;
  summaryAt?: number;
}

export interface ThreadRunState {
  activeRun?: AgentRun;
  lastRun?: AgentRun;
  /** Wait until `activeRun` is done. */
  queuedRuns?: AgentRun[];
  /** What the run does right now, in words (`runningCallsText`), and when the oldest of its commands started. */
  doing?: { text: string; since?: string };
  /** Live computer switch for the active turn, if it moved mid-run. */
  moved?: { from: PodId; to: PodId; back: boolean };
}

export interface ThreadLive extends ThreadRunState {
  live?: LiveStream;
  pendingSecrets: SecretRequest[];
  /** Live inline UIs received for this thread. */
  uis: ChatUi[];
}

export const ACTIVE_RUN_STATUSES = ["queued", "running", "waiting_input"] as const;
export const isActiveRun = (run: Pick<AgentRun, "status">) => !isTerminalRunStatus(run.status);
/** Streamed text deltas commit in ~50 ms steps from this single store so lists and rows never render per token. */
export const STREAM_DELTA_FLUSH_MS = 50;
const SUMMARY_DEBOUNCE_MS = 300;
/** A failed chat list download is tried again after this long. */
const THREADS_RETRY_MS = 10_000;
/** Bounds how long a change no event announced (a data import, or a gap in an older pod) can stay unseen. */
const RESYNC_MS = 5 * 60_000;
const emptyBadges: Badges = { unreadThreads: 0, needsYouThreads: 0, activeRuns: 0 };
const EMPTY_SECRETS: SecretRequest[] = [];
const EMPTY_UIS: ChatUi[] = [];
const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_RECORD: Record<string, never> = {};

const without = <T>(record: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
};

function countNeedsYou(snapshot: StreamSnapshot): number {
  const waiting = new Set<string>();
  for (const [threadId, run] of Object.entries(snapshot.activeRunsByThread)) {
    if (run.status === "waiting_input") waiting.add(threadId);
  }
  for (const secret of snapshot.pendingSecrets) {
    if (secret.threadId) waiting.add(secret.threadId);
  }
  return waiting.size;
}

function isCanceledFetchError(error: unknown): boolean {
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (msg.includes("pod request canceled") || msg.includes("pod connection changed")) {
      return true;
    }
  }
  return false;
}

function withBadges(snapshot: StreamSnapshot, patch: Partial<Badges> = {}): StreamSnapshot {
  const badges: Badges = {
    ...snapshot.badges,
    ...patch,
    activeRuns: Object.keys(snapshot.activeRunsByThread).length,
    needsYouThreads: countNeedsYou(snapshot),
  };
  // Every screen reads the badges: keep the object when no count changed, so they do not re-render.
  const same = (Object.keys(badges) as (keyof Badges)[]).every((key) => badges[key] === snapshot.badges[key]);
  return same ? snapshot : { ...snapshot, badges };
}

function addToChannel(map: Map<string, Set<() => void>>, key: string, listener: () => void): () => void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) map.delete(key);
  };
}

function notifySet(set: Set<() => void> | undefined) {
  if (!set || set.size === 0) return;
  for (const listener of set) listener();
}

function indexThreads(threads: StreamSnapshot["threads"]): Map<string, Thread> {
  const map = new Map<string, Thread>();
  for (const status of ["archived", "active"] as const) {
    const items = threads[status]?.items;
    if (!items) continue;
    for (let i = 0; i < items.length; i++) {
      map.set(items[i]!.id, items[i]!);
    }
  }
  return map;
}

function indexStreamingMessages(streamingByThread: Record<string, LiveStream>): Map<string, LiveStream> {
  const map = new Map<string, LiveStream>();
  for (const live of Object.values(streamingByThread)) {
    map.set(live.messageId, live);
  }
  return map;
}

/** One `threads.list` download. Events that arrive meanwhile are newer than its response. */
interface ThreadsLoad {
  promise?: Promise<void>;
  /** A second request made meanwhile: what prompted it may be missing from this response. */
  next?: Promise<void>;
}

export class HelmStreamStore {
  private snapshot: StreamSnapshot;
  private threadIndex: Map<string, Thread>;
  private streamByMessageId = new Map<string, LiveStream>();

  // Global listeners (legacy / useStreamSnapshot) + scoped channels so unrelated hooks never wake up.
  private listeners = new Set<() => void>();
  private badgesListeners = new Set<() => void>();
  private activeRunsListeners = new Set<() => void>();
  private lastRunsListeners = new Set<() => void>();
  private secretsListeners = new Set<() => void>();
  private podMetaListeners = new Set<() => void>();
  private threadListListeners = new Map<ThreadStatus, Set<() => void>>();
  private threadStreamListeners = new Map<string, Set<() => void>>();
  private messageStreamListeners = new Map<string, Set<() => void>>();
  private streamingIdListeners = new Map<string, Set<() => void>>();
  private threadRunListeners = new Map<string, Set<() => void>>();
  private threadSecretsListeners = new Map<string, Set<() => void>>();
  private threadMetaListeners = new Map<string, Set<() => void>>();
  private threadLiveListeners = new Map<string, Set<() => void>>();
  private threadRowListeners = new Map<string, Set<() => void>>();

  // Buffered deltas for ~50 ms batching.
  private pendingStreams = new Map<string, LiveStream>();
  private deltaTimer?: ReturnType<typeof setTimeout>;
  private deltaCooldown = false;

  private unsubscribe: (() => void)[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private dirty = false;
  private loads: Partial<Record<ThreadStatus, ThreadsLoad>> = {};
  private threadsTimer?: ReturnType<typeof setTimeout>;
  private threadsDueAt = 0;
  /** Lists `threadsTimer` will download, unless a download starts sooner. */
  private threadsDue = new Set<ThreadStatus>();
  private archivedWatchers = 0;
  /** Thread changes seen while a request is in flight, one array per request. */
  private recorders = new Set<Thread[]>();
  /** Changes that a thread event should follow, by thread or task id. */
  private expected = new Map<string, ReturnType<typeof setTimeout>>();
  private syncPhases = new Map<string, string>();
  private resyncAt = 0;
  private podState: string;
  private podStreaming: boolean;

  constructor(
    private readonly pod: StreamPod,
    private readonly debounceMs = SUMMARY_DEBOUNCE_MS,
    private readonly retryMs = THREADS_RETRY_MS,
    /** Chats kept on the phone, shown until the pod's answer. */
    private readonly saved: () => { threads: Thread[]; runs: AgentRun[] } | undefined = () => undefined,
    /** Streamed text delta batch window in ms (default ~50 ms). */
    private readonly deltaFlushMs = STREAM_DELTA_FLUSH_MS,
  ) {
    const current = pod.getSnapshot();
    this.snapshot = this.empty(current.revision);
    this.threadIndex = indexThreads(this.snapshot.threads);
    this.podState = current.state;
    this.podStreaming = current.streaming;
  }

  getSnapshot = () => this.snapshot;

  /** O(1) lookup for a thread in the active or archived lists. */
  getThread = (threadId: string | undefined): Thread | undefined =>
    threadId ? this.threadIndex.get(threadId) : undefined;

  /** Current streamed text for one message id ("" when not streaming). */
  getStreamingText = (messageId: string | undefined): string =>
    messageId ? (this.streamByMessageId.get(messageId)?.text ?? "") : "";

  /** Current streaming message id for one thread, if a live reply is in flight. */
  getStreamingMessageId = (threadId: string | undefined): string | undefined =>
    threadId ? this.snapshot.streamingByThread[threadId]?.messageId : undefined;

  /** Current live stream for one thread, if any. */
  getStreamingMessage = (threadId: string | undefined): LiveStream | undefined =>
    threadId ? this.snapshot.streamingByThread[threadId] : undefined;

  /** Global subscription (notified on every committed snapshot change). */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Scoped subscriptions that only fire when their specific slice changed. */
  subscribeBadges = (listener: () => void) => {
    this.badgesListeners.add(listener);
    return () => { this.badgesListeners.delete(listener); };
  };
  subscribeActiveRuns = (listener: () => void) => {
    this.activeRunsListeners.add(listener);
    return () => { this.activeRunsListeners.delete(listener); };
  };
  subscribeLastRuns = (listener: () => void) => {
    this.lastRunsListeners.add(listener);
    return () => { this.lastRunsListeners.delete(listener); };
  };
  subscribePendingSecrets = (listener: () => void) => {
    this.secretsListeners.add(listener);
    return () => { this.secretsListeners.delete(listener); };
  };
  subscribePodMeta = (listener: () => void) => {
    this.podMetaListeners.add(listener);
    return () => { this.podMetaListeners.delete(listener); };
  };
  subscribeThreadList = (status: ThreadStatus, listener: () => void) => {
    let set = this.threadListListeners.get(status);
    if (!set) {
      set = new Set();
      this.threadListListeners.set(status, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.threadListListeners.delete(status);
    };
  };
  subscribeThreadStream = (threadId: string | undefined, listener: () => void) =>
    threadId ? addToChannel(this.threadStreamListeners, threadId, listener) : () => undefined;
  subscribeMessageStream = (messageId: string | undefined, listener: () => void) =>
    messageId ? addToChannel(this.messageStreamListeners, messageId, listener) : () => undefined;
  subscribeStreamingId = (threadId: string | undefined, listener: () => void) =>
    threadId ? addToChannel(this.streamingIdListeners, threadId, listener) : () => undefined;
  subscribeThreadRun = (threadId: string | undefined, listener: () => void) =>
    threadId ? addToChannel(this.threadRunListeners, threadId, listener) : () => undefined;
  subscribeThreadSecrets = (threadId: string | undefined, listener: () => void) =>
    threadId ? addToChannel(this.threadSecretsListeners, threadId, listener) : () => undefined;
  subscribeThreadMeta = (threadId: string | undefined, listener: () => void) =>
    threadId ? addToChannel(this.threadMetaListeners, threadId, listener) : () => undefined;
  subscribeThreadLive = (threadId: string | undefined, listener: () => void) =>
    threadId ? addToChannel(this.threadLiveListeners, threadId, listener) : () => undefined;
  subscribeThreadRow = (threadId: string | undefined, listener: () => void) =>
    threadId ? addToChannel(this.threadRowListeners, threadId, listener) : () => undefined;

  private empty(revision: number): StreamSnapshot {
    const saved = this.saved();
    const active = saved && { items: saved.threads, more: false };
    return {
      revision, streamingByThread: EMPTY_RECORD, activeRunsByThread: EMPTY_RECORD, queuedRunsByThread: EMPTY_RECORD,
      // Whether a run still goes on, only the pod knows.
      lastRunByThread: saved?.runs.length
        ? Object.fromEntries(saved.runs.filter((run) => !isActiveRun(run)).map((run) => [run.threadId, run]))
        : EMPTY_RECORD,
      pendingSecrets: EMPTY_SECRETS, threads: active ? { active } : {},
      badges: active ? { ...emptyBadges, unreadThreads: countUnread(active) } : emptyBadges,
      podNamesById: EMPTY_RECORD, awayPods: EMPTY_STRINGS, checkingRunIds: EMPTY_STRINGS,
      uisByThread: EMPTY_RECORD, movedByThread: EMPTY_RECORD,
    };
  }

  private set(next: StreamSnapshot) {
    if (next === this.snapshot) return;
    const prev = this.snapshot;
    const prevThreadIndex = this.threadIndex;
    const prevStreamByMessage = this.streamByMessageId;
    this.snapshot = next;
    if (prev.threads !== next.threads) this.threadIndex = indexThreads(next.threads);
    if (prev.streamingByThread !== next.streamingByThread) this.streamByMessageId = indexStreamingMessages(next.streamingByThread);
    this.notify(prev, next, prevThreadIndex, prevStreamByMessage);
  }

  private notify(
    prev: StreamSnapshot,
    next: StreamSnapshot,
    prevThreadIndex: Map<string, Thread>,
    prevStreamByMessage: Map<string, LiveStream>,
  ) {
    if (prev.badges !== next.badges) notifySet(this.badgesListeners);
    if (prev.activeRunsByThread !== next.activeRunsByThread) notifySet(this.activeRunsListeners);
    if (prev.lastRunByThread !== next.lastRunByThread) notifySet(this.lastRunsListeners);
    if (prev.pendingSecrets !== next.pendingSecrets) notifySet(this.secretsListeners);

    const podMetaChanged = prev.podNamesById !== next.podNamesById
      || prev.awayPods !== next.awayPods
      || prev.checkingRunIds !== next.checkingRunIds;
    if (podMetaChanged) notifySet(this.podMetaListeners);

    const errorChanged = prev.threadsError !== next.threadsError;
    if (prev.threads !== next.threads || errorChanged) {
      for (const status of ["active", "archived"] as const) {
        if (prev.threads[status] !== next.threads[status] || errorChanged) {
          notifySet(this.threadListListeners.get(status));
        }
      }
    }

    // Track per-thread notifications without scanning unaffected threads.
    const liveNotify = new Set<string>();
    const runNotify = new Set<string>();
    const rowNotify = new Set<string>();

    if (prev.streamingByThread !== next.streamingByThread) {
      const changedStreamThreads = new Set<string>();
      for (const id of Object.keys(prev.streamingByThread)) {
        if (prev.streamingByThread[id] !== next.streamingByThread[id]) changedStreamThreads.add(id);
      }
      for (const id of Object.keys(next.streamingByThread)) {
        if (prev.streamingByThread[id] !== next.streamingByThread[id]) changedStreamThreads.add(id);
      }
      for (const threadId of changedStreamThreads) {
        const before = prev.streamingByThread[threadId];
        const after = next.streamingByThread[threadId];
        notifySet(this.threadStreamListeners.get(threadId));
        liveNotify.add(threadId);
        if (before?.messageId !== after?.messageId) {
          notifySet(this.streamingIdListeners.get(threadId));
        }
        if (before?.toolCalls !== after?.toolCalls) {
          const prevDoing = before && runningCallsText(before.toolCalls);
          const nextDoing = after && runningCallsText(after.toolCalls);
          if (!sameValue(prevDoing, nextDoing)) runNotify.add(threadId);
        }
      }
      if (this.messageStreamListeners.size > 0) {
        for (const [messageId, listeners] of this.messageStreamListeners) {
          const prevText = prevStreamByMessage.get(messageId)?.text ?? "";
          const nextText = this.streamByMessageId.get(messageId)?.text ?? "";
          if (prevText !== nextText) notifySet(listeners);
        }
      }
    }

    const collectRecordDiff = (a: Record<string, unknown>, b: Record<string, unknown>, target: Set<string>, alsoRow?: Set<string>) => {
      if (a === b) return;
      for (const id of Object.keys(a)) {
        if (a[id] !== b[id]) {
          target.add(id);
          alsoRow?.add(id);
        }
      }
      for (const id of Object.keys(b)) {
        if (a[id] !== b[id]) {
          target.add(id);
          alsoRow?.add(id);
        }
      }
    };

    collectRecordDiff(prev.activeRunsByThread, next.activeRunsByThread, runNotify, rowNotify);
    collectRecordDiff(prev.lastRunByThread, next.lastRunByThread, runNotify, rowNotify);
    collectRecordDiff(prev.queuedRunsByThread, next.queuedRunsByThread, runNotify);
    collectRecordDiff(prev.movedByThread, next.movedByThread, runNotify);
    collectRecordDiff(prev.uisByThread, next.uisByThread, liveNotify);

    if (prev.pendingSecrets !== next.pendingSecrets) {
      const secretThreads = new Set<string>();
      for (const req of prev.pendingSecrets) if (req.threadId) secretThreads.add(req.threadId);
      for (const req of next.pendingSecrets) if (req.threadId) secretThreads.add(req.threadId);
      for (const threadId of secretThreads) {
        const before = prev.pendingSecrets.filter((r) => r.threadId === threadId);
        const after = next.pendingSecrets.filter((r) => r.threadId === threadId);
        if (!sameValue(before, after)) {
          notifySet(this.threadSecretsListeners.get(threadId));
          liveNotify.add(threadId);
          rowNotify.add(threadId);
        }
      }
    }

    if (prev.threads !== next.threads) {
      for (const [threadId, prevThread] of prevThreadIndex) {
        if (this.threadIndex.get(threadId) !== prevThread) {
          notifySet(this.threadMetaListeners.get(threadId));
          rowNotify.add(threadId);
        }
      }
      for (const [threadId, nextThread] of this.threadIndex) {
        if (prevThreadIndex.get(threadId) !== nextThread) {
          notifySet(this.threadMetaListeners.get(threadId));
          rowNotify.add(threadId);
        }
      }
    }

    if (podMetaChanged) {
      // Only rows with an active run can change their pause text when pod availability/checking changes.
      for (const threadId of Object.keys(next.activeRunsByThread)) rowNotify.add(threadId);
      for (const threadId of Object.keys(prev.activeRunsByThread)) rowNotify.add(threadId);
    }

    for (const threadId of runNotify) {
      notifySet(this.threadRunListeners.get(threadId));
      liveNotify.add(threadId);
    }
    for (const threadId of liveNotify) notifySet(this.threadLiveListeners.get(threadId));
    for (const threadId of rowNotify) notifySet(this.threadRowListeners.get(threadId));

    notifySet(this.listeners);
  }

  /** Commits any buffered streamed text deltas immediately (used internally before non-delta events and in tests). */
  flushStreaming(threadId?: string) {
    if (this.pendingStreams.size === 0) return;
    if (threadId !== undefined) {
      const pending = this.pendingStreams.get(threadId);
      if (!pending) return;
      this.pendingStreams.delete(threadId);
      this.set({
        ...this.snapshot,
        streamingByThread: { ...this.snapshot.streamingByThread, [threadId]: pending },
      });
      return;
    }
    const nextStreaming = { ...this.snapshot.streamingByThread };
    for (const [id, live] of this.pendingStreams) {
      nextStreaming[id] = live;
    }
    this.pendingStreams.clear();
    this.set({ ...this.snapshot, streamingByThread: nextStreaming });
  }

  private onDeltaTimer() {
    this.deltaTimer = undefined;
    if (this.pendingStreams.size > 0) {
      this.flushStreaming();
      this.deltaCooldown = true;
      this.deltaTimer = setTimeout(() => this.onDeltaTimer(), this.deltaFlushMs);
    } else {
      this.deltaCooldown = false;
    }
  }

  private clearDeltaBuffer() {
    clearTimeout(this.deltaTimer);
    this.deltaTimer = undefined;
    this.deltaCooldown = false;
    this.pendingStreams.clear();
  }

  start() {
    if (this.unsubscribe.length) return;
    const subPod = this.pod.subscribeState ?? this.pod.subscribe;
    this.unsubscribe = [
      this.pod.onEvent((event) => this.handle(event)),
      subPod(() => this.onPodChange()),
    ];
    this.onPodChange();
    if (this.pod.getSnapshot().state === "online") this.scheduleFullRefresh();
  }

  stop() {
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    this.clearTimers();
    this.clearDeltaBuffer();
  }

  private clearTimers() {
    clearTimeout(this.timer);
    clearTimeout(this.threadsTimer);
    this.threadsTimer = undefined;
    this.threadsDue.clear();
    this.expected.forEach((timer) => clearTimeout(timer));
    this.expected.clear();
  }

  /** Drops in-memory inline views (e.g. company app snapshots) on sign-out, disable, or disconnect. */
  clearCompanyViews() {
    if (Object.keys(this.snapshot.uisByThread).length === 0) return;
    this.set({ ...this.snapshot, uisByThread: EMPTY_RECORD });
  }

  /** Drops every cached chat list, stream, run, secret, and computer name from memory (sign-out / disconnect). */
  clearAll() {
    this.clearTimers();
    this.clearDeltaBuffer();
    this.dirty = false;
    this.loads = {};
    this.syncPhases.clear();
    const { revision } = this.pod.getSnapshot();
    this.set({
      revision,
      streamingByThread: EMPTY_RECORD,
      activeRunsByThread: EMPTY_RECORD,
      queuedRunsByThread: EMPTY_RECORD,
      lastRunByThread: EMPTY_RECORD,
      pendingSecrets: EMPTY_SECRETS,
      threads: {},
      badges: emptyBadges,
      podNamesById: EMPTY_RECORD,
      awayPods: EMPTY_STRINGS,
      checkingRunIds: EMPTY_STRINGS,
      uisByThread: EMPTY_RECORD,
      movedByThread: EMPTY_RECORD,
    });
  }

  /** Clears all live state (pod switch or disconnect). Only a pod switch drops the chat lists and machine names. */
  reset() {
    this.clearTimers();
    this.clearDeltaBuffer();
    this.dirty = false;
    // A download from before the gap may hang until it times out: do not wait for it or use it.
    this.loads = {};
    const { revision } = this.pod.getSnapshot();
    const switched = revision !== this.snapshot.revision;
    if (switched) this.syncPhases.clear();
    const base = this.empty(revision);
    if (switched) {
      this.set(base);
      return;
    }
    // Preserve references for fields that were already empty/identical on disconnect.
    const prev = this.snapshot;
    const nextLastRuns = reconcileRecord(prev.lastRunByThread, base.lastRunByThread);
    const nextBadges = sameValue(prev.badges, base.badges) ? prev.badges : base.badges;
    const next: StreamSnapshot = {
      revision,
      streamingByThread: Object.keys(prev.streamingByThread).length ? EMPTY_RECORD : prev.streamingByThread,
      activeRunsByThread: Object.keys(prev.activeRunsByThread).length ? EMPTY_RECORD : prev.activeRunsByThread,
      queuedRunsByThread: Object.keys(prev.queuedRunsByThread).length ? EMPTY_RECORD : prev.queuedRunsByThread,
      lastRunByThread: nextLastRuns,
      pendingSecrets: prev.pendingSecrets.length ? EMPTY_SECRETS : prev.pendingSecrets,
      threads: prev.threads,
      threadsError: undefined,
      badges: nextBadges,
      podNamesById: prev.podNamesById,
      awayPods: prev.awayPods.length ? EMPTY_STRINGS : prev.awayPods,
      checkingRunIds: prev.checkingRunIds.length ? EMPTY_STRINGS : prev.checkingRunIds,
      uisByThread: Object.keys(prev.uisByThread).length ? EMPTY_RECORD : prev.uisByThread,
      movedByThread: Object.keys(prev.movedByThread).length ? EMPTY_RECORD : prev.movedByThread,
    };
    const unchanged = next.streamingByThread === prev.streamingByThread
      && next.activeRunsByThread === prev.activeRunsByThread
      && next.queuedRunsByThread === prev.queuedRunsByThread
      && next.lastRunByThread === prev.lastRunByThread
      && next.pendingSecrets === prev.pendingSecrets
      && next.threadsError === prev.threadsError
      && next.badges === prev.badges
      && next.awayPods === prev.awayPods
      && next.checkingRunIds === prev.checkingRunIds
      && next.uisByThread === prev.uisByThread
      && next.movedByThread === prev.movedByThread;
    if (!unchanged) this.set(next);
  }

  private onPodChange() {
    const pod = this.pod.getSnapshot();
    const previousState = this.podState;
    const previousStreaming = this.podStreaming;
    this.podState = pod.state;
    this.podStreaming = pod.streaming;
    if (pod.revision !== this.snapshot.revision) {
      this.reset();
      if (pod.state === "online") this.scheduleFullRefresh();
      return;
    }
    if (pod.state !== "online" && previousState === "online") {
      this.reset();
      return;
    }
    if (pod.streaming && !previousStreaming) {
      this.flushStreaming();
      if (Object.keys(this.snapshot.streamingByThread).length) {
        const cut = Object.entries(this.snapshot.streamingByThread).map(([id, live]) => [id, { ...live, cut: true }] as const);
        this.set({ ...this.snapshot, streamingByThread: Object.fromEntries(cut) });
      }
    }
    // Recovered, or the live stream (re)connected: events may have been missed.
    if (pod.state === "online" && (previousState !== "online" || (pod.streaming && !previousStreaming))) this.scheduleFullRefresh();
  }

  /** Applies one live stream event. Public so tests and optimistic UI can feed events directly. */
  handle(event: HelmStreamEvent) {
    const state = this.snapshot;
    const now = Date.now();
    if (this.resyncAt && now >= this.resyncAt) this.scheduleFullRefresh();
    switch (event.type) {
      case "message.delta": {
        const entry = this.pendingStreams.get(event.threadId) ?? state.streamingByThread[event.threadId];
        const sameMsg = Boolean(entry && entry.messageId === event.messageId);
        const added = (sameMsg && entry!.cut ? " […] " : "") + event.delta;
        const next: LiveStream = sameMsg
          ? {
              ...entry!,
              text: entry!.text + added,
              order: appendTextOrder(entry!.order, added.length),
              updatedAt: now,
              cut: undefined,
            }
          : {
              messageId: event.messageId,
              runId: event.runId,
              text: event.delta,
              tools: [],
              toolCalls: [],
              order: event.delta.length ? [{ text: event.delta.length }] : undefined,
              startedAt: now,
              updatedAt: now,
            };
        this.pendingStreams.set(event.threadId, next);
        const isNewMessage = state.streamingByThread[event.threadId]?.messageId !== event.messageId;
        if (this.deltaFlushMs <= 0 || isNewMessage || !this.deltaCooldown) {
          this.flushStreaming();
          if (this.deltaFlushMs > 0 && !this.deltaCooldown) {
            this.deltaCooldown = true;
            this.deltaTimer = setTimeout(() => this.onDeltaTimer(), this.deltaFlushMs);
          }
        }
        return;
      }
      case "message.live": {
        this.pendingStreams.clear();
        const streamingByThread: Record<string, LiveStream> = {};
        let uisByThread = state.uisByThread;
        // The newest reply of a thread comes last.
        for (const { threadId, runId, messageId, text, tools, order, uis } of event.messages) {
          const entry = state.streamingByThread[threadId];
          const known = entry?.messageId === messageId ? entry : undefined;
          const mappedTools = tools.map(({ at, call }) => {
            const had = known?.toolCalls.find((candidate) => candidate.id === call.id);
            // The pod leaves out large values. Those of a finished call no longer change.
            const merged = call.omitted && had && call.finishedAt && had.finishedAt === call.finishedAt ? had : call;
            return { at, call: merged };
          });
          const mergedUis = uis?.length ? mergeUiList(known?.uis, uis) : known?.uis;
          if (uis?.length) {
            const nextThreadUis = mergeUiList(uisByThread[threadId], uis);
            if (nextThreadUis !== uisByThread[threadId]) {
              uisByThread = { ...uisByThread, [threadId]: nextThreadUis };
            }
          }
          const nextLive: LiveStream = {
            messageId,
            runId,
            text,
            tools: mappedTools,
            toolCalls: mappedTools.map((t) => t.call),
            ...(order?.length && { order }),
            ...(mergedUis?.length && { uis: mergedUis }),
            startedAt: known?.startedAt ?? now,
            updatedAt: now,
          };
          // Preserve existing live stream reference if nothing observable changed on reconnect.
          if (known && !known.cut
            && known.text === nextLive.text
            && sameValue(known.tools, nextLive.tools)
            && sameValue(known.order, nextLive.order)
            && sameValue(known.uis, nextLive.uis)) {
            streamingByThread[threadId] = known;
          } else {
            streamingByThread[threadId] = nextLive;
          }
        }
        const reconciledStreaming = Object.keys(streamingByThread).length === 0 && Object.keys(state.streamingByThread).length === 0
          ? state.streamingByThread
          : reconcileRecord(state.streamingByThread, streamingByThread);
        if (reconciledStreaming !== state.streamingByThread || uisByThread !== state.uisByThread) {
          this.set({ ...state, streamingByThread: reconciledStreaming, uisByThread });
        }
        return;
      }
      case "message.tool_call": {
        const entry = this.pendingStreams.get(event.threadId) ?? state.streamingByThread[event.threadId];
        this.pendingStreams.delete(event.threadId);
        const base: LiveStream = entry && entry.messageId === event.messageId
          ? entry
          : { messageId: event.messageId, runId: event.runId, text: "", tools: [], toolCalls: [], startedAt: now, updatedAt: now };
        const index = base.tools.findIndex((item) => item.call.id === event.toolCall.id);
        const at = typeof event.at === "number" ? event.at : base.text.length;
        if (index !== -1 && base === state.streamingByThread[event.threadId] && sameValue(base.tools[index]!.call, event.toolCall)) {
          return;
        }
        const tools = index === -1
          ? [...base.tools, { at, call: event.toolCall }]
          : base.tools.map((item, position) => position === index ? { ...item, call: event.toolCall } : item);
        const order = index === -1 ? appendToolOrder(base.order, event.toolCall.id, base.text.length) : base.order;
        this.set({
          ...state,
          streamingByThread: {
            ...state.streamingByThread,
            [event.threadId]: { ...base, tools, toolCalls: tools.map((t) => t.call), order, updatedAt: now },
          },
        });
        return;
      }
      case "message.ui": {
        const ui = event.ui;
        const existingUis = state.uisByThread[ui.threadId];
        const nextThreadUis = mergeUiList(existingUis, [ui]);
        let streamingByThread = state.streamingByThread;
        const live = this.pendingStreams.get(ui.threadId) ?? streamingByThread[ui.threadId];
        if (live && (!ui.runId || ui.runId === live.runId)) {
          this.pendingStreams.delete(ui.threadId);
          const nextLiveUis = mergeUiList(live.uis, [ui]);
          if (nextLiveUis !== live.uis || live !== streamingByThread[ui.threadId]) {
            streamingByThread = {
              ...streamingByThread,
              [ui.threadId]: { ...live, uis: nextLiveUis, updatedAt: now },
            };
          }
        }
        if (nextThreadUis === existingUis && streamingByThread === state.streamingByThread) return;
        this.set({
          ...state,
          streamingByThread,
          uisByThread: nextThreadUis === existingUis ? state.uisByThread : { ...state.uisByThread, [ui.threadId]: nextThreadUis },
        });
        return;
      }
      case "message.created": {
        const message = event.message;
        const pending = this.pendingStreams.get(message.threadId);
        const entry = pending ?? state.streamingByThread[message.threadId];
        const moved = state.movedByThread[message.threadId];
        const clearStream = Boolean(entry && (message.id === entry.messageId || message.authorType === "agent"));
        const clearMoved = Boolean(moved && message.authorType === "agent" && message.podId === moved.to);
        if (clearStream) this.pendingStreams.delete(message.threadId);
        if ((clearStream && message.threadId in state.streamingByThread) || clearMoved) {
          this.set({
            ...state,
            streamingByThread: clearStream
              ? without(state.streamingByThread, message.threadId)
              : state.streamingByThread,
            movedByThread: clearMoved ? without(state.movedByThread, message.threadId) : state.movedByThread,
          });
        }
        // Older pods announce a message in a task's thread without the thread, whose unread count it raised.
        this.expectThread(message.threadId, () => true);
        return;
      }
      case "run.started":
      case "run.updated":
      case "run.finished": {
        const known = state.activeRunsByThread[event.run.threadId];
        this.applyRun(event.run);
        // Progress text and token counts arrive with every tool call; `applyRun` already shows them.
        if (known?.id !== event.run.id || known.status !== event.run.status) this.scheduleRefresh();
        return;
      }
      case "run.computers":
        this.set(withComputers(state, event.computers));
        return;
      case "run.checking": {
        const nextIds = reconcileStrings(state.checkingRunIds, event.runIds);
        if (nextIds !== state.checkingRunIds) this.set({ ...state, checkingRunIds: nextIds });
        return;
      }
      case "secret_request.created":
      case "secret_request.resolved": {
        const request = event.request;
        const others = state.pendingSecrets.filter((pending) => pending.id !== request.id);
        const rawNext = request.status === "pending" ? [request, ...others] : others;
        const pendingSecrets = reconcileArray(state.pendingSecrets, rawNext, (item) => item.id);
        if (pendingSecrets !== state.pendingSecrets) this.set(withBadges({ ...state, pendingSecrets }));
        return;
      }
      case "thread.created":
      case "thread.updated":
        clearTimeout(this.expected.get(event.thread.id));
        this.expected.delete(event.thread.id);
        this.applyThread(event.thread);
        return;
      case "task.updated": {
        const { task, changed } = event;
        // Landing a task archives its side chats, which not every path announces.
        if (changed.includes("status") && (task.status === "shipped" || task.status === "archived")) {
          this.expectThread(task.id, () => Boolean(this.snapshot.threads.archived
            || this.snapshot.threads.active?.items.some((thread) => thread.taskId === task.id && thread.autoArchiveOnTaskLand)));
        }
        this.scheduleRefresh();
        return;
      }
      case "task.created":
        this.scheduleRefresh();
        return;
      case "mesh.sync.progress": {
        const { peerUrl, phase, pulledOps, appliedOps } = event.progress;
        const finished = phase === "idle" && this.syncPhases.get(peerUrl) !== "idle";
        this.syncPhases.set(peerUrl, phase);
        // A pod applies a big batch from another pod without task or thread events.
        if (finished && appliedOps > 0 && pulledOps > REPLICATION_EVENT_LIMIT) this.scheduleFullRefresh();
        return;
      }
      default:
        return;
    }
  }

  private applyRun(run: AgentRun) {
    const state = this.snapshot;
    const previous = state.lastRunByThread[run.threadId];
    const terminal = isTerminalRunStatus(run.status);
    const active = state.activeRunsByThread[run.threadId];
    const queued = state.queuedRunsByThread[run.threadId] ?? [];
    const queue = (runs: AgentRun[]) => runs.length ? { ...state.queuedRunsByThread, [run.threadId]: runs } : without(state.queuedRunsByThread, run.threadId);
    // A run behind the one that goes on changes nothing but what waits.
    if (active && active.id !== run.id && active.status !== "queued" && (run.status === "queued" || (terminal && queued.some(({ id }) => id === run.id)))) {
      const others = queued.filter(({ id }) => id !== run.id);
      const nextQueued = terminal ? others : [...others, run].sort((a, b) => a.id < b.id ? -1 : 1);
      const reconciledQueued = reconcileArray(queued, nextQueued, (r) => r.id);
      if (reconciledQueued === queued) return;
      this.set({ ...state, queuedRunsByThread: queue(reconciledQueued) });
      return;
    }
    // A late terminal update for an older run must not hide the newer run that is still active.
    if (previous && previous.id !== run.id && !isTerminalRunStatus(previous.status) && terminal) return;

    // Equal run already recorded: keep identity and skip notifying.
    if (!terminal && active && sameValue(active, run) && previous && sameValue(previous, run)) return;
    if (terminal && !active && previous && sameValue(previous, run) && !(run.threadId in state.streamingByThread) && !(run.threadId in state.movedByThread)) {
      return;
    }

    const activeRunsByThread = !terminal
      ? (active && sameValue(active, run) ? state.activeRunsByThread : { ...state.activeRunsByThread, [run.threadId]: run })
      : active && active.id !== run.id ? state.activeRunsByThread
      : queued[0] ? { ...state.activeRunsByThread, [run.threadId]: queued[0] } : without(state.activeRunsByThread, run.threadId);
    const began = activeRunsByThread[run.threadId]?.id;
    const queuedRunsByThread = queued.some(({ id }) => id === began) ? queue(queued.filter(({ id }) => id !== began)) : state.queuedRunsByThread;
    const pendingLive = this.pendingStreams.get(run.threadId);
    const live = pendingLive ?? state.streamingByThread[run.threadId];
    const clearLive = terminal && (!live || live.runId === run.id);
    if (clearLive) this.pendingStreams.delete(run.threadId);
    const streamingByThread = clearLive
      ? without(state.streamingByThread, run.threadId)
      : state.streamingByThread;
    let movedByThread = state.movedByThread;
    if (terminal) {
      if (movedByThread[run.threadId]?.runId === run.id) movedByThread = without(movedByThread, run.threadId);
    } else if (active && active.id === run.id && active.podId && run.podId && active.podId !== run.podId && active.podId !== NOBODY && run.podId !== NOBODY) {
      const prevMoved = movedByThread[run.threadId];
      const seen = prevMoved?.runId === run.id ? prevMoved.seen : [active.podId];
      const back = seen.includes(run.podId);
      movedByThread = {
        ...movedByThread,
        [run.threadId]: { runId: run.id, from: active.podId, to: run.podId, back, seen: back ? seen : [...seen, run.podId] },
      };
    }
    const lastRunByThread = previous && sameValue(previous, run)
      ? state.lastRunByThread
      : { ...state.lastRunByThread, [run.threadId]: run };
    if (
      activeRunsByThread === state.activeRunsByThread
      && queuedRunsByThread === state.queuedRunsByThread
      && streamingByThread === state.streamingByThread
      && movedByThread === state.movedByThread
      && lastRunByThread === state.lastRunByThread
    ) {
      return;
    }
    this.set(withBadges({
      ...state, activeRunsByThread, queuedRunsByThread, streamingByThread, movedByThread, lastRunByThread,
    }));
  }

  /**
   * Downloads the chat lists unless a thread event arrives first, or `stale` finds nothing to correct.
   * Waits well past the debounce: the event is usually the next frame, but a busy phone reads it late.
   */
  private expectThread(id: string, stale: () => boolean) {
    if (this.expected.has(id)) return;
    this.expected.set(id, setTimeout(() => {
      this.expected.delete(id);
      if (stale()) this.scheduleThreads();
    }, this.debounceMs * 5));
  }

  private setThreads(status: ThreadStatus, list: ThreadList, clearError = false) {
    const prev = this.snapshot.threads[status];
    const reconciled = reconcileThreadList(prev, list);
    const dropError = clearError && Boolean(this.snapshot.threadsError);
    const nextUnread = status === "active" ? countUnread(reconciled) : this.snapshot.badges.unreadThreads;
    if (reconciled === prev && !dropError && nextUnread === this.snapshot.badges.unreadThreads) return;
    const threads = reconciled === prev ? this.snapshot.threads : { ...this.snapshot.threads, [status]: reconciled };
    const next: StreamSnapshot = {
      ...this.snapshot,
      threads,
      ...(dropError && { threadsError: undefined }),
    };
    this.set(withBadges(next, status === "active" ? { unreadThreads: nextUnread } : {}));
  }

  private applyThread(thread: Thread) {
    this.recorders.forEach((recorder) => recorder.push(thread));
    for (const status of ["active", "archived"] as const) {
      const current = this.snapshot.threads[status];
      if (!current) continue;
      const { list, incomplete } = applyThread(current, status, thread);
      this.setThreads(status, list);
      if (incomplete) this.scheduleThreads();
    }
  }

  private scheduleThreads(delayMs = this.debounceMs, lists: ThreadStatus[] = this.archivedWatchers ? ["active", "archived"] : ["active"]) {
    for (const status of lists) this.threadsDue.add(status);
    const dueAt = Date.now() + delayMs;
    if (this.threadsTimer && this.threadsDueAt <= dueAt) return;
    clearTimeout(this.threadsTimer);
    this.threadsDueAt = dueAt;
    this.threadsTimer = setTimeout(() => {
      this.threadsTimer = undefined;
      for (const status of [...this.threadsDue]) void this.refreshThreads(status);
      this.threadsDue.clear();
    }, delayMs);
  }

  /**
   * Downloads a chat list. Needed only when events cannot keep it current: on connect, after a stream
   * gap, when a thread leaves a full page, or when the owner pulls to refresh. Never rejects.
   */
  refreshThreads(status: ThreadStatus): Promise<void> {
    const pod = this.pod.getSnapshot();
    if (pod.state !== "online" || pod.revision !== this.snapshot.revision) return Promise.resolve();
    const current = this.loads[status];
    if (current) {
      return current.next ??= current.promise!.then(() => this.loads[status]?.promise ?? this.refreshThreads(status));
    }
    this.threadsDue.delete(status);
    // Nothing left for the timer to download.
    if (!this.threadsDue.size) {
      clearTimeout(this.threadsTimer);
      this.threadsTimer = undefined;
    }
    const load: ThreadsLoad = {};
    this.loads[status] = load;
    return load.promise = this.fetchThreads(status, load);
  }

  private async fetchThreads(status: ThreadStatus, load: ThreadsLoad) {
    const newer: Thread[] = [];
    this.recorders.add(newer);
    try {
      const page = await this.pod.rpc("threads.list", { status, limit: THREAD_LIST_LIMIT });
      if (this.loads[status] !== load) return;
      let list: ThreadList = { items: page.items, more: page.nextCursor !== undefined };
      let refetch = false;
      for (const thread of newer) {
        const result = applyThread(list, status, thread);
        list = result.list;
        refetch ||= result.incomplete;
      }
      // Clear error and commit list in one update; equal list keeps its identity (0 renders).
      this.setThreads(status, list, true);
      if (refetch) this.scheduleThreads();
    } catch (error) {
      if (this.loads[status] !== load) return;
      if (isCanceledFetchError(error)) return;
      this.set({ ...this.snapshot, threadsError: { message: reason(error) } });
      // Without the stream, reconnecting downloads the list anyway, and `next` is a download already waiting to start.
      if (this.pod.getSnapshot().streaming && !load.next) this.scheduleThreads(this.retryMs, [status]);
    } finally {
      this.recorders.delete(newer);
      if (this.loads[status] === load) delete this.loads[status];
    }
  }

  /** Loads the archived list and keeps it current until the returned function runs. */
  watchArchived() {
    this.archivedWatchers++;
    void this.refreshThreads("archived");
    return () => {
      if (--this.archivedWatchers) return;
      if (!("archived" in this.snapshot.threads)) return;
      const { archived: _, ...threads } = this.snapshot.threads;
      this.set({ ...this.snapshot, threads });
    };
  }

  /** Runs a chat action, then shows its result unless an event already brought a newer state of that thread. */
  async changeThreads(ids: Thread["id"][], action: () => Promise<unknown>, patch: Partial<Thread>) {
    const { revision } = this.snapshot;
    const newer: Thread[] = [];
    this.recorders.add(newer);
    try {
      await action();
    } finally {
      this.recorders.delete(newer);
    }
    if (this.snapshot.revision !== revision) return;
    const { active, archived } = this.snapshot.threads;
    for (const thread of [...active?.items ?? [], ...archived?.items ?? []]) {
      if (ids.includes(thread.id) && !newer.some((seen) => seen.id === thread.id)) this.applyThread({ ...thread, ...patch });
    }
  }

  /**
   * Debounced (≈300ms) refresh of the small summary lists, so event bursts do not spam RPCs. The chat
   * lists follow thread events instead, so they are downloaded too only while there is no event stream.
   */
  scheduleRefresh() {
    const pod = this.pod.getSnapshot();
    if (pod.state !== "online") return;
    if (!pod.streaming) this.scheduleThreads();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refreshLists(), this.debounceMs);
  }

  /** Events may have been missed: refresh the summary and the chat lists. */
  private scheduleFullRefresh() {
    this.resyncAt = Date.now() + RESYNC_MS;
    this.scheduleThreads();
    this.scheduleRefresh();
  }

  /** Hydrates pending secrets, active runs and the chats behind the unread badge. */
  async refreshSummary(): Promise<void> {
    await Promise.all([this.refreshLists(), this.refreshThreads("active")]);
  }

  private refreshLists(): Promise<void> {
    clearTimeout(this.timer);
    if (this.inFlight) {
      this.dirty = true;
      return this.inFlight;
    }
    const run = this.fetchSummary().finally(() => {
      this.inFlight = undefined;
      if (this.dirty) {
        this.dirty = false;
        this.scheduleRefresh();
      }
    });
    this.inFlight = run;
    return run;
  }

  private async fetchSummary() {
    const pod = this.pod.getSnapshot();
    if (pod.state !== "online") return;
    const revision = pod.revision;
    const [secrets, runs, meshPods] = await Promise.allSettled([
      this.pod.callSystem("secrets.requests.list", { status: ["pending"] }),
      this.pod.rpc("runs.list", { status: [...ACTIVE_RUN_STATUSES], limit: 50 }),
      this.pod.rpc("mesh.pods.list", {}),
    ]);
    if (this.pod.getSnapshot().revision !== revision || this.snapshot.revision !== revision) return;
    const initial = this.snapshot;
    let state = initial;
    if (secrets.status === "fulfilled") {
      const nextSecrets = reconcileArray(
        state.pendingSecrets,
        secrets.value.items.filter((request) => request.status === "pending"),
        (item) => item.id,
      );
      if (nextSecrets !== state.pendingSecrets) state = { ...state, pendingSecrets: nextSecrets };
    }
    if (runs.status === "fulfilled") {
      const rawActive: Record<string, AgentRun> = {};
      const rawQueued: Record<string, AgentRun[]> = {};
      // Oldest first, so the first queued run is the next one.
      for (const run of [...runs.value.items].sort((a, b) => a.id < b.id ? -1 : 1)) {
        if (!isActiveRun(run)) continue;
        const current = rawActive[run.threadId];
        if (current && run.status === "queued") (rawQueued[run.threadId] ??= []).push(run);
        else rawActive[run.threadId] = run;
      }
      const activeRunsByThread = reconcileRecord(state.activeRunsByThread, rawActive);
      const queuedRunsByThread = reconcileRecord(state.queuedRunsByThread, rawQueued);

      // Drop streaming entries whose run ended while events were missed, keeping identity when none dropped.
      let streamingByThread = state.streamingByThread;
      const streamEntries = Object.entries(state.streamingByThread);
      const keptStreamEntries = streamEntries.filter(
        ([threadId, live]) => activeRunsByThread[threadId]?.id === live.runId || Date.now() - live.updatedAt < 5_000,
      );
      if (keptStreamEntries.length !== streamEntries.length) {
        streamingByThread = keptStreamEntries.length ? Object.fromEntries(keptStreamEntries) : EMPTY_RECORD;
      }

      // Merge active runs into lastRunByThread without allocating when nothing changed.
      let lastRunByThread = state.lastRunByThread;
      for (const [threadId, run] of Object.entries(activeRunsByThread)) {
        const known = lastRunByThread[threadId];
        if (!known || !sameValue(known, run)) {
          if (lastRunByThread === state.lastRunByThread) lastRunByThread = { ...state.lastRunByThread };
          lastRunByThread[threadId] = run;
        }
      }

      if (
        activeRunsByThread !== state.activeRunsByThread
        || queuedRunsByThread !== state.queuedRunsByThread
        || streamingByThread !== state.streamingByThread
        || lastRunByThread !== state.lastRunByThread
      ) {
        state = { ...state, activeRunsByThread, queuedRunsByThread, streamingByThread, lastRunByThread };
      }
    }
    if (meshPods.status === "fulfilled") {
      const nextNames: Record<string, string> = { ...(meshPods.value.podNames ?? {}) };
      for (const entry of meshPods.value.pods) {
        if (entry.name.trim()) nextNames[entry.id] = entry.name.trim();
      }
      const podNamesById = reconcileRecord(state.podNamesById, nextNames);
      if (podNamesById !== state.podNamesById) state = { ...state, podNamesById };
      state = withComputers(state, meshPods.value.computers ?? []);
    }
    // Equal summary keeps snapshot identity once summaryAt has been recorded.
    const next = withBadges(state);
    if (next === initial && initial.summaryAt !== undefined) return;
    this.set({ ...next, summaryAt: Date.now() });
  }

  /* Actions — all agent work routes through the pod's canonical run RPCs. */

  async cancelRun(runId: AgentRun["id"]) {
    const { run } = await this.pod.rpc("runs.cancel", { runId });
    this.applyRun(run);
    return run;
  }

  /** Lets a held run go on on the connected pod without waiting for the Hub's answer. */
  async continueRunHere(runId: AgentRun["id"]) {
    await this.pod.callSystem("runs.continue_here", { runId });
  }

  /** Re-wakes a thread's agent (`run.dispatch` without content) after a failed or cancelled run. */
  async retryThread(threadId: string) {
    const timezone = localTimezone();
    const result = await this.pod.callSystem("run.dispatch", { threadId, from: "phone", ...(timezone && { timezone }) });
    this.scheduleRefresh();
    return result;
  }

  async submitSecret(id: string, values: Record<string, string>) {
    const { request } = await this.pod.callSystem("secrets.requests.submit", { id, values });
    this.handle({ type: "secret_request.resolved", request });
    return request;
  }

  async cancelSecret(id: string) {
    const { request } = await this.pod.callSystem("secrets.requests.cancel", { id });
    this.handle({ type: "secret_request.resolved", request });
    return request;
  }

  /** Derived live view of one thread. */
  threadLive(threadId: string | undefined, snapshot = this.snapshot): ThreadLive {
    if (!threadId) return NO_THREAD;
    return selectThreadLive(snapshot, threadId);
  }
}

const reason = (error: unknown) => error instanceof Error ? error.message : "Summary refresh failed";

function appendTextOrder(order: MessageOrder | undefined, len: number): MessageOrder | undefined {
  if (len <= 0) return order;
  if (!order?.length) return [{ text: len }];
  const last = order.at(-1)!;
  if ("text" in last) return [...order.slice(0, -1), { text: last.text + len }];
  return [...order, { text: len }];
}

function appendToolOrder(order: MessageOrder | undefined, toolId: string, textLen: number): MessageOrder {
  const base = order?.length ? order : (textLen > 0 ? [{ text: textLen }] : []);
  return [...base, { tool: toolId }];
}

function mergeUiList(existing: readonly ChatUi[] | undefined, incoming: readonly ChatUi[]): ChatUi[] {
  if (!incoming.length) return (existing as ChatUi[] | undefined) ?? EMPTY_UIS;
  if (!existing?.length) return [...incoming];
  const byId = new Map<string, ChatUi>();
  for (const ui of existing) byId.set(ui.id, ui);
  let changed = false;
  for (const ui of incoming) {
    const known = byId.get(ui.id);
    if (!known || !sameValue(known, ui)) {
      byId.set(ui.id, ui);
      changed = true;
    }
  }
  return changed ? [...byId.values()] : (existing as ChatUi[]);
}

export function selectThreadRun(snapshot: StreamSnapshot, threadId: string): ThreadRunState {
  const live = snapshot.streamingByThread[threadId];
  const doing = live && runningCallsText(live.toolCalls);
  const movedRaw = snapshot.movedByThread[threadId];
  return {
    activeRun: snapshot.activeRunsByThread[threadId],
    lastRun: snapshot.lastRunByThread[threadId],
    queuedRuns: snapshot.queuedRunsByThread[threadId],
    doing,
    ...(movedRaw && { moved: { from: movedRaw.from, to: movedRaw.to, back: movedRaw.back } }),
  };
}

export function selectThreadLive(snapshot: StreamSnapshot, threadId: string): ThreadLive {
  const runState = selectThreadRun(snapshot, threadId);
  const secrets = snapshot.pendingSecrets.filter((request) => request.threadId === threadId);
  return {
    live: snapshot.streamingByThread[threadId],
    ...runState,
    pendingSecrets: secrets.length ? secrets : EMPTY_SECRETS,
    uis: snapshot.uisByThread[threadId] ?? EMPTY_UIS,
  };
}

const NO_THREAD: ThreadLive = { pendingSecrets: EMPTY_SECRETS, uis: EMPTY_UIS };
const NO_THREAD_RUN: ThreadRunState = {};

/** Reads one thread's live view, returning the same object until something in that thread changes. */
export function threadLiveReader(store: Pick<HelmStreamStore, "getSnapshot">, threadId: string | undefined): () => ThreadLive {
  if (!threadId) return () => NO_THREAD;
  let seen: StreamSnapshot | undefined;
  let view = NO_THREAD;
  return () => {
    const snapshot = store.getSnapshot();
    if (snapshot === seen) return view;
    seen = snapshot;
    const next = selectThreadLive(snapshot, threadId);
    const sameSecrets = sameValue(view.pendingSecrets, next.pendingSecrets);
    const sameMoved = sameValue(view.moved, next.moved);
    const sameDoing = sameValue(view.doing, next.doing);
    const sameActive = sameValue(view.activeRun, next.activeRun);
    const sameLast = sameValue(view.lastRun, next.lastRun);
    const sameQueued = sameValue(view.queuedRuns, next.queuedRuns);
    if (
      next.live === view.live
      && next.uis === view.uis
      && sameSecrets
      && sameMoved
      && sameDoing
      && sameActive
      && sameLast
      && sameQueued
    ) {
      return view;
    }
    view = {
      live: next.live,
      activeRun: sameActive ? view.activeRun : next.activeRun,
      lastRun: sameLast ? view.lastRun : next.lastRun,
      queuedRuns: sameQueued ? view.queuedRuns : next.queuedRuns,
      doing: sameDoing ? view.doing : next.doing,
      pendingSecrets: sameSecrets ? view.pendingSecrets : next.pendingSecrets,
      uis: next.uis,
      ...(sameMoved ? (view.moved ? { moved: view.moved } : {}) : next.moved ? { moved: next.moved } : {}),
    };
    return view;
  };
}

/** Reads one thread's run/activity state (excluding streamed text), keeping object identity until it changes. */
export function threadRunReader(store: Pick<HelmStreamStore, "getSnapshot">, threadId: string | undefined): () => ThreadRunState {
  if (!threadId) return () => NO_THREAD_RUN;
  let seen: StreamSnapshot | undefined;
  let view = NO_THREAD_RUN;
  return () => {
    const snapshot = store.getSnapshot();
    if (snapshot === seen) return view;
    seen = snapshot;
    const next = selectThreadRun(snapshot, threadId);
    const sameActive = sameValue(view.activeRun, next.activeRun);
    const sameLast = sameValue(view.lastRun, next.lastRun);
    const sameQueued = sameValue(view.queuedRuns, next.queuedRuns);
    const sameDoing = sameValue(view.doing, next.doing);
    const sameMoved = sameValue(view.moved, next.moved);
    if (sameActive && sameLast && sameQueued && sameDoing && sameMoved) return view;
    view = {
      activeRun: sameActive ? view.activeRun : next.activeRun,
      lastRun: sameLast ? view.lastRun : next.lastRun,
      queuedRuns: sameQueued ? view.queuedRuns : next.queuedRuns,
      doing: sameDoing ? view.doing : next.doing,
      ...(sameMoved ? (view.moved ? { moved: view.moved } : {}) : next.moved ? { moved: next.moved } : {}),
    };
    return view;
  };
}

/** Reads pending secret requests for one thread only, keeping array identity until that thread's secrets change. */
export function threadSecretsReader(store: Pick<HelmStreamStore, "getSnapshot">, threadId: string | undefined): () => readonly SecretRequest[] {
  if (!threadId) return () => EMPTY_SECRETS;
  let seen: readonly SecretRequest[] | undefined;
  let cached: readonly SecretRequest[] = EMPTY_SECRETS;
  return () => {
    const all = store.getSnapshot().pendingSecrets;
    if (all === seen) return cached;
    seen = all;
    const next = all.filter((request) => request.threadId === threadId);
    if (next.length === 0) {
      cached = EMPTY_SECRETS;
    } else if (!sameValue(cached, next)) {
      cached = next;
    }
    return cached;
  };
}

/** Reads ordered thread ids for one list status, keeping array identity when row contents change without changing order. */
export function threadIdsReader(
  store: Pick<HelmStreamStore, "getSnapshot">,
  status: ThreadStatus,
): () => { ids: readonly ThreadId[]; more: boolean; loaded: boolean; error?: { message: string } } {
  const EMPTY_IDS: readonly ThreadId[] = [];
  let seenList: ThreadList | undefined;
  let seenError: { message: string } | undefined;
  let cached: { ids: readonly ThreadId[]; more: boolean; loaded: boolean; error?: { message: string } } = {
    ids: EMPTY_IDS,
    more: false,
    loaded: false,
    error: undefined,
  };
  return () => {
    const snapshot = store.getSnapshot();
    const list = snapshot.threads[status];
    const error = snapshot.threadsError;
    if (list === seenList && error === seenError) return cached;
    seenList = list;
    seenError = error;
    const rawIds = list ? list.items.map((thread) => thread.id) : EMPTY_IDS;
    const ids = reconcileStrings(cached.ids, rawIds);
    const more = list?.more ?? false;
    const loaded = list !== undefined;
    if (ids === cached.ids && more === cached.more && loaded === cached.loaded && error === cached.error) {
      return cached;
    }
    cached = { ids, more, loaded, error };
    return cached;
  };
}

/* Hooks (bound to a store; `helm.tsx` re-exports singleton-bound versions). */

export function useStreamSnapshot(store: HelmStreamStore): StreamSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useThreadLive(store: HelmStreamStore, threadId: string | undefined): ThreadLive {
  const subscribe = useMemo(() => (listener: () => void) => store.subscribeThreadLive(threadId, listener), [store, threadId]);
  const read = useMemo(() => threadLiveReader(store, threadId), [store, threadId]);
  return useSyncExternalStore(subscribe, read, read);
}

export function useBadges(store: HelmStreamStore): Badges {
  const read = useMemo(() => () => store.getSnapshot().badges, [store]);
  return useSyncExternalStore(store.subscribeBadges, read, read);
}

function withComputers(state: StreamSnapshot, computers: readonly RunComputer[]): StreamSnapshot {
  const nextAway = reconcileStrings(state.awayPods, computers.filter((computer) => !computer.online).map((computer) => computer.podId));
  return nextAway === state.awayPods ? state : { ...state, awayPods: nextAway };
}

/** Why nothing happens in this run right now: waiting for the Hub (`run.checking`), for any able computer (`NOBODY`), or for a computer that is away. */
export function runPause(
  run: Pick<AgentRun, "id" | "podId"> & Partial<Pick<AgentRun, "status">>,
  { awayPods, checkingRunIds, podNamesById }: Pick<StreamSnapshot, "awayPods" | "checkingRunIds" | "podNamesById">,
  modelConfig?: Pick<ModelConfig, "provider" | "acpPreset" | "acpCommand" | "acpCwd">,
): { checking: boolean; text: string } | undefined {
  if (checkingRunIds.includes(run.id)) return { checking: true, text: RUN_CHECKING_TEXT };
  if (run.podId === NOBODY && (!run.status || !isTerminalRunStatus(run.status))) {
    return { checking: false, text: runWaitingForComputer(modelConfig).text };
  }
  const computer = awayPods.includes(run.podId) ? resolveMobilePodLabel(run.podId, podNamesById) : undefined;
  return computer ? { checking: false, text: runWaitingText(computer) } : undefined;
}

/** Resolve a `podId` to a display name on Mobile (phones never run `helmd`, so always show the machine name). */
export function resolveMobilePodLabel(
  podId: string | undefined,
  podNamesById: Record<string, string>,
  savedPods: readonly { podId?: string; name?: string }[] = [],
): string | undefined {
  if (!podId || podId === NOBODY) return undefined;
  const name = podNamesById[podId]?.trim() || savedPods.find((p) => p.podId === podId && p.name?.trim())?.name?.trim();
  if (name) return name;
  return podId.length > 14 ? `${podId.slice(0, 12)}…` : podId;
}
