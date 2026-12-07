import {
  nowIso, QuietTimeConfig, type AgentId, type AgentRole, type AgentRun, type Allowance, type BoundaryProposal, type Breadcrumb,
  type ConnectorConfig, type DecisionRequest, type EventRoutingRule, type HelmStreamEvent, type InboundEvent,
  type MemoryFact, type PeerSyncProgress, type PodNode, type Project, type ProjectCreateInput, type ProjectId, type ProjectUpdateInput,
  type RpcInput, type RpcMethod, type Task, type TaskId,
  type TaskStatus, type Thread, type ThreadId, type ThreadMessage, type WorkingMemoryBlock,
} from "@helm/protocol";
import { create } from "zustand";
import { HelmClient, HelmRpcError, normalizeDaemonUrl, readDaemonUrl, saveDaemonUrl, type HelmTransport } from "../lib/helm-client";

/** A transport that can also reach daemon system methods (the real client); test transports may not. */
type SnapshotTransport = HelmTransport & Partial<Pick<HelmClient, "callSystem">>;

export const activeStatuses = ["backlog", "working", "needs_decision", "parked", "ready"] as const satisfies readonly TaskStatus[];
export type HistoryStatus = "shipped" | "archived";
export type Section = "board" | "inbox" | "agents" | "memory" | "system";
export type ConnectionMode = "idle" | "connecting" | "offline" | "live";

interface Snapshot {
  /** Every project, archived included (badges still resolve); pickers show only active ones. */
  projects: Project[];
  tasks: Task[];
  threads: Thread[];
  roles: AgentRole[];
  runs: AgentRun[];
  decisions: DecisionRequest[];
  allowances: Allowance[];
  proposals: BoundaryProposal[];
  blocks: WorkingMemoryBlock[];
  facts: MemoryFact[];
  pods: PodNode[];
  connectors: ConnectorConfig[];
  rules: EventRoutingRule[];
  events: InboundEvent[];
  quiet: QuietTimeConfig;
  /** Live op-log sync progress per peer URL (`mesh.sync_status` + `mesh.sync.progress`). */
  syncProgress: Record<string, PeerSyncProgress>;
}

const emptySnapshot = (): Snapshot => ({
  projects: [], tasks: [], threads: [], roles: [], runs: [], decisions: [], allowances: [], proposals: [], blocks: [], facts: [],
  pods: [], connectors: [], rules: [], events: [], quiet: QuietTimeConfig.parse({}), syncProgress: {},
});

const clearedView = () => ({
  taskId: undefined, threadId: undefined, messageId: undefined, memoryEntity: undefined, breadcrumbs: {}, messages: {}, streaming: {},
  history: { shipped: undefined, archived: undefined }, counts: {},
});

const PROJECT_KEY = "helm.projectId";

/** The persisted project filter (`null` = All projects / Global). */
export function readActiveProject(): ProjectId | null {
  try {
    const value = localStorage.getItem(PROJECT_KEY);
    return value && value.startsWith("prj_") ? value as ProjectId : null;
  } catch { return null; }
}

function saveActiveProject(id: ProjectId | null) {
  try {
    if (id) localStorage.setItem(PROJECT_KEY, id); else localStorage.removeItem(PROJECT_KEY);
  } catch { /* storage may be disabled */ }
}

/** Keep the filter only while it names a live (non-archived) project. */
export function validActiveProject(projects: Project[], id: ProjectId | null): ProjectId | null {
  return id && projects.some((project) => project.id === id && !project.archivedAt) ? id : null;
}

export type ProjectModalState = { mode: "create" } | { mode: "edit"; id: ProjectId };

export function upsert<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some(({ id }) => id === item.id) ? items.map((old) => old.id === item.id ? item : old) : [item, ...items];
}

