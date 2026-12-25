import { useMemo, useSyncExternalStore } from "react";
import type { AgentRun, HelmStreamEvent, SecretRequest, TaskStatus, ToolCall } from "@helm/protocol";
import type { PodClient } from "./pod-client";

/** The slice of `PodClient` the live store needs (keeps the store unit-testable with a fake pod). */
export type StreamPod = Pick<PodClient, "onEvent" | "subscribe" | "getSnapshot" | "rpc" | "callSystem">;

/** Assistant output streaming into a thread before `message.created` finalizes it. */
export interface LiveStream {
  messageId: string;
  runId: string;
  text: string;
  toolCalls: ToolCall[];
  startedAt: number;
  updatedAt: number;
}

export interface Badges {
  pendingSecrets: number;
  unreadThreads: number;
  needsYouTasks: number;
  activeRuns: number;
}

export interface StreamSnapshot {
  /** Pod revision this state belongs to. */
  revision: number;
  streamingByThread: Record<string, LiveStream>;
  /** Non-terminal runs (`queued`, `running`, `waiting_decision`, `waiting_input`) by thread. */
  activeRunsByThread: Record<string, AgentRun>;
  /** Most recent run seen per thread (terminal or not), so the UI can offer Retry after a failure. */
  lastRunByThread: Record<string, AgentRun>;
  pendingSecrets: SecretRequest[];
  badges: Badges;
  summaryAt?: number;
  summaryError?: string;
}

export interface ThreadLive {
  live?: LiveStream;
  activeRun?: AgentRun;
  lastRun?: AgentRun;
  /** Name of the newest running/blocked tool call, for `Running <tool>…` labels. */
  activeToolName?: string;
  pendingSecrets: SecretRequest[];
}

export const ACTIVE_RUN_STATUSES = ["queued", "running", "waiting_decision", "waiting_input"] as const;
const TERMINAL = new Set<AgentRun["status"]>(["completed", "failed", "cancelled"]);
export const isActiveRun = (run: Pick<AgentRun, "status">) => !TERMINAL.has(run.status);
const SUMMARY_DEBOUNCE_MS = 300;
const emptyBadges: Badges = { pendingSecrets: 0, unreadThreads: 0, needsYouTasks: 0, activeRuns: 0 };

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
    pendingSecrets: snapshot.pendingSecrets.length,
    activeRuns: Object.keys(snapshot.activeRunsByThread).length,
  };
  return { ...snapshot, badges };
}

