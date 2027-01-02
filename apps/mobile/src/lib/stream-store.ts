import { useMemo, useSyncExternalStore } from "react";
import {
  isTerminalRunStatus, NOBODY, REPLICATION_EVENT_LIMIT, RUN_CHECKING_TEXT, runningCallsText, runWaitingForComputer, runWaitingText,
  type AgentRun, type ChatUi, type HelmStreamEvent, type MessageOrder, type ModelConfig, type PodId, type RunComputer, type SecretRequest, type Thread, type ThreadStatus, type ToolCall,
} from "@helm/protocol";
import type { PodClient } from "./pod-client";
import { localTimezone } from "./timezone";
import { THREAD_LIST_LIMIT, applyThread, countUnread, type ThreadList } from "./thread-list";

/** The slice of `PodClient` the live store needs (keeps the store unit-testable with a fake pod). */
export type StreamPod = Pick<PodClient, "onEvent" | "subscribe" | "getSnapshot" | "rpc" | "callSystem">;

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

export interface ThreadLive {
  live?: LiveStream;
  activeRun?: AgentRun;
  lastRun?: AgentRun;
  /** Wait until `activeRun` is done. */
  queuedRuns?: AgentRun[];
  /** What the run does right now, in words (`runningCallsText`), and when the oldest of its commands started. */
  doing?: { text: string; since?: string };
  pendingSecrets: SecretRequest[];
  /** Live inline UIs received for this thread. */
  uis: ChatUi[];
  /** Live computer switch for the active turn, if it moved mid-run. */
  moved?: { from: PodId; to: PodId; back: boolean };
}

export const ACTIVE_RUN_STATUSES = ["queued", "running", "waiting_input"] as const;
export const isActiveRun = (run: Pick<AgentRun, "status">) => !isTerminalRunStatus(run.status);
const SUMMARY_DEBOUNCE_MS = 300;
/** A failed chat list download is tried again after this long. */
const THREADS_RETRY_MS = 10_000;
/** Bounds how long a change no event announced (a data import, or a gap in an older pod) can stay unseen. */
const RESYNC_MS = 5 * 60_000;
const emptyBadges: Badges = { unreadThreads: 0, activeRuns: 0 };

const without = <T>(record: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
};

function withBadges(snapshot: StreamSnapshot, patch: Partial<Badges> = {}): StreamSnapshot {
  const badges = {
    ...snapshot.badges,
    ...patch,
    activeRuns: Object.keys(snapshot.activeRunsByThread).length,
  };
  // Every screen reads the badges: keep the object when no count changed, so they do not re-render.
  const same = (Object.keys(badges) as (keyof Badges)[]).every((key) => badges[key] === snapshot.badges[key]);
  return same ? snapshot : { ...snapshot, badges };
}

/** One `threads.list` download. Events that arrive meanwhile are newer than its response. */
interface ThreadsLoad {
  promise?: Promise<void>;
  /** A second request made meanwhile: what prompted it may be missing from this response. */
  next?: Promise<void>;
}