interface HelmStore extends Snapshot {
  origin: string;
  /** idle: never tried / disconnected · connecting: first attempt · offline: retrying in the background · live: connected. */
  mode: ConnectionMode;
  probing: boolean;
  nextRetryAt?: number;
  issueCode?: string;
  hasToken: boolean;
  streamOnline: boolean;
  session: number;
  issue?: string;
  section: Section;
  /** Board / Inbox / Memory project filter. `null` = All projects (Global + every project). */
  activeProjectId: ProjectId | null;
  /** Create / edit project modal (rendered by the shell so any view or the palette can open it). */
  projectModal?: ProjectModalState;
  taskId?: TaskId;
  threadId?: ThreadId;
  messageId?: ThreadMessage["id"];
  memoryEntity?: string;
  /** Bumped to ask System to scroll its Pods panel into view. */
  podsFocus: number;
  notices: string[];
  breadcrumbs: Record<string, Breadcrumb[]>;
  messages: Record<string, ThreadMessage[]>;
  streaming: Record<string, { threadId: ThreadId; runId: AgentRun["id"]; text: string }>;
  history: Record<HistoryStatus, Task[] | undefined>;
  counts: Partial<Record<HistoryStatus, number>>;
  call: HelmTransport["call"];
  callSystem: HelmClient["callSystem"];
  deleteAgent(id: AgentId): Promise<boolean>;
  refreshLive(): Promise<void>;
  connect(url: string, token?: string): void;
  retryNow(): void;
  disconnect(): void;
  stop(): void;
  navigate(section: Section): void;
  setActiveProject(id: ProjectId | null): void;
  openProjectModal(state?: ProjectModalState): void;
  createProject(input: ProjectCreateInput): Promise<Project>;
  updateProject(input: ProjectUpdateInput): Promise<Project>;
  archiveProject(id: ProjectId, archived?: boolean): Promise<Project>;
  openTask(id?: TaskId): void;
  openThread(id: ThreadId, messageId?: ThreadMessage["id"]): void;
  openFact(entity: string): void;
  /** System → Pods. */
  openPods(): void;
  notify(text: string): void;
  dismissNotice(): void;
  loadTask(id: TaskId): Promise<void>;
  loadMessages(id: ThreadId): Promise<void>;
  loadHistory(status: HistoryStatus): Promise<void>;
  getCounts(): Promise<void>;
  /** Create + dispatch. `projectId` defaults to the active project; pass `null` for Global. */
  quickAdd(title: string, opts?: { projectId?: ProjectId | null }): Promise<Task>;
  sendTaskMessage(task: Task, text: string): Promise<ThreadMessage>;
}

let client: HelmClient | undefined;
let probeTimer: ReturnType<typeof setTimeout> | undefined;
let connection: AbortController | undefined;
let epoch = 0;
let retryProbe: (() => void) | undefined;