export class HelmStreamStore {
  private snapshot: StreamSnapshot;
  private listeners = new Set<() => void>();
  private unsubscribe: (() => void)[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private dirty = false;
  private podState: string;
  private podStreaming: boolean;

  constructor(private readonly pod: StreamPod, private readonly debounceMs = SUMMARY_DEBOUNCE_MS) {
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
    return {
      revision, streamingByThread: {}, activeRunsByThread: {}, lastRunByThread: {},
      pendingSecrets: [], badges: emptyBadges,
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
    if (this.pod.getSnapshot().state === "online") this.scheduleRefresh();
  }

  stop() {
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    clearTimeout(this.timer);
  }

  /** Clears all live state (pod switch or disconnect). */
  reset() {
    clearTimeout(this.timer);
    this.dirty = false;
    this.set(this.empty(this.pod.getSnapshot().revision));
  }

  private onPodChange() {
    const pod = this.pod.getSnapshot();
    const previousState = this.podState;
    const previousStreaming = this.podStreaming;
    this.podState = pod.state;
    this.podStreaming = pod.streaming;
    if (pod.revision !== this.snapshot.revision) {
      this.reset();
      if (pod.state === "online") this.scheduleRefresh();
      return;
    }
    if (pod.state !== "online" && previousState === "online") {
      this.reset();
      return;
    }
    // Recovered, or the live stream (re)connected: events may have been missed.
    if (pod.state === "online" && (previousState !== "online" || (pod.streaming && !previousStreaming))) this.scheduleRefresh();
  }

  /** Applies one live stream event. Public so tests and optimistic UI can feed events directly. */
  handle(event: HelmStreamEvent) {
    const state = this.snapshot;
    const now = Date.now();
    switch (event.type) {
      case "message.delta": {
        const entry = state.streamingByThread[event.threadId];
        const next: LiveStream = entry && entry.messageId === event.messageId
          ? { ...entry, text: entry.text + event.delta, updatedAt: now }
          : { messageId: event.messageId, runId: event.runId, text: event.delta, toolCalls: [], startedAt: now, updatedAt: now };
        this.set({ ...state, streamingByThread: { ...state.streamingByThread, [event.threadId]: next } });
        return;
      }
      case "message.tool_call": {
        const entry = state.streamingByThread[event.threadId];
        const base: LiveStream = entry && entry.messageId === event.messageId
          ? entry
          : { messageId: event.messageId, runId: event.runId, text: "", toolCalls: [], startedAt: now, updatedAt: now };
        const index = base.toolCalls.findIndex((call) => call.id === event.toolCall.id);
        const toolCalls = index === -1
          ? [...base.toolCalls, event.toolCall]
          : base.toolCalls.map((call, position) => position === index ? event.toolCall : call);
        this.set({ ...state, streamingByThread: { ...state.streamingByThread, [event.threadId]: { ...base, toolCalls, updatedAt: now } } });
        return;
      }
      case "message.created": {
        const message = event.message;
        const entry = state.streamingByThread[message.threadId];
        if (entry && (message.id === entry.messageId || message.authorType === "agent")) {
          this.set({ ...state, streamingByThread: without(state.streamingByThread, message.threadId) });
        }
        if (message.authorType !== "owner") this.scheduleRefresh();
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
      case "secret_request.created":
      case "secret_request.resolved": {
        const request = event.request;
        const others = state.pendingSecrets.filter((pending) => pending.id !== request.id);
        const pendingSecrets = request.status === "pending" ? [request, ...others] : others;
        this.set(withBadges({ ...state, pendingSecrets }));
        return;
      }
      case "thread.created":
      case "thread.updated":
      case "task.created":
      case "task.updated":
        this.scheduleRefresh();
        return;
      default:
        return;
    }
  }

  private applyRun(run: AgentRun) {
    const state = this.snapshot;
    const previous = state.lastRunByThread[run.threadId];
    const terminal = TERMINAL.has(run.status);
    // A late terminal update for an older run must not hide the newer run that is still active.
    if (previous && previous.id !== run.id && !TERMINAL.has(previous.status) && terminal) return;
    const active = state.activeRunsByThread[run.threadId];
    const activeRunsByThread = !terminal
      ? { ...state.activeRunsByThread, [run.threadId]: run }
      : active && active.id !== run.id ? state.activeRunsByThread : without(state.activeRunsByThread, run.threadId);
    const live = state.streamingByThread[run.threadId];
    const streamingByThread = terminal && (!live || live.runId === run.id)
      ? without(state.streamingByThread, run.threadId)
      : state.streamingByThread;
    this.set(withBadges({
      ...state, activeRunsByThread, streamingByThread,
      lastRunByThread: { ...state.lastRunByThread, [run.threadId]: run },
    }));
  }

  /** Debounced (≈300ms) summary refresh so event bursts do not spam RPCs. */
  scheduleRefresh() {
    if (this.pod.getSnapshot().state !== "online") return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refreshSummary(), this.debounceMs);
  }

  /** Hydrates pending secrets, active runs, unread threads and needs-you task counts. */
  refreshSummary(): Promise<void> {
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
    const [secrets, runs, threads, tasks] = await Promise.allSettled([
      this.pod.callSystem("secrets.requests.list", { status: ["pending"] }),
      this.pod.rpc("runs.list", { status: [...ACTIVE_RUN_STATUSES], limit: 50 }),
      this.pod.rpc("threads.list", { status: "active", limit: 100 }),
      this.pod.rpc("tasks.list", { limit: 1 }),
    ]);
    if (this.pod.getSnapshot().revision !== revision || this.snapshot.revision !== revision) return;
    let state = this.snapshot;
    const patch: Partial<Badges> = {};
    const errors: string[] = [];
    if (secrets.status === "fulfilled") {
      state = { ...state, pendingSecrets: secrets.value.items.filter((request) => request.status === "pending") };
    } else errors.push(reason(secrets.reason));
    if (runs.status === "fulfilled") {
      const activeRunsByThread: Record<string, AgentRun> = {};
      for (const run of runs.value.items) {
        if (!isActiveRun(run)) continue;
        const current = activeRunsByThread[run.threadId];
        if (!current || (run.startedAt ?? "") >= (current.startedAt ?? "")) activeRunsByThread[run.threadId] = run;
      }
      // Drop streaming entries whose run ended while events were missed.
      const streamingByThread = Object.fromEntries(Object.entries(state.streamingByThread)
        .filter(([threadId, live]) => activeRunsByThread[threadId]?.id === live.runId || Date.now() - live.updatedAt < 5_000));
      state = {
        ...state, activeRunsByThread, streamingByThread,
        lastRunByThread: { ...state.lastRunByThread, ...activeRunsByThread },
      };
    } else errors.push(reason(runs.reason));
    if (threads.status === "fulfilled") {
      patch.unreadThreads = threads.value.items.filter((thread) => thread.unreadCount > 0).length;
    } else errors.push(reason(threads.reason));
    if (tasks.status === "fulfilled") {
      const counts: Partial<Record<TaskStatus, number>> = tasks.value.counts ?? {};
      patch.needsYouTasks = (counts.needs_decision ?? 0) + (counts.in_review ?? 0);
    } else errors.push(reason(tasks.reason));
    this.set(withBadges({ ...state, summaryAt: Date.now(), summaryError: errors[0] }, patch));
  }

  /* Actions — all agent work routes through the pod's canonical run RPCs. */

  async cancelRun(runId: AgentRun["id"]) {
    const { run } = await this.pod.rpc("runs.cancel", { runId });
    this.applyRun(run);
    return run;
  }

  /** Re-wakes a thread's agent (`run.dispatch` without content) after a failed or cancelled run. */
  async retryThread(threadId: string) {
    const result = await this.pod.callSystem("run.dispatch", { threadId });
    this.scheduleRefresh();
    return result;
  }

  async submitSecret(id: string, values: Record<string, string>) {
    const { request } = await this.pod.callSystem("secrets.requests.submit", { id, values });
    this.handle({ type: "secret_request.resolved", request });
    return request;
  }

  async cancelSecret(id: string, reason?: string) {
    const { request } = await this.pod.callSystem("secrets.requests.cancel", { id, ...(reason && { reason }) });
    this.handle({ type: "secret_request.resolved", request });
    return request;
  }

  /** Derived live view of one thread. */
  threadLive(threadId: string | undefined, snapshot = this.snapshot): ThreadLive {
    if (!threadId) return { pendingSecrets: [] };
    return selectThreadLive(snapshot, threadId);
  }
}

const reason = (error: unknown) => error instanceof Error ? error.message : "Summary refresh failed";

export function selectThreadLive(snapshot: StreamSnapshot, threadId: string): ThreadLive {
  const live = snapshot.streamingByThread[threadId];
  const activeTool = live && [...live.toolCalls].reverse().find((call) => call.status === "running" || call.status === "pending" || call.status === "blocked");
  return {
    live,
    activeRun: snapshot.activeRunsByThread[threadId],
    lastRun: snapshot.lastRunByThread[threadId],
    activeToolName: activeTool?.tool,
    pendingSecrets: snapshot.pendingSecrets.filter((request) => request.threadId === threadId),
  };
}

/* Hooks (bound to a store; `helm.tsx` re-exports singleton-bound versions). */

export function useStreamSnapshot(store: HelmStreamStore): StreamSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useThreadLive(store: HelmStreamStore, threadId: string | undefined): ThreadLive {
  const snapshot = useStreamSnapshot(store);
  const live = threadId ? snapshot.streamingByThread[threadId] : undefined;
  const activeRun = threadId ? snapshot.activeRunsByThread[threadId] : undefined;
  const lastRun = threadId ? snapshot.lastRunByThread[threadId] : undefined;
  const secrets = snapshot.pendingSecrets;
  return useMemo(
    () => threadId ? selectThreadLive({ ...snapshot, pendingSecrets: secrets }, threadId) : { pendingSecrets: [] },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadId, live, activeRun, lastRun, secrets],
  );
}

export function usePendingSecrets(store: HelmStreamStore, threadId?: string): SecretRequest[] {
  const secrets = useStreamSnapshot(store).pendingSecrets;
  return useMemo(() => threadId ? secrets.filter((request) => request.threadId === threadId) : secrets, [secrets, threadId]);
}

export function useBadges(store: HelmStreamStore): Badges {
  return useStreamSnapshot(store).badges;
}
