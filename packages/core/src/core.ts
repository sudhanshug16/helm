import { createHash } from "node:crypto";
import {
  type AppId,
  DEFAULT_AGENT_SETTING_KEY,
  DEFAULT_MAIN_AGENT_ID,
  DICTATION_HISTORY_SETTING_KEY,
  dueBetween,
  isIdOf,
  isTerminalRunStatus,
  helmAgentTemplate,
  NOBODY,
  RETIRED_INSTRUCTION_HASHES,
  newId,
  pickPod,
  projectThreadId,
  PROTOCOL_VERSION,
  QuietTimeConfig,
  REPLICATION_EVENT_LIMIT,
  RUN_PLACEMENT_SETTING_KEY,
  RUN_TAKEN_UP_SUMMARY,
  RunPlacement,
  sanitizeDisplayName,
  SLACK_MENTIONS_TRIGGER_ID,
  SLACK_TRIGGER_ID,
  type RunComputer,
  type RunPlacementInput,
  type AgentId,
  type AgentRole,
  type AgentRun,
  type AgentRunStatus,
  type AuthorType,
  type Breadcrumb,
  type ChatUi,
  type HelmStreamEvent,
  type MessageDelivery,
  type ModelConfig,
  type OpLogEntry,
  type PeerSyncProgress,
  type PodId,
  type PodNode,
  type PodStatus,
  type Project,
  type ProjectCreateInput,
  type ProjectUpdateInput,
  type RunId,
  type RunWork,
  type Task,
  type TaskCreateInput,
  type TaskStatus,
  type TaskThreadMessage,
  type TaskUpdateInput,
  type Thread,
  type ThreadBulkAction,
  type ThreadId,
  type ThreadLink,
  type ThreadLinkAttachInput,
  type ThreadLinkListInput,
  type ThreadLinkUpdateInput,
  type ThreadMessage,
  type Trigger,
  type TriggerId,
  type TriggerInput,
  type When,
} from "@helm/protocol";
import { HelmDatabase } from "./db/database";
import { HashEmbedder, type Embedder } from "./memory/embedder";
import { MatterStore } from "./memory/matters";
import { OldMemory } from "./memory/old-memory";
import {
  APPROVALS_GONE, OpLogEngine, settingEntityId, SYNCED_TABLES, withoutApprovals,
  type ApplyResult, type FieldValue, type SyncCursor, type SyncedTable,
} from "./oplog/sync";
import type { CoreContext } from "./repositories/context";
import { EventRepository } from "./repositories/events";
import { UserActivityRepository } from "./repositories/activity";
import { IssueReportsRepository } from "./repositories/issues";
import { AutomationKvRepository, AutomationRunsRepository } from "./repositories/automations";
import { AppsRepository, ConflictAnswersRepository, SetupItemsRepository } from "./repositories/apps";
import { MeshRepository, type Lease, type LeaseResult, type RegisterPodInput } from "./repositories/mesh";
import { ProjectRepository } from "./repositories/projects";
import { SkillStore } from "./skills/skill-store";
import { HabitStore } from "./habits/habit-store";
import { RoleRepository } from "./repositories/roles";
import { RunRepository, type RunStatusExtra, type NewRunInput, type TokenUsageDelta } from "./repositories/runs";
import { getLocalMeta, setLocalMeta, SettingsRepository } from "./repositories/settings";
import {
  TaskRepository,
  type AddBreadcrumbInput,
  type CreateTaskOptions,
  type MoveStatusResult,
  type TaskListQuery,
  type TaskListResult,
  type TaskMeta,
} from "./repositories/tasks";
import { threadChanges, type ThreadChanges } from "./repositories/thread-changes";
import { ThreadRepository, type CreateThreadInput, type PostMessageInput, type PostTaskMessageInput } from "./repositories/threads";
import { ThreadLinkRepository } from "./repositories/thread-links";
import { ChatUiRepository, type CreateChatUiInput } from "./repositories/chat-uis";
import { dueKey, TriggerRepository } from "./repositories/triggers";
import { canonicalJson, sourceId } from "./util/canonical";
import { systemClock, type Clock } from "./util/clock";
import { badRequest, conflict, HelmError, notFound } from "./util/errors";

export const HELM_CORE_VERSION = "0.1.0";

/** `targetPodId`: the pod that must take the run, whatever the chat or the owner's order say. `fromPhone`: nobody is "here". */
export type StartRunInput = Omit<NewRunInput, "podId" | "status" | "error"> & { status?: "queued" | "running"; targetPodId?: PodId; fromPhone?: boolean };

/** How many waiting messages one turn of a trigger takes up (`joinQueued`). */
export const MAX_JOINED_MESSAGES = 50;
const OWNER_TIMEZONE_SETTING = "owner_timezone";

const isTimezone = (timeZone: string): boolean => {
  try {
    return !!new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    return false;
  }
};

/** The clock or an event queued it for a trigger. Somebody asked for any other run. */
const startedByItself = (run: AgentRun): boolean => !!run.triggerId && !!(run.dueAt || run.topic);

/** For a trigger that is saved without a name. */
const nameFor = (say: string, when: When): string => (say.trim().split("\n")[0] || (when.kind === "event" ? when.topic : "Schedule")).slice(0, 80);

/** `HelmCore.setSteerHandler`: route a steering message to a thread's active run(s). */
export type SteerHandler = (input: { thread: Thread; message: ThreadMessage; activeRuns: AgentRun[] }) => Pick<SentMessage, "waitsFor"> & { runId: AgentRun["id"] } | undefined;

/** `threads.send`: the stored message and the run acting on it. */
export interface SentMessage {
  message: ThreadMessage;
  runId?: AgentRun["id"];
  /** The message went to a run that was already active. */
  steered?: boolean;
  /** Work of the active run that the message waits for. */
  waitsFor?: RunWork[];
}

/** The owner's message goes to the active run unless asked otherwise; everyone else's waits for the next one. */
const wakeDelivery = (input: { delivery?: MessageDelivery; authorType: string }): MessageDelivery =>
  input.delivery ?? (input.authorType === "owner" ? "steer" : "followup");

export interface HelmCoreOptions {
  /** SQLite file path; default `":memory:"`. */
  path?: string;
  /** Pod identity for a new database. Must match the stored identity of an existing one. */
  podId?: PodId;
  /** Opt in to seeding the canonical Helm agent (with its main thread and catch-all rule) into a brand-new database (default false). */
  seedDefaults?: boolean;
  /** Embedding provider; default is the deterministic offline `HashEmbedder`. */
  embedder?: Embedder;
  /** Injectable clock (tests, simulations). */
  clock?: Clock;
  /** Pods without a heartbeat for this long are reported offline (default 60s). */
  podOfflineAfterMs?: number;
}

const POD_ID_META = "pod_id";
const QUIET_TIME_SETTING = "quiet_time";
const SEEDED_META = "seeded_default_roles";
const ARCHIVED_LANDED_TASK_THREADS_META = "archived_landed_task_threads_v1";
const MESSAGE_SEARCH_INDEX_META = "message_search_index_v1";
export { REPLICATION_EVENT_LIMIT };
const LIVE_REPLICATION_TABLES = new Set<SyncedTable>(["agent_runs", "agent_roles", "connectors", "projects", "skills", "user_habits", "triggers"]);
const DETAIL_REPLICATION_TABLES = new Set<SyncedTable>(["tasks", "threads", "thread_messages", "thread_links", "task_messages", "chat_uis", "matters"]);

/**
 * How connected clients learn about a small synced change to each table: `events` when the events from
 * `applyRemoteOps` update everything a full reload would, else `reload`. Use `reload` when unsure.
 */
export const SYNCED_TABLE_REFRESH: Record<SyncedTable, "events" | "reload"> = {
  tasks: "events",
  threads: "events",
  thread_messages: "events",
  thread_links: "events",
  task_messages: "events",
  chat_uis: "events",
  agent_runs: "events",
  projects: "events",
  skills: "events",
  // Only the keys in `isUnloadedSetting` skip the reload.
  settings: "reload",
  agent_roles: "reload",
  task_breadcrumbs: "reload",
  // Nothing shows these six any more; older versions may still sync a row.
  decisions: "reload",
  allowances: "reload",
  allowance_uses: "reload",
  memory_episodes: "reload",
  memory_facts: "reload",
  working_memory_blocks: "reload",
  boundary_proposals: "reload",
  event_routing_rules: "reload",
  connectors: "reload",
  matters: "reload",
  matter_events: "reload",
  matter_event_links: "reload",
  matter_associations: "reload",
  matter_links: "reload",
  user_habits: "reload",
  triggers: "events",
  apps: "reload",
  app_versions: "reload",
  conflict_answers: "reload",
  setup_items: "reload",
};

/** Open tabs shared by older versions, which still write and sync them. Read only for the name of a pod that left before `mesh.pod.*` existed. */
const SHARED_TABS_PREFIX = "mesh.tabs.";

/** Settings no client reload reads: nothing shows shared tabs any more, and dictation history is fetched when its UI opens. */
const isUnloadedSetting = (entityId: string): boolean =>
  entityId.startsWith(settingEntityId(SHARED_TABS_PREFIX)) ||
  entityId === settingEntityId(DICTATION_HISTORY_SETTING_KEY) ||
  entityId.startsWith(settingEntityId(`${DICTATION_HISTORY_SETTING_KEY}.`)); // one key per saved dictation

/** Whether events can stand in for a reload after this op. The first op of a pod's chain is its first backfill. */
function isCoveredByEvents(raw: unknown): boolean {
  const op = raw as Partial<OpLogEntry> | null;
  const table = op?.payload?.table as SyncedTable;
  if (!op || op.kind === "delete" || op.seq === 1) return false;
  return table === "settings" ? isUnloadedSetting(String(op.entityId)) : SYNCED_TABLE_REFRESH[table] === "events";
}

/** Chats titled by their first question, which only `threads.list` returns (see `ThreadRepository.list`). */
const TITLED_BY_QUESTION = /^(?:(?:Point & )?Ask · .*|Main)?$/is;

/** `needsReload`: ops were applied that the streamed events do not cover, so clients must reload to show them. */
export type RemoteApplyResult = ApplyResult & { needsReload?: true };

type ProjectedRow = Record<string, FieldValue>;