async function allPages<T>(
  request: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>,
): Promise<T[]> {
  const items: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const response = await request(cursor);
    items.push(...response.items);
    cursor = response.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error("Daemon returned a repeated page cursor.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return items;
}

async function snapshot(rpc: SnapshotTransport, signal: AbortSignal): Promise<Partial<Snapshot> & Pick<Snapshot, "tasks" | "roles">> {
  const call = <M extends RpcMethod>(method: M, params: RpcInput<M>) => rpc.call(method, params, signal);
  const [tasks, { roles }, projectsResult, ...extras] = await Promise.all([
    allPages((cursor) => call("tasks.list", { status: [...activeStatuses], cursor, limit: 500 })),
    call("agents.list", {}),
    call("projects.list", { includeArchived: true }).then(({ projects }) => projects, () => undefined),
    Promise.allSettled([
      allPages((cursor) => call("threads.list", { cursor, limit: 500 })),
      allPages((cursor) => call("decisions.list", { cursor, limit: 500 })),
      allPages((cursor) => call("runs.list", { cursor, limit: 500 })),
      call("mesh.pods.list", {}), call("quietTime.get", {}),
      call("memory.blocks.list", {}), call("routing.rules.list", {}), call("connectors.list", {}),
      allPages((cursor) => call("allowances.list", { cursor, limit: 500 })),
      allPages((cursor) => call("memory.proposals.list", { cursor, limit: 500 })),
      call("events.list", { limit: 50 }),
      rpc.callSystem ? rpc.callSystem("mesh.sync_status", {}, signal) : Promise.reject(new Error("no system transport")),
    ] as const),
  ] as const);
  const [threads, decisions, runs, pods, quiet, blocks, rules, connectors, allowances, proposals, events, sync] = extras[0];
  return {
    tasks, roles,
    ...(projectsResult && { projects: projectsResult }),
    ...(threads.status === "fulfilled" && { threads: threads.value }),
    ...(decisions.status === "fulfilled" && { decisions: decisions.value }),
    ...(runs.status === "fulfilled" && { runs: runs.value }),
    ...(pods.status === "fulfilled" && { pods: pods.value.pods }),
    ...(quiet.status === "fulfilled" && { quiet: quiet.value.config }),
    ...(blocks.status === "fulfilled" && { blocks: blocks.value.blocks }),
    ...(rules.status === "fulfilled" && { rules: rules.value.rules }),
    ...(connectors.status === "fulfilled" && { connectors: connectors.value.connectors }),
    ...(allowances.status === "fulfilled" && { allowances: allowances.value }),
    ...(proposals.status === "fulfilled" && { proposals: proposals.value }),
    ...(events.status === "fulfilled" && { events: events.value.items }),
    ...(sync.status === "fulfilled" && { syncProgress: Object.fromEntries(sync.value.peers.map((peer) => [peer.peerUrl, peer])) }),
  };
}

/** Hydrated sync status, keeping any streamed entry that is fresher (peers the pod no longer lists drop out). */
export function mergeSyncProgress(current: Record<string, PeerSyncProgress>, hydrated: Record<string, PeerSyncProgress>): Record<string, PeerSyncProgress> {
  return Object.fromEntries(Object.entries(hydrated).map(([url, item]) => {
    const live = current[url];
    return [url, live && live.updatedAt > item.updatedAt ? live : item];
  }));
}

export function applyEvent(state: HelmStore, event: HelmStreamEvent): Partial<HelmStore> {
  switch (event.type) {
    case "task.created":
    case "task.updated": {
      const task = event.task;
      const inStatus = (status: HistoryStatus) => {
        const cached = state.history[status];
        return cached && (task.status === status ? upsert(cached, task) : cached.filter((item) => item.id !== task.id));
      };
      const tasks = task.status === "shipped" || task.status === "archived"
        ? state.tasks.filter((item) => item.id !== task.id) : upsert(state.tasks, task);
      return { tasks, history: { shipped: inStatus("shipped"), archived: inStatus("archived") } };
    }
    case "breadcrumb.added": {
      const { taskId } = event.breadcrumb;
      return { breadcrumbs: { ...state.breadcrumbs, [taskId]: upsert(state.breadcrumbs[taskId] ?? [], event.breadcrumb) } };
    }
    case "thread.created":
    case "thread.updated":
      return { threads: upsert(state.threads, event.thread) };
    case "message.created": {
      const { id, threadId } = event.message;
      const streaming = { ...state.streaming };
      delete streaming[id];
      return { streaming, messages: { ...state.messages, [threadId]: upsert(state.messages[threadId] ?? [], event.message) } };
    }
    case "message.delta": {
      if (state.messages[event.threadId]?.some((item) => item.id === event.messageId)) return {};
      const text = state.streaming[event.messageId]?.text ?? "";
      return { streaming: { ...state.streaming, [event.messageId]: { threadId: event.threadId, runId: event.runId, text: text + event.delta } } };
    }
    case "project.created":
    case "project.updated":
    case "project.archived": {
      const projects = upsert(state.projects, event.project);
      const archived = !!event.project.archivedAt && state.activeProjectId === event.project.id;
      if (archived) saveActiveProject(null);
      return { projects, ...(archived && { activeProjectId: null }) };
    }
    case "agent.deleted": {
      const selected = state.threads.find((thread) => thread.id === state.threadId);
      return {
        roles: state.roles.filter((role) => role.id !== event.agentId),
        ...(selected?.roleId === event.agentId && { threadId: undefined, messageId: undefined }),
      };
    }
    case "run.started":
    case "run.updated":
      return { runs: upsert(state.runs, event.run) };
    case "run.finished":
      return { runs: upsert(state.runs, event.run),
        streaming: Object.fromEntries(Object.entries(state.streaming).filter(([, item]) => item.runId !== event.run.id)) };
    case "decision.requested":
    case "decision.resolved":
      return { decisions: upsert(state.decisions, event.decision) };
    case "allowance.changed":
      return { allowances: upsert(state.allowances, event.allowance) };
    case "memory.fact.added":
      return { facts: upsert(state.facts, event.fact) };
    case "memory.block.updated":
      return { blocks: upsert(state.blocks, event.block) };
    case "memory.proposal.created":
      return { proposals: upsert(state.proposals, event.proposal) };
    case "event.received":
      return { events: upsert(state.events, event.event).slice(0, 100) };
    case "connector.status":
      return { connectors: state.connectors.map((item) => item.id === event.connectorId ? { ...item, status: event.status } : item) };
    case "pod.status":
      return { pods: state.pods.map((item) => item.id === event.podId ? { ...item, status: event.status } : item) };
    case "quiet_time.changed":
      return { quiet: event.config };
    case "mesh.sync.progress": {
      const { progress } = event;
      const current = state.syncProgress[progress.peerUrl];
      // Ignore a stale frame (e.g. replayed after a fresher `mesh.sync_status` hydrate).
      if (current && current.updatedAt > progress.updatedAt) return {};
      return { syncProgress: { ...state.syncProgress, [progress.peerUrl]: progress } };
    }
    case "heartbeat":
      return {};
  }
}

export const useHelmStore = create<HelmStore>()((set, get) => {
  let syncRefresh: ReturnType<typeof setTimeout> | undefined;
  const accept = (event: HelmStreamEvent) => {
    const before = event.type === "mesh.sync.progress" ? get().syncProgress[event.progress.peerUrl] : undefined;
    set((state) => applyEvent(state, event));
    // Ops applied by a backfill do not stream as task/thread events: reload once a sync that moved data lands.
    if (event.type === "mesh.sync.progress" && event.progress.phase === "idle" && event.progress.appliedOps > 0
        && before && before.phase !== "idle" && before.phase !== "error") {
      clearTimeout(syncRefresh);
      syncRefresh = setTimeout(() => { void get().refreshLive().catch(() => {}); }, 250);
    }
    if (event.type === "task.updated" && event.changed.includes("status") && get().counts.shipped !== undefined) {
      void get().getCounts().catch(() => {});
    }
  };
  let countsGeneration = 0;
  let refreshLive: (() => Promise<void>) | undefined;
  const withLiveClient = async <T>(request: (source: HelmClient) => Promise<T>): Promise<T> => {
    const source = client;
    if (!source || get().mode !== "live") throw new Error("Connect to a Helm pod first.");
    const result = await request(source);
    if (source !== client) throw new Error("The pod connection changed while this request was running. Check its current state.");
    return result;
  };

  return {
    ...emptySnapshot(),
    origin: readDaemonUrl(), mode: "idle", probing: false, hasToken: false, session: 0, streamOnline: false, section: "board", activeProjectId: readActiveProject(),
    breadcrumbs: {}, messages: {}, streaming: {}, history: { shipped: undefined, archived: undefined }, counts: {}, notices: [], podsFocus: 0,
    navigate: (section) => set({ section, taskId: undefined }),
    setActiveProject: (activeProjectId) => {
      saveActiveProject(activeProjectId);
      set({ activeProjectId });
    },
    openProjectModal: (projectModal) => set({ projectModal }),
    createProject: async (input) => {
      const { project } = await get().call("projects.create", input);
      accept({ type: "project.created", project });
      return project;
    },
    updateProject: async (input) => {
      const { project } = await get().call("projects.update", input);
      accept({ type: "project.updated", project });
      return project;
    },
    archiveProject: async (id, archived = true) => {
      const { project } = await get().call("projects.archive", { id, archived });
      accept({ type: archived ? "project.archived" : "project.updated", project });
      return project;
    },
    openTask: (taskId) => set(taskId ? { taskId, section: "board" } : { taskId }),
    openThread: (threadId, messageId) => set({ section: "agents", threadId, messageId, taskId: undefined }),
    openFact: (memoryEntity) => set({ section: "memory", memoryEntity, taskId: undefined }),
    openPods: () => set((state) => ({ section: "system", taskId: undefined, podsFocus: state.podsFocus + 1 })),
    notify: (text) => set((state) => ({ notices: [...state.notices.slice(-2), text] })),
    dismissNotice: () => set((state) => ({ notices: state.notices.slice(1) })),
    stop: () => {
      epoch++;
      clearTimeout(probeTimer);
      connection?.abort();
      client?.close();
      client = undefined;
      retryProbe = undefined;
      refreshLive = undefined;
    },
    disconnect: () => {
      get().stop();
      set({ ...emptySnapshot(), mode: "idle", probing: false, nextRetryAt: undefined, streamOnline: false, issue: undefined,
        issueCode: undefined, hasToken: false, session: get().session + 1, ...clearedView() });
    },
    retryNow: () => { retryProbe?.(); },
    connect: (url, token) => {
      const origin = normalizeDaemonUrl(url);
      saveDaemonUrl(origin);
      get().stop();
      const current = epoch;
      const controller = new AbortController();
      const { signal } = controller;
      connection = controller;
      const live = new HelmClient(origin, undefined, token);
      client = live;
      let pendingEvents: HelmStreamEvent[] | undefined;
      set({ ...emptySnapshot(), origin, mode: "connecting", probing: true, nextRetryAt: undefined, streamOnline: false,
        issue: undefined, issueCode: undefined, hasToken: !!token, session: get().session + 1, ...clearedView() });
      const refresh = async () => {
        pendingEvents = [];
        try {
          const data = await snapshot(live, signal);
          if (epoch !== current) return;
          set((state) => ({ ...data, ...(data.syncProgress && { syncProgress: mergeSyncProgress(state.syncProgress, data.syncProgress) }),
            ...(data.projects && { activeProjectId: validActiveProject(data.projects, state.activeProjectId) }) }));
          const { taskId, threadId, history } = get();
          if (taskId) void get().loadTask(taskId).catch(() => {});
          if (threadId) void get().loadMessages(threadId).catch(() => {});
          for (const status of ["shipped", "archived"] as const) {
            if (history[status]) void get().loadHistory(status).catch(() => {});
          }
          void get().getCounts().catch(() => {});
        } catch (error) {
          if (epoch === current) set({ issue: errorText(error) });
        } finally {
          const events = pendingEvents ?? [];
          pendingEvents = undefined;
          if (epoch === current) events.forEach(accept);
        }
      };
      let refreshing: Promise<void> | undefined;
      const refreshOnce = () => refreshing ??= refresh().finally(() => { refreshing = undefined; });

      let attempts = 0;
      let probing = false;
      const probe = async () => {
        if (probing || epoch !== current) return;
        probing = true;
        set({ probing: true, nextRetryAt: undefined });
        try {
          await live.health(signal);
          if (epoch !== current) return;
          pendingEvents = [];
          live.connect({
            event: (event) => pendingEvents ? pendingEvents.push(event) : accept(event),
            online: () => set({ streamOnline: true }),
            offline: () => set({ streamOnline: false }),
            reconnect: () => { if (get().mode === "live") void refreshOnce(); },
          });
          const data = await snapshot(live, signal);
          if (epoch !== current) return;
          refreshLive = async () => {
            await refreshing;
            if (epoch === current) await refreshOnce();
          };
          set({ ...emptySnapshot(), ...data, mode: "live", probing: false, issue: undefined, issueCode: undefined,
            session: get().session + 1, ...clearedView(),
            ...(data.projects && { activeProjectId: validActiveProject(data.projects, get().activeProjectId) }) });
          retryProbe = undefined;
          const events = pendingEvents;
          pendingEvents = undefined;
          events.forEach(accept);
        } catch (error) {
          if (epoch !== current) return;
          live.close();
          pendingEvents = undefined;
          const code = error instanceof HelmRpcError ? error.code : undefined;
          // A rejected token will not fix itself; wait for the owner instead of hammering the pod.
          const delay = code === "unauthorized" || code === "forbidden" ? undefined : Math.min(30_000, 2000 * 2 ** attempts++);
          set({ mode: "offline", probing: false, issue: errorText(error), issueCode: code,
            nextRetryAt: delay === undefined ? undefined : Date.now() + delay });
          if (delay !== undefined) probeTimer = setTimeout(() => { void probe(); }, delay);
        } finally {
          probing = false;
        }
      };
      retryProbe = () => {
        clearTimeout(probeTimer);
        void probe();
      };
      retryProbe();
    },
    call: (method, params, signal) => withLiveClient((source) => source.call(method, params, signal)),
    callSystem: (method, params, signal) => withLiveClient((source) => source.callSystem(method, params, signal)),
    deleteAgent: async (id) => {
      const { deleted } = await withLiveClient((source) => source.deleteAgent(id));
      accept({ type: "agent.deleted", agentId: id });
      return deleted;
    },
    refreshLive: async () => { await refreshLive?.(); },
    loadTask: async (id) => {
      const { task, breadcrumbs } = await get().call("tasks.get", { id });
      set((state) => ({
        tasks: task.status === "shipped" || task.status === "archived" ? state.tasks : upsert(state.tasks, task),
        breadcrumbs: { ...state.breadcrumbs, [id]: (state.breadcrumbs[id] ?? []).reduce(upsert, breadcrumbs) },
      }));
      return;
    },
    loadMessages: async (threadId) => {
      const { items } = await get().call("threads.messages", { threadId, limit: 100 });
      set((state) => ({ messages: { ...state.messages, [threadId]: (state.messages[threadId] ?? []).reduce(upsert, items) } }));
    },
    loadHistory: async (status) => {
      const session = get().session;
      const items = await allPages((cursor) => get().call("tasks.list", { status: [status], limit: 500, cursor }));
      if (session === get().session) set((state) => ({ history: { ...state.history, [status]: items }, counts: { ...state.counts, [status]: items.length } }));
    },
    getCounts: async () => {
      const generation = ++countsGeneration;
      const session = get().session;
      const count = async (status: HistoryStatus) => {
        let cursor: string | undefined;
        let total = 0;
        const seen = new Set<string>();
        do {
          const page = await get().call("tasks.list", { status: [status], limit: 500, cursor });
          total += page.items.length;
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) throw new Error("Daemon returned a repeated page cursor.");
          if (cursor) seen.add(cursor);
        } while (cursor);
        return total;
      };
      const [shipped, archived] = await Promise.all([count("shipped"), count("archived")]);
      if (generation === countsGeneration && session === get().session) set({ counts: { shipped, archived } });
    },
    quickAdd: async (title, opts = {}) => {
      const state = get();
      const role = state.roles.find((item) => item.slug === "orchestrator") ?? state.roles.find((item) => item.kind === "permanent") ?? state.roles[0];
      const projectId = opts.projectId === undefined ? state.activeProjectId : opts.projectId;
      const { task } = await state.call("tasks.create", {
        title, domain: "hybrid", ownerRoleId: role?.id, status: "working", ...(projectId && { projectId }),
      });
      accept({ type: "task.created", task });
      try {
        await get().sendTaskMessage(task, task.title);
        get().notify(`${task.key} created and dispatched`);
      } catch (error) {
        get().notify(`${task.key} created. Dispatch failed: ${errorText(error)}`);
      }
      return task;
    },
    sendTaskMessage: async (task, content) => {
      const state = get();
      let threadId = task.threadId ?? state.threads.find((item) => item.taskId === task.id && item.kind === "task_thread" && item.status === "active")?.id;
      if (!threadId) {
        const roleId = task.ownerRoleId ?? state.roles.find((item) => item.slug === "orchestrator")?.id ?? state.roles[0]?.id;
        if (!roleId) throw new Error("Assign an agent role to dispatch this task.");
        const { thread } = await state.call("threads.create", { taskId: task.id, kind: "task_thread", title: task.title, roleId });
        threadId = thread.id;
        accept({ type: "thread.created", thread });
      }
      const { message } = await state.call("threads.send", { threadId, content, wake: true });
      accept({ type: "message.created", message });
      return message;
    },
  };
});

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function markThreadRead(threadId: ThreadId) {
  const state = useHelmStore.getState();
  const thread = state.threads.find((item) => item.id === threadId);
  if (!thread?.unreadCount) return;
  await state.call("threads.markRead", { threadId });
  useHelmStore.setState((current) => {
    const latest = current.threads.find((item) => item.id === threadId);
    return latest === thread ? { threads: upsert(current.threads, { ...thread, unreadCount: 0, lastReadAt: nowIso() }) } : {};
  });
}