export class HelmStreamStore {
  private snapshot: StreamSnapshot;
  private listeners = new Set<() => void>();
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
  ) {
    const current = pod.getSnapshot();
    this.snapshot = this.empty(current.revision);
    this.podState = current.state;
    this.podStreaming = current.streaming;
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private empty(revision: number): StreamSnapshot {
    const saved = this.saved();
    const active = saved && { items: saved.threads, more: false };
    return {
      revision, streamingByThread: {}, activeRunsByThread: {}, queuedRunsByThread: {},
      // Whether a run still goes on, only the pod knows.
      lastRunByThread: Object.fromEntries((saved?.runs ?? []).filter((run) => !isActiveRun(run)).map((run) => [run.threadId, run])),
      pendingSecrets: [], threads: active ? { active } : {},
      badges: active ? { ...emptyBadges, unreadThreads: countUnread(active) } : emptyBadges, podNamesById: {}, awayPods: [], checkingRunIds: [],
      uisByThread: {}, movedByThread: {},
    };
  }

  private set(next: StreamSnapshot) {
    if (next === this.snapshot) return;
    this.snapshot = next;
    this.listeners.forEach((listener) => listener());
  }

  start() {
    if (this.unsubscribe.length) return;
    this.unsubscribe = [
      this.pod.onEvent((event) => this.handle(event)),
      this.pod.subscribe(() => this.onPodChange()),
    ];
    this.onPodChange();
    if (this.pod.getSnapshot().state === "online") this.scheduleFullRefresh();
  }

  stop() {
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    this.clearTimers();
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
    this.set({ ...this.snapshot, uisByThread: {} });
  }

  /** Clears all live state (pod switch or disconnect). Only a pod switch drops the chat lists and machine names. */
  reset() {
    this.clearTimers();
    this.dirty = false;
    // A download from before the gap may hang until it times out: do not wait for it or use it.
    this.loads = {};
    const { revision } = this.pod.getSnapshot();
    const switched = revision !== this.snapshot.revision;
    if (switched) this.syncPhases.clear();
    this.set({ ...this.empty(revision), ...(!switched && { threads: this.snapshot.threads, podNamesById: this.snapshot.podNamesById }) });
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
    if (pod.streaming && !previousStreaming && Object.keys(this.snapshot.streamingByThread).length) {
      const cut = Object.entries(this.snapshot.streamingByThread).map(([id, live]) => [id, { ...live, cut: true }] as const);
      this.set({ ...this.snapshot, streamingByThread: Object.fromEntries(cut) });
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
        const entry = state.streamingByThread[event.threadId];
        const added = (entry && entry.messageId === event.messageId && entry.cut ? " […] " : "") + event.delta;
        const next: LiveStream = entry && entry.messageId === event.messageId
          ? {
              ...entry,
              text: entry.text + added,
              order: appendTextOrder(entry.order, added.length),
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
        this.set({ ...state, streamingByThread: { ...state.streamingByThread, [event.threadId]: next } });
        return;
      }
      case "message.live": {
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
            uisByThread = { ...uisByThread, [threadId]: mergeUiList(uisByThread[threadId], uis) };
          }
          streamingByThread[threadId] = {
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
        }
        if (event.messages.length || Object.keys(state.streamingByThread).length) {
          this.set({ ...state, streamingByThread, uisByThread });
        }
        return;
      }
      case "message.tool_call": {
        const entry = state.streamingByThread[event.threadId];
        const base: LiveStream = entry && entry.messageId === event.messageId
          ? entry
          : { messageId: event.messageId, runId: event.runId, text: "", tools: [], toolCalls: [], startedAt: now, updatedAt: now };
        const index = base.tools.findIndex((item) => item.call.id === event.toolCall.id);
        const at = typeof event.at === "number" ? event.at : base.text.length;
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
        const live = streamingByThread[ui.threadId];
        if (live && (!ui.runId || ui.runId === live.runId)) {
          streamingByThread = {
            ...streamingByThread,
            [ui.threadId]: { ...live, uis: mergeUiList(live.uis, [ui]), updatedAt: now },
          };
        }
        this.set({
          ...state,
          streamingByThread,
          uisByThread: { ...state.uisByThread, [ui.threadId]: nextThreadUis },
        });
        return;
      }
      case "message.created": {
        const message = event.message;
        const entry = state.streamingByThread[message.threadId];
        const moved = state.movedByThread[message.threadId];
        const clearMoved = moved && message.authorType === "agent" && message.podId === moved.to;
        if ((entry && (message.id === entry.messageId || message.authorType === "agent")) || clearMoved) {
          this.set({
            ...state,
            streamingByThread: entry && (message.id === entry.messageId || message.authorType === "agent")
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
      case "run.checking":
        this.set(event.runIds.join() === state.checkingRunIds.join() ? state : { ...state, checkingRunIds: event.runIds });
        return;
      case "secret_request.created":
      case "secret_request.resolved": {
        const request = event.request;
        const others = state.pendingSecrets.filter((pending) => pending.id !== request.id);
        const pendingSecrets = request.status === "pending" ? [request, ...others] : others;
        this.set({ ...state, pendingSecrets });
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
      this.set({ ...state, queuedRunsByThread: queue(terminal ? others : [...others, run].sort((a, b) => a.id < b.id ? -1 : 1)) });
      return;
    }
    // A late terminal update for an older run must not hide the newer run that is still active.
    if (previous && previous.id !== run.id && !isTerminalRunStatus(previous.status) && terminal) return;
    const activeRunsByThread = !terminal
      ? { ...state.activeRunsByThread, [run.threadId]: run }
      : active && active.id !== run.id ? state.activeRunsByThread
      : queued[0] ? { ...state.activeRunsByThread, [run.threadId]: queued[0] } : without(state.activeRunsByThread, run.threadId);
    const began = activeRunsByThread[run.threadId]?.id;
    const queuedRunsByThread = queued.some(({ id }) => id === began) ? queue(queued.filter(({ id }) => id !== began)) : state.queuedRunsByThread;
    const live = state.streamingByThread[run.threadId];
    const streamingByThread = terminal && (!live || live.runId === run.id)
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
    this.set(withBadges({
      ...state, activeRunsByThread, queuedRunsByThread, streamingByThread, movedByThread,
      lastRunByThread: { ...state.lastRunByThread, [run.threadId]: run },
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

  private setThreads(status: ThreadStatus, list: ThreadList) {
    if (list === this.snapshot.threads[status]) return;
    const next = { ...this.snapshot, threads: { ...this.snapshot.threads, [status]: list } };
    this.set(withBadges(next, status === "active" ? { unreadThreads: countUnread(list) } : {}));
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
      if (this.snapshot.threadsError) this.set({ ...this.snapshot, threadsError: undefined });
      this.setThreads(status, list);
      if (refetch) this.scheduleThreads();
    } catch (error) {
      if (this.loads[status] !== load) return;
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
    let state = this.snapshot;
    if (secrets.status === "fulfilled") {
      state = { ...state, pendingSecrets: secrets.value.items.filter((request) => request.status === "pending") };
    }
    if (runs.status === "fulfilled") {
      const activeRunsByThread: Record<string, AgentRun> = {};
      const queuedRunsByThread: Record<string, AgentRun[]> = {};
      // Oldest first, so the first queued run is the next one.
      for (const run of [...runs.value.items].sort((a, b) => a.id < b.id ? -1 : 1)) {
        if (!isActiveRun(run)) continue;
        const current = activeRunsByThread[run.threadId];
        if (current && run.status === "queued") (queuedRunsByThread[run.threadId] ??= []).push(run);
        else activeRunsByThread[run.threadId] = run;
      }
      // Drop streaming entries whose run ended while events were missed.
      const streamingByThread = Object.fromEntries(Object.entries(state.streamingByThread)
        .filter(([threadId, live]) => activeRunsByThread[threadId]?.id === live.runId || Date.now() - live.updatedAt < 5_000));
      state = {
        ...state, activeRunsByThread, queuedRunsByThread, streamingByThread,
        lastRunByThread: { ...state.lastRunByThread, ...activeRunsByThread },
      };
    }
    if (meshPods.status === "fulfilled") {
      const nextNames: Record<string, string> = { ...(meshPods.value.podNames ?? {}) };
      for (const entry of meshPods.value.pods) {
        if (entry.name.trim()) nextNames[entry.id] = entry.name.trim();
      }
      const prev = state.podNamesById;
      const keys = Object.keys(nextNames);
      const unchanged = keys.length === Object.keys(prev).length && keys.every((k) => prev[k] === nextNames[k]);
      if (!unchanged) state = { ...state, podNamesById: nextNames };
      state = withComputers(state, meshPods.value.computers ?? []);
    }
    this.set(withBadges({ ...state, summaryAt: Date.now() }));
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
  if (!existing?.length) return [...incoming];
  const byId = new Map<string, ChatUi>();
  for (const ui of existing) byId.set(ui.id, ui);
  for (const ui of incoming) byId.set(ui.id, ui);
  return [...byId.values()];
}

const EMPTY_UIS: ChatUi[] = [];

export function selectThreadLive(snapshot: StreamSnapshot, threadId: string): ThreadLive {
  const live = snapshot.streamingByThread[threadId];
  const doing = live && runningCallsText(live.toolCalls);
  const movedRaw = snapshot.movedByThread[threadId];
  return {
    live,
    activeRun: snapshot.activeRunsByThread[threadId],
    lastRun: snapshot.lastRunByThread[threadId],
    queuedRuns: snapshot.queuedRunsByThread[threadId],
    doing,
    pendingSecrets: snapshot.pendingSecrets.filter((request) => request.threadId === threadId),
    uis: snapshot.uisByThread[threadId] ?? EMPTY_UIS,
    ...(movedRaw && { moved: { from: movedRaw.from, to: movedRaw.to, back: movedRaw.back } }),
  };
}

const NO_THREAD: ThreadLive = { pendingSecrets: [], uis: EMPTY_UIS };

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
    const sameSecrets = next.pendingSecrets.length === view.pendingSecrets.length
      && (next.pendingSecrets.every((req, i) => req === view.pendingSecrets[i])
        || JSON.stringify(next.pendingSecrets) === JSON.stringify(view.pendingSecrets));
    const sameMoved = next.moved?.from === view.moved?.from
      && next.moved?.to === view.moved?.to
      && next.moved?.back === view.moved?.back;
    const stabilized: ThreadLive = {
      ...next,
      pendingSecrets: sameSecrets ? view.pendingSecrets : next.pendingSecrets,
      ...(sameMoved ? (view.moved ? { moved: view.moved } : {}) : next.moved ? { moved: next.moved } : {}),
    };
    // Streamed text and inline UIs can be large and keep object identity unless changed.
    // The rest comes fresh from each summary refresh, so compare by value to avoid needless re-renders.
    const same = stabilized.live === view.live
      && stabilized.uis === view.uis
      && stabilized.pendingSecrets === view.pendingSecrets
      && stabilized.moved === view.moved
      && JSON.stringify({ ...stabilized, live: undefined, uis: undefined, pendingSecrets: undefined, moved: undefined })
        === JSON.stringify({ ...view, live: undefined, uis: undefined, pendingSecrets: undefined, moved: undefined });
    if (!same) view = stabilized;
    return view;
  };
}

/* Hooks (bound to a store; `helm.tsx` re-exports singleton-bound versions). */

export function useStreamSnapshot(store: HelmStreamStore): StreamSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useThreadLive(store: HelmStreamStore, threadId: string | undefined): ThreadLive {
  const read = useMemo(() => threadLiveReader(store, threadId), [store, threadId]);
  return useSyncExternalStore(store.subscribe, read, read);
}

export function useBadges(store: HelmStreamStore): Badges {
  return useStreamSnapshot(store).badges;
}

function withComputers(state: StreamSnapshot, computers: readonly RunComputer[]): StreamSnapshot {
  const awayPods = computers.filter((computer) => !computer.online).map((computer) => computer.podId);
  return awayPods.join() === state.awayPods.join() ? state : { ...state, awayPods };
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