/**
 * Helm's embedded core: one SQLite file holding the work graph, agent roles
 * and runs, memory, and the replicated op log.
 * Every capability the UI has is a method here; `createRpcHandlers` maps the
 * protocol's `RpcMethods` onto it.
 */
export class HelmCore {
  readonly db: HelmDatabase;
  readonly podId: PodId;
  readonly clock: Clock;
  readonly oplog: OpLogEngine;
  readonly settings: SettingsRepository;
  readonly roles: RoleRepository;
  readonly projects: ProjectRepository;
  readonly threads: ThreadRepository;
  readonly threadLinks: ThreadLinkRepository;
  readonly chatUis: ChatUiRepository;
  readonly tasks: TaskRepository;
  readonly runs: RunRepository;
  readonly events: EventRepository;
  readonly triggers: TriggerRepository;
  readonly mesh: MeshRepository;
  /** Pod-local Deterministic Automation run history. */
  readonly automationRuns: AutomationRunsRepository;
  /** Pod-local per-automation key/value state. */
  readonly automationKv: AutomationKvRepository;
  /** Pod-local issue reports queued for Helm Hub. */
  readonly issues: IssueReportsRepository;
  /** Pod-local Helm navigation history + current view (`helm_user_activity`). */
  readonly activity: UserActivityRepository;
  /** Unified memory: Matters with immutable evidence (written by the Memory Writer, `memory_remember` and the Memory view). */
  readonly matters: MatterStore;
  /** Facts, memory blocks and episodes from before Matters. */
  readonly oldMemory: OldMemory;
  /** Why the last copy of old memory into Matters failed. Nothing is lost then, and the next one copies it. */
  memoryProblem?: string;
  /** First-class skills: on-demand runbooks (built-in worker skills + imported / owner-authored ones). */
  readonly skills: SkillStore;
  /** User Habits: the owner's standing preferences in plain English. */
  readonly habits: HabitStore;
  /** Unified Helm Apps and version history (synced). */
  readonly apps: AppsRepository;
  /** Remembered answers to merge conflicts (synced). */
  readonly conflictAnswers: ConflictAnswersRepository;
  /** Company setup items tracking base releases and local state (synced). */
  readonly setupItems: SetupItemsRepository;

  private readonly startedAt: number;
  private readonly listeners = new Set<(e: HelmStreamEvent, remote: boolean) => void>();
  private readonly connectorListeners = new Set<() => void>();
  private readonly roleListeners = new Set<() => void>();

  constructor(opts: HelmCoreOptions = {}) {
    this.clock = opts.clock ?? systemClock;
    this.startedAt = this.clock().getTime();
    this.db = new HelmDatabase({ path: opts.path });

    const stored = getLocalMeta({ db: this.db }, POD_ID_META) as PodId | undefined;
    if (stored && opts.podId && stored !== opts.podId) {
      throw new HelmError("conflict", `database belongs to ${stored}, not ${opts.podId}`);
    }
    this.podId = stored ?? opts.podId ?? newId("pod");
    if (!stored) {
      setLocalMeta({ db: this.db }, POD_ID_META, this.podId);
    }

    this.oplog = new OpLogEngine(this.db, this.podId, this.clock);
    const ctx: CoreContext = { db: this.db, oplog: this.oplog, clock: this.clock, podId: this.podId };
    this.settings = new SettingsRepository(ctx);
    this.roles = new RoleRepository(ctx);
    this.projects = new ProjectRepository(ctx);
    this.threads = new ThreadRepository(ctx, this.roles);
    this.threadLinks = new ThreadLinkRepository(ctx);
    this.chatUis = new ChatUiRepository(ctx);
    this.tasks = new TaskRepository(ctx, this.threads);
    this.runs = new RunRepository(ctx, this.roles);
    this.triggers = new TriggerRepository(ctx);
    this.mesh = new MeshRepository(ctx, opts.podOfflineAfterMs);
    this.automationRuns = new AutomationRunsRepository(ctx);
    this.automationKv = new AutomationKvRepository(ctx);
    this.issues = new IssueReportsRepository(ctx);
    this.activity = new UserActivityRepository(ctx);
    this.events = new EventRepository(ctx);
    this.matters = new MatterStore(this.db, this.oplog, this.clock, opts.embedder ?? new HashEmbedder(), {
      bump: () => this.bumpMemoryRev(),
      changed: (matter) => this.emit({ type: "memory.matter.updated", matter }),
    });
    const fresh = this.oplog.isEmpty();
    this.skills = new SkillStore(ctx, (skill) => {
      this.bumpMemoryRev();
      this.emit({ type: "skill.updated", skill });
    });
    this.oldMemory = new OldMemory(ctx, this.matters, this.skills);
    this.habits = new HabitStore(ctx, (change) => {
      // Habits live in every agent's volatile prompt: harness sessions re-send it when memoryRev moves.
      this.bumpMemoryRev();
      if ("deleted" in change) this.emit({ type: "habit.deleted", habitId: change.deleted });
      else this.emit({ type: "habit.updated", habit: change });
    });
    this.apps = new AppsRepository(ctx);
    this.conflictAnswers = new ConflictAnswersRepository(ctx);
    this.setupItems = new SetupItemsRepository(ctx);
    this.retireApprovals();
    // No-op on a fresh pod. Built-in skills are seeded at daemon boot (`HelmDaemon`) or with `seedDefaults`,
    // so a bare core still starts with an empty op log.
    this.carryOverMemory();
    // Order matters: link any orphan primary chats first, then sync canonical `T-<n>: <title>` across
    // both dedicated `task_thread`s and primary `side_chat`s (`tasks.thread_id`), with zero oplog writes once synced.
    this.threads.linkOrphanTaskChats();
    this.threads.syncTaskThreadTitles();
    // One-time backfill on upgrade: archive active task_threads whose task already shipped/archived,
    // without re-archiving any chat the owner later revives from History.
    if (!getLocalMeta(ctx, ARCHIVED_LANDED_TASK_THREADS_META)) {
      this.threads.archiveLandedTaskThreads();
      setLocalMeta(ctx, ARCHIVED_LANDED_TASK_THREADS_META, "1");
    }

    // One-time build of the pod-local mark-free message search index for existing messages,
    // followed by live projection maintenance on every local or remote message / chat UI op.
    if (!getLocalMeta(ctx, MESSAGE_SEARCH_INDEX_META)) {
      this.threads.rebuildSearchIndex();
      setLocalMeta(ctx, MESSAGE_SEARCH_INDEX_META, "1");
    }
    this.oplog.setAfterProjection((table, entityId, doc, deleted) => {
      if (table === "thread_messages" || table === "task_messages") {
        if (deleted) {
          this.threads.deleteFromSearchIndex(entityId);
          return;
        }
        const threadId = typeof doc.thread_id === "string" ? doc.thread_id : "";
        const createdAt = typeof doc.created_at === "string" ? doc.created_at : "";
        if (!threadId || !createdAt) return;
        this.threads.indexMessageRow({
          id: entityId,
          thread_id: threadId,
          author_type: typeof doc.author_type === "string" ? doc.author_type : "owner",
          author_id: typeof doc.author_id === "string" ? doc.author_id : "",
          author_name: typeof doc.author_name === "string" ? doc.author_name : "",
          content: typeof doc.content === "string" ? doc.content : "",
          attachments_json: typeof doc.attachments_json === "string" ? doc.attachments_json : "[]",
          tool_calls_json: typeof doc.tool_calls_json === "string" ? doc.tool_calls_json : "[]",
          order_json: typeof doc.order_json === "string" ? doc.order_json : null,
          created_at: createdAt,
        });
      } else if (table === "chat_uis" && !deleted) {
        const threadId = typeof doc.thread_id === "string" ? doc.thread_id : "";
        if (threadId) this.threads.reindexThreadUis(threadId, typeof doc.run_id === "string" ? doc.run_id : null);
      }
    });

    if (opts.seedDefaults === true && !getLocalMeta(ctx, SEEDED_META)) {
      if (this.roles.list({ includeDeleted: true }).length === 0 && fresh) {
        this.ensureDefaultMainAgent();
        this.skills.seedBuiltins();
      }
      setLocalMeta(ctx, SEEDED_META, this.clock().toISOString());
    }
  }

  private rev = 0;

  /**
   * Moves whenever something in an agent's changing context does: Matters, skills, habits, projects. Harness sessions
   * compare it with the one they last saw to decide when to send that part of the system prompt again.
   */
  get memoryRev(): number {
    return this.rev;
  }

  private bumpMemoryRev(): void {
    this.rev++;
  }

  /** Make skills of old `guide:*` blocks and Matters of the other old memory. Runs at each start, and after a sync that brought some. */
  carryOverMemory(): void {
    try {
      this.skills.migrateLegacyGuides();
      this.oldMemory.carryOver();
      this.memoryProblem = undefined;
    } catch (e) {
      this.memoryProblem = (e as Error).message;
    }
  }

  /** Rewrite the rows older versions left (see `withoutApprovals`). Nothing is left to do after the first start. */
  private retireApprovals(): void {
    this.db.tx(() => {
      // Only the pod a run belongs to ends it for the others, so older versions there stop showing it as active.
      for (const { id } of this.db.all<{ id: string }>("SELECT id FROM agent_runs WHERE status = 'waiting_decision' AND pod_id = ?", this.podId)) {
        try {
          this.oplog.commit("agent_runs", id, "patch", { status: "failed", finished_at: this.clock().toISOString(), error: APPROVALS_GONE });
        } catch {
          // Its chat or task is not here, so it cannot be written as an op. The update below still ends it on this pod.
        }
      }
      const rows = [
        ...this.db.all<ProjectedRow>("SELECT * FROM agent_runs WHERE status = 'waiting_decision'").map((row) => ["agent_runs", row] as const),
        ...this.db.all<ProjectedRow>("SELECT * FROM user_habits").map((row) => ["user_habits", row] as const),
      ];
      for (const [table, row] of rows) {
        const change = Object.entries(withoutApprovals(table, row));
        if (!change.length) continue;
        this.db.run(`UPDATE ${table} SET ${change.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`, ...change.map(([, value]) => value), row.id ?? null);
      }
    });
  }

  /** Open (or create) a database file. */
  static open(path: string, opts: Omit<HelmCoreOptions, "path"> = {}): HelmCore {
    return new HelmCore({ ...opts, path });
  }

  close(): void {
    this.listeners.clear();
    this.connectorListeners.clear();
    this.db.close();
  }

