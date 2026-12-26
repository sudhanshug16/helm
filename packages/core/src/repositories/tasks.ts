import {
  canTransitionTask,
  TASK_STATUS_TRANSITIONS,
  formatTaskKey,
  newId,
  parseTaskKey,
  TASK_KEY_REGEX,
  TaskCreateInput,
  TaskPRInfo,
  TaskStatus as TaskStatusSchema,
  TaskUpdateInput,
  type AgentId,
  type Breadcrumb,
  type ProjectId,
  type BreadcrumbId,
  type BreadcrumbKind,
  type TaskDomain,
  type Task,
  type TaskId,
  type TaskOrigin,
  type TaskPriority,
  type TaskStatus,
  type TaskThreadMessage,
  type ThreadId,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import { badRequest, conflict, notFound } from "../util/errors";
import { compact, decodeCursor, opt, pageResult, parseJson, placeholders, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";
import { getLocalMeta, setLocalMeta } from "./settings";
import { taskMessageFromRow, type PostTaskMessageInput, type TaskMessageRow, type ThreadRepository } from "./threads";

export interface TaskRow {
  id: string;
  key_num: number;
  title: string;
  description: string;
  status: string;
  domain: string;
  priority: string;
  project_id: string | null;
  source: string;
  source_ref: string | null;
  origin_json: string | null;
  reporter: string;
  created_by: string;
  assigned_role_id: string | null;
  assignee_role_ids_json: string;
  thread_id: string | null;
  parent_task_id: string | null;
  labels_json: string;
  pr_json: string | null;
  due_at: string | null;
  unread_count: number;
  needs_attention: number;
  created_at: string;
  updated_at: string;
  shipped_at: string | null;
  archived_at: string | null;
}

interface BreadcrumbRow {
  id: string;
  task_id: string;
  kind: string;
  label: string;
  actor_id: string;
  payload_json: string;
  source_ref: string | null;
  created_at: string;
}

export const ALL_TASK_STATUSES: readonly TaskStatus[] = TaskStatusSchema.options;
/** What the board loads by default; `shipped` / `archived` are fetched lazily on demand. */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ["backlog", "working", "needs_decision", "parked", "ready", "blocked", "in_review"];

export const taskFromRow = (r: TaskRow): Task =>
  compact({
    id: r.id as TaskId,
    key: formatTaskKey(r.key_num),
    title: r.title,
    description: r.description,
    status: r.status as TaskStatus,
    domain: r.domain as TaskDomain,
    priority: r.priority as TaskPriority,
    origin: r.origin_json ? parseJson<TaskOrigin | undefined>(r.origin_json, undefined) : undefined,
    projectId: opt(r.project_id) as ProjectId | undefined,
    ownerRoleId: opt(r.assigned_role_id) as AgentId | undefined,
    assigneeRoleIds: parseJson<AgentId[]>(r.assignee_role_ids_json, []),
    threadId: opt(r.thread_id) as ThreadId | undefined,
    parentTaskId: opt(r.parent_task_id) as TaskId | undefined,
    labels: parseJson<string[]>(r.labels_json, []),
    pr: r.pr_json ? parseJson<TaskPRInfo | undefined>(r.pr_json, undefined) : undefined,
    dueAt: opt(r.due_at),
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    shippedAt: opt(r.shipped_at),
    archivedAt: opt(r.archived_at),
  });

const breadcrumbFromRow = (r: BreadcrumbRow): Breadcrumb => ({
  id: r.id as BreadcrumbId,
  taskId: r.task_id as TaskId,
  kind: r.kind as BreadcrumbKind,
  label: r.label,
  actorId: r.actor_id,
  payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
  createdAt: r.created_at,
});

/** Inbox-style metadata kept alongside a task (not part of the protocol `Task`). */
export interface TaskMeta {
  source: string;
  sourceRef?: string;
  reporter: string;
  unreadCount: number;
  needsAttention: boolean;
}

export interface TaskListQuery {
  /** Defaults to the active statuses (everything except shipped / archived). */
  status?: TaskStatus[];
  domain?: TaskDomain;
  /** A project id; `null` = only Global tasks; omit for every task. */
  projectId?: string | null;
  roleId?: string;
  query?: string;
  limit?: number;
  cursor?: string;
}

export interface TaskListResult {
  items: Task[];
  nextCursor?: string;
  /** Count per status across all 7 statuses (zero-filled), independent of filters. */
  counts: Record<TaskStatus, number>;
}

export interface CreateTaskOptions {
  /** A new task's id, when the caller chose it. */
  id?: TaskId;
  actor?: string;
  source?: string;
  sourceRef?: string;
  reporter?: string;
}

/** Low-level insert used by importers: preserves keys, statuses and timestamps. */
export interface InsertTaskRaw {
  id?: TaskId;
  keyNum?: number;
  title: string;
  description?: string;
  status: TaskStatus;
  domain: TaskDomain;
  priority: TaskPriority;
  projectId?: string;
  origin?: TaskOrigin;
  ownerRoleId?: string;
  labels?: string[];
  pr?: TaskPRInfo;
  createdBy: string;
  source?: string;
  sourceRef?: string;
  reporter?: string;
  unreadCount?: number;
  needsAttention?: boolean;
  createdAt: string;
  updatedAt: string;
  shippedAt?: string;
  archivedAt?: string;
}

export interface AddBreadcrumbInput {
  taskId: string;
  kind: BreadcrumbKind;
  label: string;
  actorId?: string;
  payload?: Record<string, unknown>;
  createdAt?: string;
  sourceRef?: string;
}

export interface MoveStatusResult {
  task: Task;
  breadcrumb?: Breadcrumb;
  /** Side chats auto-archived because the task landed (shipped / archived). */
  archivedThreadIds: ThreadId[];
}

const TASK_KEY_SEQ = "task_key_seq";

export class TaskRepository {
  constructor(
    private readonly ctx: CoreContext,
    private readonly threads: ThreadRepository,
  ) {}

  /* -------------------------------- reads -------------------------------- */

  get(id: string): Task | undefined {
    const r = this.ctx.db.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
    return r ? taskFromRow(r) : undefined;
  }

  getByKey(key: string): Task | undefined {
    if (!TASK_KEY_REGEX.test(key)) return undefined;
    const r = this.ctx.db.get<TaskRow>(
      "SELECT * FROM tasks WHERE key_num = ? ORDER BY created_at, id LIMIT 1",
      parseTaskKey(key),
    );
    return r ? taskFromRow(r) : undefined;
  }

  /** Resolve a task id or human key (`T-12`). */
  resolve(idOrKey: string): Task | undefined {
    return TASK_KEY_REGEX.test(idOrKey) ? this.getByKey(idOrKey) : this.get(idOrKey);
  }

  require(idOrKey: string): Task {
    const t = this.resolve(idOrKey);
    if (!t) throw notFound("task", idOrKey);
    return t;
  }

  /** `tasks.get`: task plus its breadcrumb timeline (oldest first). */
  getWithTimeline(ref: { id: string } | { key: string }): { task: Task; breadcrumbs: Breadcrumb[] } {
    const task = "id" in ref ? this.get(ref.id) : this.getByKey(ref.key);
    if (!task) throw notFound("task", "id" in ref ? ref.id : ref.key);
    return { task, breadcrumbs: this.breadcrumbs(task.id) };
  }

  breadcrumbs(taskId: string): Breadcrumb[] {
    return this.ctx.db
      .all<BreadcrumbRow>("SELECT * FROM task_breadcrumbs WHERE task_id = ? ORDER BY created_at, id", taskId)
      .map(breadcrumbFromRow);
  }

  meta(idOrKey: string): TaskMeta {
    const t = this.require(idOrKey);
    const r = this.ctx.db.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", t.id) as TaskRow;
    return compact({
      source: r.source,
      sourceRef: opt(r.source_ref),
      reporter: r.reporter,
      unreadCount: r.unread_count,
      needsAttention: r.needs_attention === 1,
    });
  }

  counts(): Record<TaskStatus, number> {
    const counts = Object.fromEntries(ALL_TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
    for (const r of this.ctx.db.all<{ status: TaskStatus; n: number }>(
      "SELECT status, COUNT(*) AS n FROM tasks GROUP BY status",
    )) {
      if (r.status in counts) counts[r.status] = r.n;
    }
    return counts;
  }

  /** `tasks.list`: active statuses by default, newest-updated first, plus per-status counts. */
  list(q: TaskListQuery = {}): TaskListResult {
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const statuses = q.status?.length ? q.status : ACTIVE_TASK_STATUSES;
    const where = [`status IN (${placeholders(statuses.length)})`];
    const params: SqlParam[] = [...statuses];
    if (q.domain) (where.push("domain = ?"), params.push(q.domain));
    if (q.projectId === null) where.push("project_id IS NULL");
    else if (q.projectId) (where.push("project_id = ?"), params.push(q.projectId));
    if (q.roleId) {
      where.push("(assigned_role_id = ? OR EXISTS (SELECT 1 FROM json_each(assignee_role_ids_json) WHERE value = ?))");
      params.push(q.roleId, q.roleId);
    }
    if (q.query?.trim()) {
      const like = `%${q.query.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        "(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR labels_json LIKE ? ESCAPE '\\' OR pr_json LIKE ? ESCAPE '\\' OR ('T-' || key_num) = ?)",
      );
      params.push(like, like, like, like, q.query.trim().toUpperCase());
    }
    const rows = this.ctx.db.all<TaskRow>(
      `SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, key_num DESC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    );
    return { ...pageResult(rows.map(taskFromRow), limit, offset), counts: this.counts() };
  }

  listOverdue(now: string): Task[] {
    return this.ctx.db.all<TaskRow>(
      `SELECT * FROM tasks
       WHERE status IN ('backlog', 'working', 'blocked', 'needs_decision', 'in_review')
         AND julianday(due_at) < julianday(?)
       ORDER BY id`,
      now,
    ).map(taskFromRow);
  }

  /**
   * Search every status (including shipped / archived) by key, title,
   * description, and task-thread message content. Exact key matches first.
   */
  search(query: string, limit = 20): Task[] {
    const q = query.trim();
    if (!q) return [];
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.ctx.db.all<TaskRow>(
      `SELECT * FROM tasks t WHERE ('T-' || t.key_num) = ?
         OR t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\'
         OR t.labels_json LIKE ? ESCAPE '\\' OR t.pr_json LIKE ? ESCAPE '\\'
         OR EXISTS (SELECT 1 FROM task_messages m WHERE m.task_id = t.id AND m.content LIKE ? ESCAPE '\\')
       ORDER BY (('T-' || t.key_num) = ?) DESC, (t.title LIKE ? ESCAPE '\\') DESC, t.updated_at DESC
       LIMIT ?`,
      q.toUpperCase(),
      like,
      like,
      like,
      like,
      like,
      q.toUpperCase(),
      like,
      limit,
    );
    return rows.map(taskFromRow);
  }

  findBySourceRef(sourceRef: string): Task | undefined {
    const r = this.ctx.db.get<TaskRow>("SELECT * FROM tasks WHERE source_ref = ? LIMIT 1", sourceRef);
    return r ? taskFromRow(r) : undefined;
  }

  listMessages(idOrKey: string): TaskThreadMessage[] {
    const t = this.require(idOrKey);
    return this.ctx.db
      .all<TaskMessageRow>("SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at, id", t.id)
      .map(taskMessageFromRow);
  }

  /* ------------------------------- writes -------------------------------- */

  /** Next `T-N`: monotonic over both the local counter and every key ever seen (including synced ones). */
  allocateKeyNum(): number {
    return this.ctx.db.tx(() => {
      const seq = Number(getLocalMeta(this.ctx, TASK_KEY_SEQ) ?? 0);
      const max = this.ctx.db.get<{ m: number | null }>("SELECT MAX(key_num) AS m FROM tasks")?.m ?? 0;
      const next = Math.max(seq, max) + 1;
      setLocalMeta(this.ctx, TASK_KEY_SEQ, String(next));
      return next;
    });
  }

  /** Ensure future allocations never reuse `keyNum` (used when preserving imported keys). */
  private reserveKeyNum(keyNum: number): void {
    const seq = Number(getLocalMeta(this.ctx, TASK_KEY_SEQ) ?? 0);
    if (keyNum > seq) setLocalMeta(this.ctx, TASK_KEY_SEQ, String(keyNum));
  }

  /** `tasks.create`. */
  create(input: TaskCreateInput, opts: CreateTaskOptions = {}): Task {
    const p = TaskCreateInput.parse(input);
    const actor = opts.actor ?? "owner";
    return this.ctx.db.tx(() => {
      if (p.projectId) this.requireProject(p.projectId);
      const now = nowOf(this.ctx);
      const task = this.insertRaw({
        id: opts.id,
        title: p.title,
        description: p.description,
        status: p.status,
        domain: p.domain,
        priority: p.priority,
        projectId: p.projectId,
        origin: p.origin,
        ownerRoleId: p.ownerRoleId,
        labels: p.labels,
        createdBy: actor,
        source: opts.source,
        sourceRef: opts.sourceRef,
        reporter: opts.reporter,
        createdAt: now,
        updatedAt: now,
      });
      const extra = compact({
        assignee_role_ids_json: p.assigneeRoleIds ? toJson(p.assigneeRoleIds) : undefined,
        parent_task_id: p.parentTaskId,
        due_at: p.dueAt,
      });
      if (Object.keys(extra).length) this.ctx.oplog.commit("tasks", task.id, "patch", extra);
      this.addBreadcrumb({ taskId: task.id, kind: "task_created", label: `Created ${task.key}: ${task.title}`, actorId: actor });
      return this.get(task.id) as Task;
    });
  }

  /** Insert a task row verbatim (keys, status and timestamps preserved). No breadcrumbs. */
  insertRaw(raw: InsertTaskRaw): Task {
    return this.ctx.db.tx(() => {
      let keyNum = raw.keyNum;
      if (keyNum !== undefined) {
        if (this.ctx.db.get("SELECT 1 FROM tasks WHERE key_num = ?", keyNum)) throw conflict(`task key T-${keyNum} is taken`);
        this.reserveKeyNum(keyNum);
      } else {
        keyNum = this.allocateKeyNum();
      }
      const id = raw.id ?? newId("task");
      this.ctx.oplog.commit("tasks", id, "upsert", {
        id,
        key_num: keyNum,
        title: raw.title,
        description: raw.description ?? "",
        status: raw.status,
        domain: raw.domain,
        priority: raw.priority,
        project_id: raw.projectId ?? null,
        source: raw.source ?? "helm",
        source_ref: raw.sourceRef ?? null,
        origin_json: raw.origin ? toJson(raw.origin) : null,
        reporter: raw.reporter ?? "",
        created_by: raw.createdBy,
        assigned_role_id: raw.ownerRoleId ?? null,
        assignee_role_ids_json: "[]",
        thread_id: null,
        parent_task_id: null,
        labels_json: toJson(raw.labels ?? []),
        pr_json: raw.pr ? toJson(TaskPRInfo.parse(raw.pr)) : null,
        due_at: null,
        unread_count: raw.unreadCount ?? 0,
        needs_attention: raw.needsAttention ? 1 : 0,
        created_at: raw.createdAt,
        updated_at: raw.updatedAt,
        shipped_at: raw.shippedAt ?? null,
        archived_at: raw.archivedAt ?? null,
      });
      return this.get(id) as Task;
    });
  }

  /** `tasks.update`. Status changes go through `moveStatus` (validated transitions + breadcrumbs). */
  update(id: string, patch: TaskUpdateInput, actor = "owner", routing = false): Task {
    const p = TaskUpdateInput.parse(patch);
    return this.ctx.db.tx(() => {
      const before = this.require(id);
      if (p.projectId) this.requireProject(p.projectId);
      if (p.status && p.status !== before.status) this.moveStatus(before.id, p.status, actor, undefined, routing);
      const now = nowOf(this.ctx);
      const fields = compact({
        origin_json: p.origin ? toJson(p.origin) : undefined,
        title: p.title,
        description: p.description,
        domain: p.domain,
        priority: p.priority,
        project_id: p.projectId,
        assigned_role_id: p.ownerRoleId,
        assignee_role_ids_json: p.assigneeRoleIds ? toJson(p.assigneeRoleIds) : undefined,
        labels_json: p.labels ? toJson(p.labels) : undefined,
        pr_json: p.pr === undefined ? undefined : p.pr === null ? null : toJson(p.pr),
        due_at: p.dueAt,
      });
      if (Object.keys(fields).length) {
        this.ctx.oplog.commit("tasks", before.id, "patch", { ...fields, updated_at: now });
      }
      if (p.priority && p.priority !== before.priority) {
        this.addBreadcrumb({
          taskId: before.id,
          kind: "priority_changed",
          label: `Priority ${before.priority} → ${p.priority}`,
          actorId: actor,
          payload: { from: before.priority, to: p.priority },
        });
      }
      if (p.projectId !== undefined && p.projectId !== (before.projectId ?? null)) {
        const name = (id: string | null | undefined) =>
          id ? (this.ctx.db.get<{ name: string }>("SELECT name FROM projects WHERE id = ?", id)?.name ?? id) : "Global";
        this.addBreadcrumb({
          taskId: before.id,
          kind: "note",
          label: `Project ${name(before.projectId)} → ${name(p.projectId)}`,
          actorId: actor,
          payload: { from: before.projectId ?? null, to: p.projectId },
        });
      }
      if (p.ownerRoleId !== undefined && p.ownerRoleId !== (before.ownerRoleId ?? null)) {
        this.addBreadcrumb({
          taskId: before.id,
          kind: "assigned",
          label: p.ownerRoleId ? `Assigned to ${p.ownerRoleId}` : "Unassigned",
          actorId: actor,
          payload: { from: before.ownerRoleId ?? null, to: p.ownerRoleId },
        });
      }
      if (p.pr) this.prBreadcrumbs(before, p.pr, actor);
      return this.get(before.id) as Task;
    });
  }

  private requireProject(id: string): void {
    if (!this.ctx.db.get("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL", id)) throw notFound("project", id);
  }

  private prBreadcrumbs(before: Task, pr: TaskPRInfo, actor: string): void {
    const prev = before.pr;
    if (!prev || prev.number !== pr.number || prev.repo !== pr.repo) {
      this.addBreadcrumb({
        taskId: before.id,
        kind: "pr_opened",
        label: `PR ${pr.repo}#${pr.number}`,
        actorId: actor,
        payload: { url: pr.url, headSha: pr.headSha },
      });
      return;
    }
    if (prev.ciStatus !== pr.ciStatus) {
      this.addBreadcrumb({
        taskId: before.id,
        kind: "ci_status_changed",
        label: `CI ${prev.ciStatus} → ${pr.ciStatus}`,
        actorId: actor,
        payload: { from: prev.ciStatus, to: pr.ciStatus, headSha: pr.headSha },
      });
    }
    if (prev.codexReviewSha !== pr.codexReviewSha || prev.codexClean !== pr.codexClean) {
      this.addBreadcrumb({
        taskId: before.id,
        kind: "review_completed",
        label: `Review on ${pr.codexReviewSha?.slice(0, 7) ?? "?"}: ${pr.codexClean ? "clean" : "findings"}`,
        actorId: actor,
        payload: { sha: pr.codexReviewSha ?? null, clean: pr.codexClean },
      });
    }
    if (prev.deployStatus !== pr.deployStatus) {
      this.addBreadcrumb({
        taskId: before.id,
        kind: "deploy_status_changed",
        label: `Deploy ${prev.deployStatus} → ${pr.deployStatus}`,
        actorId: actor,
        payload: { from: prev.deployStatus, to: pr.deployStatus },
      });
    }
    if (pr.headSha && prev.headSha !== pr.headSha) {
      this.addBreadcrumb({
        taskId: before.id,
        kind: "pr_updated",
        label: `PR head → ${pr.headSha.slice(0, 7)}`,
        actorId: actor,
        payload: { from: prev.headSha ?? null, to: pr.headSha },
      });
    }
  }

  /**
   * Validated status transition. Records a `status_changed` breadcrumb, stamps
   * `shippedAt` / `archivedAt`, and when the task lands (shipped or archived)
   * auto-archives its linked side chats.
   */
  moveStatus(id: string, to: TaskStatus, actor = "owner", note?: string, routing = false): MoveStatusResult {
    TaskStatusSchema.parse(to);
    return this.ctx.db.tx(() => {
      const before = this.require(id);
      if (before.status === to) return { task: before, archivedThreadIds: [] };
      if (!canTransitionTask(before.status, to) && !(routing && (to === "backlog" || to === "working"))) {
        throw badRequest(`invalid status transition ${before.status} → ${to}. From ${before.status} a task can move to: ${TASK_STATUS_TRANSITIONS[before.status].join(", ")}`, { from: before.status, to });
      }
      const now = nowOf(this.ctx);
      this.ctx.oplog.commit("tasks", before.id, "patch", {
        status: to,
        updated_at: now,
        ...(to === "shipped" ? { shipped_at: now } : {}),
        ...(to === "archived" ? { archived_at: now } : {}),
        ...(before.status === "archived" && (to === "backlog" || to === "working") ? { archived_at: null } : {}),
        ...(to === "needs_decision" ? { needs_attention: 1 } : {}),
      });
      const breadcrumb = this.addBreadcrumb({
        taskId: before.id,
        kind: "status_changed",
        label: `${before.status} → ${to}${note ? `: ${note}` : ""}`,
        actorId: actor,
        payload: compact({ from: before.status, to, note }),
      });
      const archivedThreadIds = to === "shipped" || to === "archived" ? this.threads.autoArchiveForTask(before.id) : [];
      return { task: this.get(before.id) as Task, breadcrumb, archivedThreadIds };
    });
  }

  addBreadcrumb(input: AddBreadcrumbInput): Breadcrumb {
    if (!input.label.trim()) throw badRequest("breadcrumb label is required");
    const id = newId("breadcrumb");
    this.ctx.oplog.commit("task_breadcrumbs", id, "append", {
      id,
      task_id: input.taskId,
      kind: input.kind,
      label: input.label,
      actor_id: input.actorId ?? "system",
      payload_json: toJson(input.payload ?? {}),
      source_ref: input.sourceRef ?? null,
      created_at: input.createdAt ?? nowOf(this.ctx),
    });
    return breadcrumbFromRow(this.ctx.db.get<BreadcrumbRow>("SELECT * FROM task_breadcrumbs WHERE id = ?", id) as BreadcrumbRow);
  }

  /** `tasks.comment`. */
  comment(id: string, text: string, actor = "owner"): { breadcrumb: Breadcrumb } {
    const t = this.require(id);
    return { breadcrumb: this.addBreadcrumb({ taskId: t.id, kind: "comment", label: text, actorId: actor }) };
  }

  /** Post to the task's thread (created lazily). Non-owner messages bump unread. */
  postMessage(id: string, input: PostTaskMessageInput): TaskThreadMessage {
    const t = this.require(id);
    return this.ctx.db.tx(() => {
      const m = this.threads.postToTaskThread(t.id, input);
      this.ctx.oplog.commit("tasks", t.id, "patch", { updated_at: m.createdAt > t.updatedAt ? m.createdAt : t.updatedAt });
      return m;
    });
  }

  /** Post an agent result: a `result` message that flags the task for the owner's attention. */
  postResult(id: string, input: Omit<PostTaskMessageInput, "kind">): TaskThreadMessage {
    return this.ctx.db.tx(() => {
      const m = this.postMessage(id, { ...input, kind: "result" });
      this.addBreadcrumb({
        taskId: m.taskId,
        kind: "note",
        label: `Result posted by ${input.authorName || input.authorId}`,
        actorId: input.authorId,
        payload: { messageId: m.id },
      });
      return m;
    });
  }

  /** Clear unread / attention flags (and the task thread's unread count). */
  markRead(id: string): Task {
    const t = this.require(id);
    return this.ctx.db.tx(() => {
      this.ctx.oplog.commit("tasks", t.id, "patch", { unread_count: 0, needs_attention: 0 });
      if (t.threadId && this.threads.get(t.threadId)) this.threads.markRead(t.threadId);
      return this.get(t.id) as Task;
    });
  }
}