  /* ======================================================================== */
  /* Stream                                                                   */
  /* ======================================================================== */

  /** Subscribe to stream events. The second argument marks events projected from another pod. */
  subscribe(fn: (e: HelmStreamEvent, remote: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private held?: [HelmStreamEvent, boolean][];

  /** One transaction whose events go out once it is stored, so nobody hears of a write that was rolled back. */
  private atomically<T>(work: () => T): T {
    if (this.held) return work();
    const events: [HelmStreamEvent, boolean][] = this.held = [];
    let result: T;
    try {
      result = this.db.tx(work);
    } finally {
      this.held = undefined;
    }
    for (const [event, remote] of events) this.emit(event, remote);
    return result;
  }

  private emit(e: HelmStreamEvent, remote = false): void {
    if (this.held) {
      this.held.push([e, remote]);
      return;
    }
    for (const fn of this.listeners) {
      try {
        fn(e, remote);
      } catch {
        // listener errors never affect core operations
      }
    }
  }

  health(): { ok: boolean; podId: PodId; version: string; protocolVersion: number; uptimeSec: number } {
    return {
      ok: true,
      podId: this.podId,
      version: HELM_CORE_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      uptimeSec: Math.max(0, (this.clock().getTime() - this.startedAt) / 1000),
    };
  }

  /* ======================================================================== */
  /* Projects                                                                 */
  /* ======================================================================== */

  listProjects(opts: { includeArchived?: boolean } = {}): Project[] {
    return this.projects.list(opts);
  }

  getProject(idOrSlug: string): Project | undefined {
    return this.projects.resolve(idOrSlug);
  }

  createProject(input: ProjectCreateInput): Project {
    const project = this.projects.create(input);
    this.emit({ type: "project.created", project });
    return project;
  }

  updateProject(input: ProjectUpdateInput): Project {
    const before = this.projects.require(input.id);
    const project = this.projects.update(input);
    if (project.name !== before.name || project.description !== before.description) {
      this.bumpMemoryRev();
    }
    this.emit({ type: "project.updated", project });
    if (project.name !== before.name) {
      const canonicalId = projectThreadId(project.id);
      if (this.threads.get(canonicalId)) {
        this.retitleThread(canonicalId, project.name);
      }
    }
    return project;
  }

  /** Ensure and return a project's canonical context chat (unarchiving it if archived). */
  ensureProjectThread(projectId: string): Thread {
    const { thread, created, restored } = this.threads.ensureProjectThreadWithResult(projectId);
    if (created) this.emit({ type: "thread.created", thread });
    else if (restored) this.emit({ type: "thread.updated", thread });
    return thread;
  }

  /** Archive (default) or restore a project. Tasks, decisions and memory in it are untouched. */
  archiveProject(id: string, archived = true): Project {
    const before = this.projects.require(id);
    const project = this.projects.archive(before.id, archived);
    if (!!before.archivedAt !== !!project.archivedAt) {
      this.emit({ type: archived ? "project.archived" : "project.updated", project });
    }
    return project;
  }

  /* ======================================================================== */
  /* Tasks                                                                    */
  /* ======================================================================== */

  /** With `opts.id`, creating the same task again returns the one already there. */
  createTask(input: TaskCreateInput, opts: CreateTaskOptions = {}): Task {
    const created = opts.id && this.tasks.get(opts.id);
    if (created) return created;
    const fromOutside = Boolean(opts.fromOutside || (opts.byRunId && this.startedByOutsideEvent(opts.byRunId)));
    const task = this.tasks.create(input, { ...opts, ...(fromOutside ? { fromOutside: true } : {}) });
    this.emit({ type: "task.created", task });
    return task;
  }

  /** `tasks.get` by id, `{ id }`, `{ key }`, or a `T-N` string. */
  getTask(ref: string | { id: string } | { key: string }): { task: Task; breadcrumbs: Breadcrumb[] } {
    if (typeof ref === "string") return this.tasks.getWithTimeline({ id: this.tasks.require(ref).id });
    return this.tasks.getWithTimeline(ref);
  }

  listTasks(q: TaskListQuery = {}): TaskListResult {
    return this.tasks.list(q);
  }

  getTaskMeta(idOrKey: string): TaskMeta {
    return this.tasks.meta(idOrKey);
  }

  /** `byRunId`: the turn that does it, for triggers that wait for such a change. */
  updateTask(idOrKey: string, patch: TaskUpdateInput, actor = "owner", byRunId?: RunId): Task {
    const before = this.tasks.require(idOrKey);
    let task = this.tasks.update(before.id, patch, actor);
    if (byRunId && this.startedByOutsideEvent(byRunId) && !task.fromOutside) {
      this.tasks.setFromOutside(task.id, true);
      task = this.tasks.require(task.id);
    } else if (!byRunId && actor === "owner" && patch.description !== undefined && task.fromOutside) {
      // The owner wrote anew what is to be done: it is his own again.
      this.tasks.setFromOutside(task.id, false);
      task = this.tasks.require(task.id);
    }
    this.emit({ type: "task.updated", task, changed: Object.keys(patch).filter((key) => key !== "status" || before.status !== task.status), ...(byRunId && { byRunId }) });
    if (task.title !== before.title) {
      const nextTitle = `${task.key}: ${task.title}`;
      const toRetitle = new Set<string>(
        this.threads.list({ taskId: task.id, kind: "task_thread", limit: 20 }).items.map((thread) => thread.id),
      );
      if (task.threadId) {
        const primary = this.threads.get(task.threadId);
        if (primary && primary.taskId === task.id) toRetitle.add(primary.id);
      }
      for (const threadId of toRetitle) {
        this.retitleThread(threadId, nextTitle);
      }
    }
    return task;
  }

  /** Validated transition + breadcrumb; shipping / archiving auto-archives linked side chats. */
  moveTaskStatus(idOrKey: string, to: TaskStatus, actor = "owner", note?: string, byRunId?: RunId): MoveStatusResult {
    const result = this.tasks.moveStatus(this.tasks.require(idOrKey).id, to, actor, note);
    if (result.breadcrumb) this.emitTaskTransition(result, byRunId);
    return result;
  }

  private emitTaskTransition(result: MoveStatusResult, byRunId?: RunId): void {
    this.emit({ type: "task.updated", task: result.task, changed: ["status"], ...(byRunId && { byRunId }) });
    if (result.breadcrumb) this.emit({ type: "breadcrumb.added", breadcrumb: result.breadcrumb });
    for (const id of result.archivedThreadIds) {
      const thread = this.threads.get(id);
      if (thread) this.emit({ type: "thread.updated", thread });
    }
  }

  addBreadcrumb(input: AddBreadcrumbInput): Breadcrumb {
    const b = this.tasks.addBreadcrumb({ ...input, taskId: this.tasks.require(input.taskId).id });
    this.emit({ type: "breadcrumb.added", breadcrumb: b });
    return b;
  }

  commentOnTask(idOrKey: string, text: string, actor = "owner"): { breadcrumb: Breadcrumb } {
    const r = this.tasks.comment(idOrKey, text, actor);
    this.emit({ type: "breadcrumb.added", breadcrumb: r.breadcrumb });
    return r;
  }

  postTaskMessage(idOrKey: string, input: PostTaskMessageInput): TaskThreadMessage {
    const m = this.tasks.postMessage(idOrKey, input);
    this.afterTaskMessage(m);
    return m;
  }

  postTaskResult(idOrKey: string, input: Omit<PostTaskMessageInput, "kind">): TaskThreadMessage {
    const fromOutside = Boolean(input.fromOutside || (input.runId && this.startedByOutsideEvent(input.runId)));
    const m = this.tasks.postResult(idOrKey, fromOutside ? { ...input, fromOutside: true } : input);
    if (fromOutside) this.tasks.setFromOutside(m.taskId, true);
    this.afterTaskMessage(m);
    return m;
  }

  private afterTaskMessage(m: TaskThreadMessage): void {
    const message = this.threads.getMessage(m.id);
    if (!message) return;
    this.emit({ type: "message.created", message });
    // The message moved the thread up the chat list and may have raised its unread count.
    this.emit({ type: "thread.updated", thread: this.threads.require(message.threadId) });
  }

  listTaskMessages(idOrKey: string): TaskThreadMessage[] {
    return this.tasks.listMessages(idOrKey);
  }

  markTaskRead(idOrKey: string): Task {
    return this.tasks.markRead(idOrKey);
  }

  searchTasks(query: string, limit?: number): Task[] {
    return this.tasks.search(query, limit);
  }

  /* ======================================================================== */
  /* Threads & side chats                                                     */
  /* ======================================================================== */

  /** With `input.id`, creating the same chat again returns the one already there. */
  createThread(input: CreateThreadInput): Thread {
    const created = input.id && this.threads.get(input.id);
    if (created) return created;
    const taskBefore = input.taskId ? this.tasks.get(input.taskId) : undefined;
    const thread = this.threads.create(input);
    this.emit({ type: "thread.created", thread });
    const task = taskBefore && this.tasks.get(taskBefore.id);
    if (task && task.threadId !== taskBefore.threadId) this.emit({ type: "task.updated", task, changed: ["threadId"] });
    return thread;
  }

  getThread(id: string): Thread | undefined {
    return this.threads.get(id);
  }

  listThreads(q: Parameters<ThreadRepository["list"]>[0] = {}): { items: Thread[]; nextCursor?: string } {
    return this.threads.list(q);
  }

  listThreadMessages(threadId: string, q: Parameters<ThreadRepository["listMessages"]>[1] = {}) {
    return this.threads.listMessages(threadId, q);
  }

  /** `threads.search`: chats by title and message contents. */
  searchThreads(q: { query: string; limit?: number }) {
    return { items: this.threads.search(q) };
  }

  /** `threads.find`: matching messages within one chat (including messages not loaded by the client). */
  findInThread(q: { threadId: string; query: string; limit?: number }) {
    return this.threads.findInThread(q);
  }

  /**
   * `threads.editMessage`: edit the owner's last message while keeping its previous version(s),
   * and optionally cancel any in-flight run and start a fresh turn for the edited prompt.
   */
  editThreadMessage(threadId: string, messageId: string, content: string, opts: { wake?: boolean } = {}): { message: ThreadMessage; runId?: RunId } {
    const wake = opts.wake ?? true;
    return this.atomically(() => {
      const thread = this.threads.require(threadId);
      const message = this.threads.editMessage(threadId, messageId, content);
      this.emit({ type: "message.updated", message });
      if (!wake) return { message };
      for (const active of this.listActiveRuns().filter((run) => run.threadId === threadId)) {
        this.cancelRun(active.id);
      }
      const run = this.startRun({
        agentId: thread.roleId,
        threadId: thread.id,
        taskId: thread.taskId,
        messageId: message.id,
      });
      return { message, runId: run.id };
    });
  }

  replyToThread(threadId: string, input: PostMessageInput): ThreadMessage {
    const fromOutside = Boolean(input.fromOutside || (input.runId && this.startedByOutsideEvent(input.runId)));
    const message = this.threads.reply(threadId, fromOutside ? { ...input, fromOutside: true } : input);
    this.emit({ type: "message.created", message });
    this.emit({ type: "thread.updated", thread: this.threads.require(threadId) });
    return message;
  }

  /** Store an immutable inline UI snapshot (`chat_uis`) and publish `message.ui`. */
  createChatUi(input: CreateChatUiInput): ChatUi {
    const ui = this.chatUis.create(input);
    this.emit({ type: "message.ui", ui });
    return ui;
  }

  /**
   * Delivers a steering message to a thread's active run (installed by the daemon's agent runtime).
   * Returns the run that will act on the message, or `undefined` when it cannot be steered (the
   * caller then queues a follow-up run instead).
   */
  private steerHandler?: SteerHandler;

  setSteerHandler(fn: SteerHandler | undefined): void {
    this.steerHandler = fn;
  }

  /**
   * `threads.send`: post a message and, when `wake`, queue a run of Helm
   * (execution belongs to the daemon's agent runtime). A thread still tagged
   * with a legacy / unassigned role id is re-pointed at Helm before posting, so
   * a failed wake never leaves a duplicate message behind.
   *
   * While the thread already has an active run, `delivery` decides what the wake does: `steer` (the
   * default for owner messages) hands the message to that run right away through the steer handler
   * (`steered: true`, `runId` = the run acting on it); `followup` (default for everyone else) queues
   * a new run behind the active one. The message itself is always emitted first.
   *
   * The message and its run are stored together or not at all. Clients whose reply got lost send again with the same
   * `id`: that returns the first attempt's message and run.
   *
   * `fromPhone`: nobody wrote it on this computer. `triggerId`: the trigger whose work somebody asked for now.
   */
  sendToThread(
    threadId: string,
    input: PostMessageInput & { wake?: boolean; targetPodId?: PodId; delivery?: MessageDelivery; triggerId?: TriggerId; fromPhone?: boolean },
  ): SentMessage {
    const thread = this.threads.require(threadId);
    const sent = input.id && this.threads.getMessage(input.id);
    return sent ? this.sentBefore(thread, sent, input) : this.atomically(() => this.postAndWake(thread, input));
  }

  /** The answer for a message id that is already stored. Never another chat's or author's message. */
  private sentBefore(thread: Thread, message: ThreadMessage, input: Parameters<HelmCore["sendToThread"]>[1]): SentMessage {
    const home = this.threads.get(message.threadId);
    const sameChat = message.threadId === thread.id
      // A task's messages go to its current task thread, whichever of its task threads they were sent to.
      || (thread.kind === "task_thread" && home?.kind === "task_thread" && home.taskId === thread.taskId);
    if (!sameChat || message.authorType !== input.authorType || message.authorId !== input.authorId) {
      throw conflict(`message id ${message.id} is already in use`);
    }
    if (input.wake === false) return { message };
    const active = this.listActiveRuns().filter((r) => r.threadId === message.threadId);
    // It waits for the running one to finish its work.
    const waiting = active.some((r) => r.status === "running") && active.find((r) => r.status === "queued" && r.waiting?.includes(message.id));
    if (waiting) return { message, runId: waiting.id };
    const steer = wakeDelivery(input) === "steer" && !input.targetPodId;
    const found = this.runs.forMessage(message, steer);
    // None: the message was sent through another pod, and its run has not synced to this one yet.
    return found ? { message, runId: found.run.id, ...(found.steered && { steered: true }) } : { message };
  }

  /** Make a background worker an independent chat: it no longer reports back to the chat that started it. */
  detachThread(threadId: string): Thread {
    const before = this.threads.require(threadId);
    const thread = this.threads.detachHandoff(threadId);
    if (before.handoff) this.emit({ type: "thread.updated", thread });
    return thread;
  }

  private postAndWake(thread: Thread, input: Parameters<HelmCore["sendToThread"]>[1]): SentMessage {
    const threadId = thread.id;
    // A worker's first message is its brief. Once a person writes there after that, the chat is theirs.
    if (thread.handoff && (input.authorType === "owner" || input.authorType === "team_member") && this.threads.messageCount(threadId) > 0) {
      thread = this.detachThread(threadId);
    }
    let agentId: AgentId | undefined;
    if (input.wake !== false) {
      agentId = this.resolveThreadWakeRole(thread);
    }
    const { delivery: _delivery, wake: _wake, targetPodId: _target, triggerId, fromPhone, ...post } = input;
    const message = this.replyToThread(threadId, post);
    if (!agentId) return { message };
    if (wakeDelivery(input) === "steer" && !input.targetPodId && this.steerHandler) {
      const activeRuns = this.listActiveRuns().filter((r) => r.threadId === threadId);
      if (activeRuns.length) {
        try {
          const steered = this.steerHandler({ thread: this.threads.require(threadId), message, activeRuns });
          if (steered) return { message, ...steered, ...(!steered.waitsFor && { steered: true }) };
        } catch {
          // Could not steer (run finished concurrently, harness gone): queue a follow-up run instead.
        }
      }
    }
    const run = this.startRun({ agentId, threadId, taskId: thread.taskId, targetPodId: input.targetPodId, triggerId, fromPhone, messageId: message.id });
    return { message, runId: run.id };
  }

  /** Helm is the only agent: every wake runs it. */
  private resolveThreadWakeRole(thread: Thread): AgentId {
    const helm = this.getDefaultRoleId();
    if (!helm) throw notFound("agent role", DEFAULT_MAIN_AGENT_ID);
    if (thread.roleId !== helm) this.emit({ type: "thread.updated", thread: this.threads.reassignThread(thread.id, helm) });
    return helm;
  }

  /** Fork a thread at a message into a new side chat carrying the history up to that point. */
  branchThread(threadId: string, branchFromMessageId: string, opts: { title?: string } = {}): Thread {
    const thread = this.threads.branch(threadId, branchFromMessageId, opts);
    this.emit({ type: "thread.created", thread });
    return thread;
  }

  markThreadRead(threadId: string): void {
    const before = this.threads.require(threadId);
    this.threads.markRead(threadId);
    // Other clients (desktop windows, mobile) drop the unread badge right away.
    if (before.unreadCount > 0) this.emit({ type: "thread.updated", thread: this.threads.require(threadId) });
  }

  markThreadUnread(threadId: string): Thread {
    const before = this.threads.require(threadId);
    const thread = this.threads.markUnread(threadId);
    if (thread.unreadCount !== before.unreadCount) this.emit({ type: "thread.updated", thread });
    return thread;
  }

  /**
   * Rename a thread (replicated) and emit `thread.updated`. With `ifTitle`, only when the title is
   * still exactly that (returns `undefined` otherwise, nothing written or emitted).
   */
  retitleThread(threadId: string, title: string, opts: { ifTitle?: string } = {}): Thread | undefined {
    const before = this.threads.require(threadId).title;
    const thread = this.threads.setTitle(threadId, title, opts);
    if (thread && thread.title !== before) this.emit({ type: "thread.updated", thread });
    return thread;
  }

  archiveThread(threadId: string): Thread {
    const thread = this.threads.archive(threadId);
    this.emit({ type: "thread.updated", thread });
    return thread;
  }

  unarchiveThread(threadId: string): Thread {
    const thread = this.threads.unarchive(threadId);
    this.emit({ type: "thread.updated", thread });
    return thread;
  }

  /** Keep a chat on one computer (`only`), or run it there first; `null`: the owner's order decides. Emits `thread.updated`. */
  setThreadPod(threadId: string, podId: PodId | null, only = true): Thread {
    const thread = this.threads.setPod(threadId, podId, only);
    this.emit({ type: "thread.updated", thread });
    return thread;
  }

  /** Mass mark read / archive / unarchive in one transaction; emits `thread.updated` per changed thread. */
  bulkUpdateThreads(threadIds: readonly string[], action: ThreadBulkAction): Thread[] {
    const changed = this.threads.bulk(threadIds, action);
    for (const thread of changed) this.emit({ type: "thread.updated", thread });
    return changed;
  }

  /** The task's live thread (created on first dispatch) that a routed event wakes Helm in. */
  ensureTaskDispatchThread(taskId: string): Thread {
    const known = new Set(this.threads.list({ taskId: this.tasks.require(taskId).id, kind: "task_thread", limit: 1000 }).items.map((t) => t.id));
    const thread = this.threads.ensureTaskThread(taskId, { dispatch: true });
    if (!known.has(thread.id)) this.emit({ type: "thread.created", thread });
    return thread;
  }

  /**
   * Link, relink or unlink a side chat and a task (`taskRef`: task id or key like `T-522`, or `null`).
   * Emits `thread.updated` and `task.updated` for each task whose primary `threadId` changed.
   */
  linkThreadToTask(threadId: string, taskRef: string | null): { thread: Thread; task?: Task; previousTask?: Task } {
    const taskId = taskRef === null ? null : this.tasks.require(taskRef).id;
    const before = this.threads.require(threadId);
    const prevTaskBefore = before.taskId ? this.tasks.get(before.taskId) : undefined;
    const targetBefore = taskId ? this.tasks.require(taskId) : undefined;
    const { thread, previousTaskId } = this.threads.linkTask(threadId, taskId);
    if (thread.taskId !== before.taskId || thread.title !== before.title || thread.updatedAt !== before.updatedAt) {
      this.emit({ type: "thread.updated", thread });
    }
    const task = taskId ? this.tasks.require(taskId) : undefined;
    if (task && task.threadId !== targetBefore?.threadId) this.emit({ type: "task.updated", task, changed: ["threadId"] });
    const previousTask = previousTaskId && previousTaskId !== taskId ? this.tasks.get(previousTaskId) : undefined;
    if (previousTask && previousTask.threadId !== prevTaskBefore?.threadId) {
      this.emit({ type: "task.updated", task: previousTask, changed: ["threadId"] });
    }
    return { thread, ...(task && { task }), ...(previousTask && { previousTask }) };
  }

  /** Helm's main chat, created on first use. */
  ensureRoleMainThread(roleId: string = DEFAULT_MAIN_AGENT_ID): Thread {
    const { thread, created } = this.threads.ensureRoleMainThreadWithResult(roleId);
    if (created) this.emit({ type: "thread.created", thread });
    return thread;
  }

  /* ======================================================================== */
  /* Thread links (external objects attached to chats)                        */
  /* ======================================================================== */

  listThreadLinks(q: ThreadLinkListInput = {}): ThreadLink[] {
    return this.threadLinks.list(q);
  }

  getThreadLink(id: string, opts?: { includeRemoved?: boolean }): ThreadLink | undefined {
    return this.threadLinks.get(id, opts);
  }

  attachThreadLink(input: ThreadLinkAttachInput): { link: ThreadLink; created: boolean } {
    const result = this.threadLinks.attach(input);
    this.emit({ type: "thread.link.updated", link: result.link });
    return result;
  }

  updateThreadLink(id: string, patch: Omit<ThreadLinkUpdateInput, "id">): ThreadLink {
    const link = this.threadLinks.update(id, patch);
    this.emit({ type: "thread.link.updated", link });
    return link;
  }

  removeThreadLink(id: string): ThreadLink {
    const before = this.threadLinks.get(id, { includeRemoved: true });
    const link = this.threadLinks.remove(id);
    if (!before?.removedAt) {
      this.emit({ type: "thread.link.removed", linkId: link.id, threadId: link.threadId });
    }
    return link;
  }

  /* ======================================================================== */
  /* Agents & runs                                                            */
  /* ======================================================================== */

  listRoles(): AgentRole[] {
    return this.roles.list();
  }

  getRole(idOrSlug: string): AgentRole | undefined {
    return this.roles.get(idOrSlug) ?? this.roles.getBySlug(idOrSlug);
  }

  /** `agents.upsert`: configure the one Helm agent (model, harness, instructions, pod overrides); creates it when missing. */
  upsertRole(input: { id?: string; role: unknown }): { role: AgentRole } {
    const before = this.getDefaultRoleId();
    const { role, main } = this.db.tx(() => {
      const { role } = this.roles.upsert(input);
      return { role, main: this.threads.ensureRoleMainThreadWithResult(role.id) };
    });
    if (main.created) this.emit({ type: "thread.created", thread: main.thread });
    this.emitDefaultChange(before);
    this.emitRoleChange();
    return { role };
  }

  onRoleChange(listener: () => void): () => void {
    this.roleListeners.add(listener);
    return () => this.roleListeners.delete(listener);
  }

  private emitRoleChange(): void {
    for (const listener of this.roleListeners) {
      try {
        listener();
      } catch {
        // Runtime listeners never affect writes.
      }
    }
  }

  /** Helm, the one agent (`DEFAULT_MAIN_AGENT_ID`), when it exists on this pod. */
  getDefaultRoleId(): AgentId | undefined {
    return this.roles.get(DEFAULT_MAIN_AGENT_ID)?.id;
  }

  private emitDefaultChange(before: AgentId | undefined): void {
    const after = this.getDefaultRoleId();
    if (after !== before) this.emit({ type: "agent.default_changed", defaultRoleId: after ?? null });
  }

  /** True when `ensureDefaultMainAgent` would seed: no live roles and the canonical Helm agent never existed here. */
  needsDefaultMainAgent(): boolean {
    return this.roles.list().length === 0 && !this.roles.everExisted(DEFAULT_MAIN_AGENT_ID);
  }

  /**
   * Give Helm the current shipped instructions when its row still holds, word for word, an older shipped
   * text (the row is seeded once and carried through migrations). Instructions the owner edited are kept.
   */
  refreshShippedInstructions(): boolean {
    const role = this.roles.get(DEFAULT_MAIN_AGENT_ID);
    if (!role) return false;
    const hash = createHash("sha256").update(role.systemInstructions).digest("hex");
    if (!RETIRED_INSTRUCTION_HASHES.has(hash)) return false;
    const { systemInstructions, description } = helmAgentTemplate(role.modelConfig);
    this.upsertRole({ id: role.id, role: { ...role, systemInstructions, description } });
    return true;
  }

  /**
   * Seed the out-of-the-box setup on a pod with no agents: the canonical Helm agent
   * (`DEFAULT_MAIN_AGENT_ID`) with its main thread, the default-agent setting,
   * and the Slack trigger.
   *
   * Idempotent, and never resurrects: once Helm existed (even if since deleted),
   * it is not seeded again. Everything is written as seed ops under fixed ids,
   * so pods that booted independently converge on one Helm agent, and any real
   * edit or delete wins over a seed.
   */
  ensureDefaultMainAgent(opts: { modelConfig?: ModelConfig } = {}): { created: boolean; role?: AgentRole } {
    if (!this.needsDefaultMainAgent()) return { created: false };
    const before = this.getDefaultRoleId();
    const seeded = this.db.tx(() => {
      if (!this.needsDefaultMainAgent()) return undefined;
      const role = this.roles.seed(DEFAULT_MAIN_AGENT_ID, helmAgentTemplate(opts.modelConfig));
      const main = this.threads.ensureRoleMainThreadWithResult(role.id, { seed: true });
      this.oplog.commit("settings", settingEntityId(DEFAULT_AGENT_SETTING_KEY), "upsert", {
        key: DEFAULT_AGENT_SETTING_KEY,
        value_json: JSON.stringify(role.id),
        updated_at: this.clock().toISOString(),
      }, { seed: true });
      return { role, main };
    });
    if (!seeded) return { created: false };
    if (seeded.main.created) this.emit({ type: "thread.created", thread: seeded.main.thread });
    this.emitDefaultChange(before);
    this.seedSlackTrigger({ onlyIfConnected: true });
    return { created: true, role: seeded.role };
  }

  /** The computers that take a turn, in the owner's order (replicated setting). */
  getRunPlacement(): RunPlacement {
    return RunPlacement.parse(this.settings.get(RUN_PLACEMENT_SETTING_KEY, {}));
  }

  setRunPlacement(placement: RunPlacementInput): RunPlacement {
    return this.settings.set(RUN_PLACEMENT_SETTING_KEY, RunPlacement.parse(placement));
  }

  /**
   * Installed by the daemon, which knows more than the registry: pods behind the Hub, who has the harness and the
   * folder, who works on this chat now. `pick` chooses the pod for a new run, or `NOBODY` when the Hub shall give it
   * away. `here`: somebody wrote on this computer, so "here" in the owner's order means it.
   */
  private runPlaces?: { pick: (thread: Thread, opts: { here: boolean }) => PodId; computers: () => RunComputer[] };

  setRunPlaces(places: HelmCore["runPlaces"]): void {
    this.runPlaces = places;
  }

  /** Where a new run of this chat goes: its own computer, even when that one is away, else the first one online in the owner's order. */
  private podForThread(threadId: string, here: boolean): PodId {
    const thread = this.threads.get(threadId);
    if (thread && this.runPlaces) return this.runPlaces.pick(thread, { here });
    const pinned = thread?.pinnedPodId;
    if (pinned) return pinned;
    const online = this.mesh.listPods().pods.filter((pod) => pod.status !== "offline").map((pod) => pod.id);
    const { order, off } = this.getRunPlacement();
    const wanted = { order: thread?.firstPodId ? [thread.firstPodId, ...order] : order, off };
    return (pickPod(wanted, [...new Set([this.podId, ...online])], here ? this.podId : undefined) ?? this.podId) as PodId;
  }

  startRun({ targetPodId, fromPhone, ...input }: StartRunInput): AgentRun {
    return this.db.tx(() => {
      const here = !fromPhone && !input.triggerId && !input.topic;
      const run = this.runs.start({ ...input, podId: targetPodId ?? this.podForThread(input.threadId, here) });
      if (run.taskId) {
        this.addBreadcrumb({
          taskId: run.taskId,
          kind: "agent_run_started",
          label: `Run ${run.id} started (${run.model})`,
          actorId: run.agentId,
          payload: { runId: run.id },
        });
      }
      this.emit({ type: "run.started", run });
      return run;
    });
  }

  /**
   * A pod goes on with a run: `podId` took it over, or starts it again after a restart. The caller has claimed `epoch`.
   * The run is queued there and `run.started` says so on that pod; for everyone else it is the same run, updated.
   * `before` writes what the run did so far, in the same transaction: whoever sees the move sees that too.
   */
  moveRun(runId: string, to: { podId: PodId; epoch: number; stays?: boolean; progressed?: boolean; tried?: readonly string[] }, before?: () => void): AgentRun {
    return this.atomically(() => {
      before?.();
      const run = this.runs.move(runId, to);
      if (isTerminalRunStatus(run.status)) this.runEnded(run);
      else this.emit({ type: run.podId === this.podId ? "run.started" : "run.updated", run });
      return run;
    });
  }

  /** Which messages a run is to answer. */
  setRunWaiting(runId: string, messageIds: readonly string[]): AgentRun {
    const run = this.runs.setWaiting(runId, messageIds);
    this.emit({ type: "run.updated", run });
    return run;
  }

  updateRunTokens(runId: string, delta: TokenUsageDelta): AgentRun {
    const run = this.runs.updateTokens(runId, delta);
    this.emit({ type: "run.updated", run });
    return run;
  }

  /** Only the pod that has the run may say how it goes. `cancelRun` works from anywhere. */
  updateRunStatus(runId: string, status: AgentRunStatus, extra: RunStatusExtra = {}): AgentRun {
    return this.db.tx(() => {
      const run = this.runs.updateStatus(runId, status, extra);
      if (isTerminalRunStatus(run.status)) this.runEnded(run);
      else this.emit({ type: "run.updated", run });
      return run;
    });
  }

  cancelRun(runId: string): AgentRun {
    return this.db.tx(() => {
      const run = this.runs.cancel(runId);
      this.runEnded(run);
      return run;
    });
  }

  private runEnded(run: AgentRun): void {
    if (run.taskId) {
      this.addBreadcrumb({
        taskId: run.taskId,
        kind: "agent_run_finished",
        label: `Run ${run.id} ${run.status}${run.summary ? `: ${run.summary}` : ""}`,
        actorId: run.agentId,
        payload: { runId: run.id, status: run.status, costUsd: run.estimatedCostUsd },
      });
    }
    this.emit({ type: "run.finished", run });
  }

  listRuns(q: Parameters<RunRepository["list"]>[0] = {}) {
    return this.runs.list(q);
  }

  listActiveRuns(): AgentRun[] {
    return this.runs.listActive();
  }

  /* ======================================================================== */
  /* Triggers: times and events that start a turn                             */
  /* ======================================================================== */

  listTriggers(): Trigger[] {
    return this.triggers.list();
  }

  /** Deleted ones too: turns of it may still wait somewhere. */
  getTrigger(id: string): Trigger | undefined {
    return this.triggers.get(id);
  }

  /**
   * Writes the fields that are named and differ. An `id` that is not there yet makes a new one. When `when` changes or it
   * is switched off, the turns it started that no computer has yet are called off.
   */
  saveTrigger(input: Omit<TriggerInput, "runOn"> & { homePodId?: PodId; fromOutside?: boolean }): Trigger {
    return this.atomically(() => {
      const id = input.id ?? newId("trigger");
      const before = this.triggers.get(id);
      if (before?.deletedAt) throw notFound("trigger", id);
      const when = input.when ?? before?.when;
      if (!when) throw badRequest("A new trigger needs `when`.");
      const say = input.say ?? before?.say ?? "";
      if (!say.trim() && when.kind !== "event") throw badRequest("Say what Helm should do at that time.");
      const threadId = input.threadId ?? before?.threadId;
      if (!threadId) throw badRequest("A new trigger needs a chat.");
      this.threads.require(threadId);
      const enabled = input.enabled ?? before?.enabled ?? true;
      const otherwise = !before || canonicalJson(when) !== canonicalJson(before.when);
      const written = this.triggers.write(id, {
        name: input.name ?? before?.name ?? nameFor(say, when), enabled, when, say, threadId,
        homePodId: input.homePodId ?? this.podForThread(threadId, true),
        since: otherwise || (enabled && !before.enabled) ? this.clock().toISOString() : before.since,
        // What to do keeps its origin until somebody writes it anew: moving, renaming or switching it does not change that.
        fromOutside: input.fromOutside ?? (input.say === undefined && !!before?.fromOutside),
      });
      if (before && (otherwise || !enabled)) this.callOff(id);
      if (written) this.emit({ type: "trigger.updated", triggerId: id });
      return this.triggers.get(id) as Trigger;
    });
  }

  deleteTrigger(id: TriggerId): void {
    const trigger = this.triggers.get(id);
    if (!trigger || trigger.deletedAt) throw notFound("trigger", id);
    this.atomically(() => {
      this.triggers.delete(id);
      this.callOff(id);
      this.emit({ type: "trigger.updated", triggerId: id });
    });
  }

  /** End the turns that a trigger started and no computer has yet. */
  private callOff(id: TriggerId): void {
    for (const run of this.listActiveRuns()) {
      if (run.triggerId !== id || !startedByItself(run) || run.status !== "queued" || run.startedAt) continue;
      if (run.podId !== NOBODY && run.podId !== this.podId) continue;
      this.skipRun(run.id, { summary: "Called off" });
      for (const message of (run.waiting ?? []).flatMap((mid) => this.threads.getMessage(mid) ?? [])) {
        if (message.authorId !== run.triggerId) {
          this.startRun({ agentId: run.agentId, threadId: run.threadId, taskId: run.taskId, messageId: message.id });
        }
      }
    }
  }

  /** True when this pod has a connected, enabled Slack connector (not an empty disconnected placeholder). */
  hasSlackConfigured(): boolean {
    return this.events.listConnectors().connectors.some((c) => c.kind === "slack" && c.enabled && c.status === "connected");
  }

  /**
   * The trigger that hands Slack messages to Helm, in its main chat. Written as a seed, so every pod may do it and any
   * change of the owner wins. Routing rules of earlier versions are carried over, until somebody changes the trigger.
   * Only seeded when Slack is actually connected/configured (or old Slack routing rules exist), never on a fresh
   * install without Slack; existing triggers are never removed.
   */
  seedSlackTrigger(opts: { onlyIfConnected?: boolean } = {}): void {
    const helm = this.getDefaultRoleId();
    if (!helm || this.triggers.touched(SLACK_TRIGGER_ID)) return;
    const oldRules = this.triggers.oldSlackRules();
    if (opts.onlyIfConnected && !oldRules && !this.hasSlackConfigured()) return;
    const { wakes, ignored, mentions } = oldRules ?? { wakes: true, ignored: [], mentions: [] };
    const plain = wakes && !ignored.length;
    if (plain && this.triggers.get(SLACK_TRIGGER_ID)) return;
    this.atomically(() => {
      const main = this.threads.ensureRoleMainThreadWithResult(helm, { seed: true });
      if (main.created) this.emit({ type: "thread.created", thread: main.thread });
      const slack = {
        name: "Slack", enabled: wakes, say: "", threadId: main.thread.id, homePodId: this.podId,
        // Messages that wait at the Hub since before the update count too.
        since: new Date(0).toISOString(),
        when: { kind: "event", topic: "slack.*", about: ignored.map((channel) => `!${channel}`) } satisfies When,
      };
      if (plain) this.triggers.seed(SLACK_TRIGGER_ID, slack);
      else this.triggers.write(SLACK_TRIGGER_ID, slack);
      this.emit({ type: "trigger.updated", triggerId: SLACK_TRIGGER_ID });
      if (!mentions.length) return;
      this.triggers.write(SLACK_MENTIONS_TRIGGER_ID, { ...slack, enabled: true, name: "Slack, when @helm is named", when: { kind: "event", topic: "slack.mention", about: mentions } });
      this.emit({ type: "trigger.updated", triggerId: SLACK_MENTIONS_TRIGGER_ID });
    });
  }

  /**
   * A message and its turn, once, whoever writes it and how often: the ids of both are made from `key` alone (`dueKey`,
   * `eventKey`). So `key` holds nothing that two computers could see differently, like when they heard of an event.
   * Undefined when it is there already. An archived chat comes back.
   */
  startOnce({ key, message, podId, wake = true, threadId, ...of }: {
    threadId: ThreadId;
    key: string;
    message: { content: string; authorType: AuthorType; authorId: string; authorName: string };
    triggerId?: TriggerId;
    dueAt?: string;
    topic?: string;
    /** `NOBODY` with a Hub. Without it the chat's computer is chosen, as for a message that nobody wrote on this one. */
    podId?: PodId;
    /** False: only the message. */
    wake?: boolean;
  }): AgentRun | undefined {
    const messageId = sourceId("message", key);
    const id = sourceId("run", key);
    if (this.runs.get(id) || (!wake && this.threads.getMessage(messageId))) return undefined;
    return this.atomically(() => {
      if (this.threads.require(threadId).status === "archived") this.unarchiveThread(threadId);
      let said = this.threads.getMessage(messageId);
      if (!said) {
        // Message ids are hashes, not ordered by time: keep each new message strictly after the newest in this chat.
        const latest = this.threads.recentTranscript(threadId, 1)[0]?.createdAt;
        const now = this.clock().getTime();
        const createdAt = new Date(latest ? Math.max(now, Date.parse(latest) + 1) : now).toISOString();
        said = this.replyToThread(threadId, { id: messageId, createdAt, ...message });
      }
      if (!wake) return undefined;
      const thread = this.threads.require(said.threadId);
      return this.startRun({ id, agentId: this.resolveThreadWakeRole(thread), threadId: thread.id, taskId: thread.taskId, targetPodId: podId, messageId, ...of });
    });
  }

  /** One line for due times that nobody did, in place of the turn of `at`. Nothing when that turn is there. */
  missRun({ trigger, at, error }: { trigger: Trigger; at: Date; error: string }): void {
    const id = sourceId("run", dueKey(trigger.id, at));
    if (this.runs.get(id)) return;
    this.atomically(() => {
      const thread = this.threads.require(trigger.threadId);
      this.runEnded(this.runs.start({
        id, agentId: this.resolveThreadWakeRole(thread), threadId: thread.id, taskId: thread.taskId, podId: NOBODY,
        status: "skipped", error, triggerId: trigger.id, dueAt: at.toISOString(),
      }));
    });
  }

  /** End a queued run that never began and that `NOBODY` or this pod has. `error`: it was missed. `summary`: it was called off. */
  skipRun(runId: string, why: { error: string } | { summary: string }): void {
    this.db.tx(() => this.runEnded(this.runs.skip(runId, why)));
  }

  /**
   * Before a turn of a trigger begins: it takes up the messages of that trigger's other turns too which wait in the same
   * chat on this pod, the oldest first, and stands for the newest of their due times. Those turns are called off. A turn
   * that somebody asked for, or that has no trigger, neither takes up others nor is taken up.
   */
  joinQueued(run: AgentRun): AgentRun {
    if (!startedByItself(run) || !this.stillWanted(run)) return run;
    return this.atomically(() => {
      const messages = [...run.waiting ?? []];
      const joined: AgentRun[] = [];
      for (const other of this.listActiveRuns()) {
        if (other.id === run.id || other.triggerId !== run.triggerId || other.threadId !== run.threadId || !startedByItself(other)
          || other.podId !== this.podId || other.status !== "queued" || other.startedAt || !this.stillWanted(other)) continue;
        const more = (other.waiting ?? []).filter((id) => !messages.includes(id));
        if (messages.length + more.length > MAX_JOINED_MESSAGES) break;
        messages.push(...more);
        joined.push(other);
      }
      if (!joined.length) return run;
      const all = this.runs.join(run.id, messages, [run, ...joined].flatMap((r) => r.dueAt ?? []).sort().at(-1));
      for (const { id } of joined) this.updateRunStatus(id, "cancelled", { summary: RUN_TAKEN_UP_SUMMARY });
      this.emit({ type: "run.updated", run: all });
      return all;
    });
  }

  /**
   * False for a turn that its trigger started, when that is gone, is off, or counts only from a later time on. A turn
   * without a trigger, or that somebody asked for, is always wanted.
   */
  stillWanted(run: AgentRun): boolean {
    if (!startedByItself(run)) return true;
    const trigger = this.triggers.get(run.triggerId!);
    if (!trigger?.enabled || trigger.deletedAt) return false;
    if (run.dueAt && Date.parse(trigger.since) > Date.parse(run.dueAt)) return false;
    if (run.dueAt && !run.startedAt && trigger.when.kind !== "event") {
      const due = new Date(run.dueAt);
      for (const miss of this.runs.multiMissesAfter(run.triggerId!, run.dueAt)) {
        try {
          if (dueBetween(trigger.when, due, new Date(miss.dueAt), miss.count).length < miss.count) return false;
        } catch {
          // Unknown timezone: do not suppress the turn.
        }
      }
    }
    return true;
  }

  /**
   * Walks from `runId` back through the turns that led to it: the worker that reported back, the turn that handed work
   * over or wrote to this chat, or the turn in this chat that a system follow-up (such as a watcher) continues. A message
   * a person wrote begins something new. Stops as soon as `match` says yes.
   */
  private causedByRun(runId: string, match: (run: AgentRun) => boolean): boolean {
    const seen = new Set<string>();
    const look: (string | undefined)[] = [runId];
    while (look.length) {
      const run = this.runs.get(look.pop() ?? "");
      if (!run || seen.has(run.id)) continue;
      seen.add(run.id);
      const messages = (run.waiting ?? []).flatMap((id) => this.threads.getMessage(id) ?? []);
      // A message the owner wrote themselves begins something new, even through Slack. What somebody else wrote after
      // it and the same turn answers too is not covered by that.
      const byOwner = messages.findLastIndex((m) => !m.runId && !m.fromOutside && m.authorType === "owner");
      const later = messages.slice(byOwner + 1).some((m) => m.fromOutside || (!m.runId && m.authorType === "team_member"));
      if (byOwner >= 0 && !later) continue;
      if (match(run)) return true;
      // A person in this chat (not an automated event trigger) begins something new too.
      if (!run.triggerId && messages.some((m) => !m.runId && !m.fromOutside && m.authorType === "team_member")) continue;
      look.push(this.threads.get(run.threadId)?.handoff?.originRunId);
      // A trigger or inbound event starts on its own, not as a follow-up to an earlier turn in that chat.
      if (run.triggerId || run.topic) continue;
      for (const m of messages) look.push(m.runId ?? this.beforeSystemMessage(run.id, m));
    }
    return false;
  }

  /** The turn in this chat that a system follow-up without a `runId` (such as a watcher) continues. */
  private beforeSystemMessage(runId: RunId, { threadId, createdAt }: ThreadMessage): RunId | undefined {
    const { items } = this.runs.list({ threadId, limit: 200 });
    return items.find((r) => r.id !== runId && r.startedAt && r.startedAt <= createdAt)?.id;
  }

  /** The turn began because of an event of Helm itself, or works for one that did. What it causes starts no trigger. */
  startedByHelm(runId: string): boolean {
    return this.causedByRun(runId, (run) => !!run.topic?.startsWith("helm."));
  }

  /** A schedule, reminder or automated event is behind this turn (not a message the owner wrote). */
  startedByTrigger(runId: string): boolean {
    return this.causedByRun(runId, (run) => !!run.triggerId);
  }

  /**
   * Text from outside Helm can steer this turn: a trigger of kind `"event"` (Slack, GitHub,
   * webhook, mail, etc. — not `helm.*`), a trigger created by an outside turn (`fromOutside`),
   * a linked-chat inbound outside event (`run.topic`), a tainted message/task dispatch (`fromOutside`),
   * a `team_member` message, or a follow-up/handoff/watcher turn continuing one of those.
   * Time schedules (`once` / `repeat`) created by the owner and direct owner chats return `false`.
   */
  startedByOutsideEvent(runId: string): boolean {
    return this.causedByRun(runId, (run) => {
      if (run.topic && !run.topic.startsWith("helm.")) return true;
      if (run.triggerId) {
        const trigger = this.triggers.get(run.triggerId);
        if (trigger?.fromOutside) return true;
        if (trigger?.when.kind === "event" && !trigger.when.topic.startsWith("helm.")) return true;
      }
      const messages = (run.waiting ?? []).flatMap((id) => this.threads.getMessage(id) ?? []);
      if (messages.some((m) => m.fromOutside || (!m.runId && m.authorType === "team_member"))) return true;
      return false;
    });
  }

  /** The time zone the owner means: that of the app he wrote in last, else this computer's. */
  ownerTimezone(): string {
    return this.settings.get<string | null>(OWNER_TIMEZONE_SETTING, null) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  noteTimezone(timezone: string): void {
    if (isTimezone(timezone) && this.settings.get<string | null>(OWNER_TIMEZONE_SETTING, null) !== timezone) this.settings.set(OWNER_TIMEZONE_SETTING, timezone);
  }

  /* ======================================================================== */
  /* Quiet time                                                               */
  /* ======================================================================== */

  getQuietTime(): QuietTimeConfig {
    return QuietTimeConfig.parse(this.settings.get(QUIET_TIME_SETTING, {}));
  }

  setQuietTime(config: unknown): QuietTimeConfig {
    const c = QuietTimeConfig.parse(config);
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: c.timezone });
    } catch {
      throw badRequest("quiet time requires a valid timezone");
    }
    this.settings.set(QUIET_TIME_SETTING, c);
    this.emit({ type: "quiet_time.changed", config: c });
    return c;
  }

  /* ======================================================================== */
  /* Connectors                                                               */
  /* ======================================================================== */

  listConnectors() {
    return this.events.listConnectors();
  }

  upsertConnector(input: Parameters<EventRepository["upsertConnector"]>[0]) {
    const { connector } = this.events.upsertConnector(input);
    if (connector.kind === "slack" && connector.enabled && connector.status === "connected") this.seedSlackTrigger();
    this.emitConnectorChange();
    return { connector: this.events.getConnector(connector.id) ?? connector };
  }

  onConnectorChange(listener: () => void): () => void {
    this.connectorListeners.add(listener);
    return () => this.connectorListeners.delete(listener);
  }

  private emitConnectorChange(): void {
    for (const listener of this.connectorListeners) {
      try {
        listener();
      } catch {
        // Runtime listeners never affect writes.
      }
    }
  }

  setConnectorStatus(id: string, status: Parameters<EventRepository["setConnectorStatus"]>[1], message?: string) {
    const c = this.events.setConnectorStatus(id, status, message);
    if (c.kind === "slack" && c.enabled && status === "connected") this.seedSlackTrigger();
    this.emit({ type: "connector.status", connectorId: c.id, status: c.status });
    return c;
  }

  deleteConnector(id: string): void {
    this.events.deleteConnector(id);
    this.emitConnectorChange();
  }

  /* ======================================================================== */
  /* Pods & leases                                                            */
  /* ======================================================================== */

  /** Replicated setting prefix storing each pod's display name (`mesh.pod.<podId>`). */
  private static readonly POD_IDENTITY_PREFIX = "mesh.pod.";

  /** The status of each pod that clients know. */
  private readonly podStatuses = new Map<string, PodStatus>();

  /** Say which pods came or went. A pod that falls silent writes nothing, so somebody has to look now and then. */
  announcePods(): void {
    for (const { id, status } of this.mesh.listPods().pods) {
      if (this.podStatuses.get(id) === status) continue;
      this.podStatuses.set(id, status);
      this.emit({ type: "pod.status", podId: id, status });
    }
  }

  /** This pod is gone before its heartbeat went stale: it said so. */
  podGone(podId: string): void {
    if ((this.mesh.getPod(podId)?.status ?? "offline") === "offline") return;
    this.mesh.setOffline(podId);
    this.announcePods();
  }

  registerPod(input: RegisterPodInput): PodNode {
    // What a client may have read meanwhile: a pod whose heartbeat went stale already reads as `offline`.
    const before = this.mesh.getPod(input.id)?.status;
    if (before) this.podStatuses.set(input.id, before);
    const pod = this.mesh.registerPod(input);
    this.announcePods();
    // Replicate our own pod name through synced settings so peers syncing via Hub (not only direct
    // Tailscale mesh) and historical messages from offline pods still resolve to a readable name.
    if (pod.id === this.podId && pod.name.trim()) {
      const key = `${HelmCore.POD_IDENTITY_PREFIX}${pod.id}`;
      const existing = this.settings.get<{ name?: unknown } | null>(key, null);
      if (existing?.name !== pod.name.trim()) this.settings.set(key, { name: pod.name.trim() });
    }
    return pod;
  }

  heartbeat(podId: string, status?: PodStatus): PodNode {
    return this.mesh.heartbeat(podId, status);
  }

  /** Known pod display names across the live mesh registry and replicated `mesh.pod.*` / `mesh.tabs.*` settings (sanitized single-line, <= 60 chars). */
  podNames(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, raw] of Object.entries(this.settings.list(SHARED_TABS_PREFIX))) {
      const val = raw as { podId?: unknown; podName?: unknown } | null;
      const id = typeof val?.podId === "string" && val.podId.trim() ? val.podId.trim() : key.slice(SHARED_TABS_PREFIX.length);
      const name = typeof val?.podName === "string" ? sanitizeDisplayName(val.podName) : "";
      if (id && name) out[id] = name;
    }
    for (const [key, raw] of Object.entries(this.settings.list(HelmCore.POD_IDENTITY_PREFIX))) {
      const val = raw as { name?: unknown } | null;
      const id = key.slice(HelmCore.POD_IDENTITY_PREFIX.length);
      const name = typeof val?.name === "string" ? sanitizeDisplayName(val.name) : "";
      if (id && name) out[id] = name;
    }
    for (const pod of this.mesh.listPods().pods) {
      const name = sanitizeDisplayName(pod.name);
      if (name) out[pod.id] = name;
    }
    return out;
  }

  podName(podId: string): string | undefined {
    const direct = sanitizeDisplayName(this.mesh.getPod(podId)?.name);
    if (direct) return direct;
    const identity = this.settings.get<{ name?: unknown } | null>(`${HelmCore.POD_IDENTITY_PREFIX}${podId}`, null);
    if (typeof identity?.name === "string") {
      const clean = sanitizeDisplayName(identity.name);
      if (clean) return clean;
    }
    const tabs = this.settings.get<{ podName?: unknown } | null>(`${SHARED_TABS_PREFIX}${podId}`, null);
    if (typeof tabs?.podName === "string") {
      const clean = sanitizeDisplayName(tabs.podName);
      if (clean) return clean;
    }
    return undefined;
  }

  listPods(): { pods: PodNode[]; podNames: Record<string, string>; computers: RunComputer[] } {
    const { pods } = this.mesh.listPods();
    return { pods, podNames: this.podNames(), computers: this.runPlaces?.computers() ?? pods.map((pod) => ({ podId: pod.id, online: pod.status !== "offline" })) };
  }

  /** Forget a peer pod from this pod's local registry (never this pod itself). */
  unregisterPod(podId: string): boolean {
    if (podId === this.podId) return false;
    return this.mesh.unregisterPod(podId);
  }

  acquireLease(resourceKey: string, podId: string, ttlMs: number): LeaseResult {
    return this.mesh.acquireLease(resourceKey, podId, ttlMs);
  }

  renewLease(resourceKey: string, podId: string, fenceToken: number, ttlMs: number): LeaseResult {
    return this.mesh.renewLease(resourceKey, podId, fenceToken, ttlMs);
  }

  releaseLease(resourceKey: string, podId: string, fenceToken: number): LeaseResult {
    return this.mesh.releaseLease(resourceKey, podId, fenceToken);
  }

  getLease(resourceKey: string): Lease | undefined {
    return this.mesh.getLease(resourceKey);
  }

  checkFence(resourceKey: string, fenceToken: number): boolean {
    return this.mesh.checkFence(resourceKey, fenceToken);
  }

  /* ======================================================================== */
  /* Sync                                                                     */
  /* ======================================================================== */

  getSyncCursor(): SyncCursor {
    return this.oplog.getCursor();
  }

  /** `threads.changes`. */
  threadChanges(q: { cursor?: SyncCursor; limit: number }): ThreadChanges {
    return this.db.tx(() => threadChanges(this, q));
  }

  exportOpsSince(cursor: SyncCursor = {}, limit?: number): OpLogEntry[] {
    return this.oplog.exportOpsSince(cursor, limit);
  }

  /** Ops a peer at `cursor` is missing (see `OpLogEngine.countOpsSince`). */
  countOpsSince(cursor: SyncCursor = {}): number {
    return this.oplog.countOpsSince(cursor);
  }

  /** One page of a chunked op export with `totalAvailable` / `remaining` counts (see `OpLogEngine.exportPage`). */
  exportOpsPage(cursor: SyncCursor = {}, limit?: number, maxBytes?: number): ReturnType<OpLogEngine["exportPage"]> {
    return this.oplog.exportPage(cursor, limit, maxBytes);
  }

  applyRemoteOps(ops: readonly unknown[], opts: { reportBulkProgress?: boolean } = {}): RemoteApplyResult {
    const bulk = ops.length > REPLICATION_EVENT_LIMIT;
    let needsReload = bulk || !ops.every(isCoveredByEvents);
    const defaultBefore = this.getDefaultRoleId();
    const changes = new Map<string, { table: SyncedTable; before?: ProjectedRow }>();
    const read = (table: SyncedTable, id: string) =>
      this.db.get<ProjectedRow>(`SELECT * FROM ${table} WHERE ${SYNCED_TABLES[table]} = ?`, id);
    let memoryChanged = false;
    const touchedAppVersionIds = new Set<string>();
    const touchedAppIds = new Set<AppId>();
    const result = this.oplog.applyRemoteOps(ops, (table, id) => {
      if (!memoryChanged && (table.startsWith("matter") || table === "user_habits")) memoryChanged = true;
      if (table === "app_versions") touchedAppVersionIds.add(id);
      if (table === "apps") touchedAppIds.add(id as AppId);
      if (changes.has(id)) return;
      // Once a reload is due, only tables with events matter. Until then watch every table: an op that
      // waited for its dependencies can land with this batch.
      if (!needsReload || LIVE_REPLICATION_TABLES.has(table) || (!bulk && DETAIL_REPLICATION_TABLES.has(table))) {
        changes.set(id, { table, before: read(table, id) });
      }
    });

    if (touchedAppVersionIds.size > 0) {
      for (const vid of touchedAppVersionIds) {
        const row = this.db.get<{ app_id: string }>("SELECT app_id FROM app_versions WHERE id = ?", vid);
        if (row?.app_id) touchedAppIds.add(row.app_id as AppId);
      }
    }
    for (const appId of touchedAppIds) {
      this.apps.reconcileTips(appId, this.conflictAnswers);
    }

    if (memoryChanged) this.bumpMemoryRev();
    const events: HelmStreamEvent[] = [];
    let connectorChanged = false;
    let roleChanged = false;
    for (const [id, { table, before }] of changes) {
      const after = read(table, id);
      const changed = Object.keys(after ?? before ?? {}).filter((key) => before?.[key] !== after?.[key]);
      if (!changed.length) continue;
      const eventsBefore = events.length;
      switch (table) {
        case "agent_roles":
          roleChanged = true;
          if (isIdOf("agent", id) && ((after?.deleted_at && !before?.deleted_at) || (!after && before && !before.deleted_at))) {
            events.push({ type: "agent.deleted", agentId: id });
          }
          break;
        case "agent_runs": {
          const run = this.runs.get(id);
          if (!run) break;
          if (isTerminalRunStatus(run.status) && before?.status !== run.status) events.push({ type: "run.finished", run });
          // A run that moved starts on its new pod only.
          else if (!before || (run.status === "queued" && run.podId === this.podId && before.epoch !== run.epoch)) events.push({ type: "run.started", run });
          else events.push({ type: "run.updated", run });
          // Events about internal runs never reach clients, but `runs.list` returns them.
          if (this.threads.get(run.threadId)?.kind === "system_internal") needsReload = true;
          break;
        }
        case "triggers":
          if (isIdOf("trigger", id)) events.push({ type: "trigger.updated", triggerId: id });
          break;
        case "settings": {
          if (id.startsWith("trigger.handover.")) {
            const triggerId = id.slice("trigger.handover.".length);
            if (isIdOf("trigger", triggerId)) events.push({ type: "trigger.updated", triggerId });
          }
          break;
        }
        case "tasks": {
          const task = this.tasks.get(id);
          if (!task) break;
          if (!before) {
            events.push({ type: "task.created", task });
            // Clients recount finished tasks on a status change, not on arrival.
            if (task.status === "shipped" || task.status === "archived") needsReload = true;
          } else {
            const fields = changed.map((key) => key === "assigned_role_id"
              ? "ownerRoleId"
              : key.replace(/_json$/, "").replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()));
            events.push({ type: "task.updated", task, changed: fields });
          }
          break;
        }
        case "threads": {
          const thread = this.threads.get(id);
          if (thread) events.push({ type: before ? "thread.updated" : "thread.created", thread });
          break;
        }
        case "thread_messages":
        case "task_messages": {
          const message = this.threads.getMessage(id);
          if (message) {
            if (before) {
              events.push({ type: "message.updated", message });
            } else {
              events.push({ type: "message.created", message });
              if (message.authorType === "owner" && TITLED_BY_QUESTION.test(this.threads.get(message.threadId)?.title ?? "")) needsReload = true;
            }
          }
          break;
        }
        case "chat_uis": {
          const ui = !before && this.chatUis.get(id);
          if (ui) events.push({ type: "message.ui", ui });
          break;
        }
        case "thread_links": {
          const link = this.threadLinks.get(id, { includeRemoved: true });
          if (!link) break;
          if (link.removedAt && !before?.removed_at) {
            events.push({ type: "thread.link.removed", linkId: link.id, threadId: link.threadId });
          } else if (!link.removedAt) {
            events.push({ type: "thread.link.updated", link });
          }
          break;
        }
        case "matters": {
          const matter = this.matters.getMatter(id);
          if (matter) events.push({ type: "memory.matter.updated", matter });
          break;
        }
        case "connectors":
          if (changed.some((key) => ["kind", "name", "enabled", "config_json", "deleted_at"].includes(key))) connectorChanged = true;
          break;
        case "skills": {
          const skill = this.skills.get(id);
          if (skill) {
            this.bumpMemoryRev();
            events.push({ type: "skill.updated", skill });
          }
          break;
        }
        case "user_habits": {
          const habit = this.habits.get(id);
          if (habit) events.push({ type: "habit.updated", habit });
          else if (before && isIdOf("habit", id)) events.push({ type: "habit.deleted", habitId: id });
          break;
        }
        case "projects": {
          const project = this.projects.get(id);
          if (!project) break;
          if (!before || before.name !== project.name || before.description !== project.description) {
            this.bumpMemoryRev();
          }
          events.push({
            type: !before ? "project.created" : project.archivedAt && !before.archived_at ? "project.archived" : "project.updated",
            project,
          });
          break;
        }
      }
      if (events.length === eventsBefore || SYNCED_TABLE_REFRESH[table] !== "events") needsReload = true;
    }
    for (const event of events) this.emit(event, true);
    if (result.applied > 0) this.emitDefaultChange(defaultBefore);
    if (connectorChanged) this.emitConnectorChange();
    if (roleChanged) this.emitRoleChange();
    if (bulk && result.applied > 0 && opts.reportBulkProgress !== false) {
      for (const progress of receivedSyncProgress(ops.length, result.applied, this.clock().toISOString())) {
        this.emit({ type: "mesh.sync.progress", progress });
      }
    }
    return needsReload && result.applied > 0 ? { ...result, needsReload } : result;
  }

  /** One round of pull-based sync from `peer` (in-process helper; daemons do the same over HTTP). */
  pullFrom(peer: Pick<HelmCore, "exportOpsSince">): ApplyResult {
    return this.applyRemoteOps(peer.exportOpsSince(this.getSyncCursor()));
  }
}

/** Clients refresh when a sync goes from applying to idle. Publish incoming
 * batches under a separate key to preserve progress for active peer pulls. */
export function receivedSyncProgress(received: number, applied: number, at: string): [PeerSyncProgress, PeerSyncProgress] {
  const progress = { peerUrl: "mesh:incoming", pulledOps: received, appliedOps: applied, pushedOps: 0, updatedAt: at };
  return [
    { ...progress, phase: "applying" },
    { ...progress, phase: "idle", lastSyncedAt: at, percent: 100 },
  ];
}
