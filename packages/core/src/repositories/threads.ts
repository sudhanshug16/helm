import {
  Attachment,
  DEFAULT_MAIN_AGENT_ID,
  isCanonicalProjectThread,
  newId,
  projectThreadId,
  Thread as ThreadSchema,
  ThreadId as ThreadIdSchema,
  type AgentId,
  type AuthorType,
  MessageId,
  type PodId,
  type ProjectId,
  type RunId,
  type TaskId,
  type TaskThreadMessage,
  type Thread,
  type ThreadBulkAction,
  type ThreadId,
  type ThreadKind,
  type ThreadMessage,
  type ThreadSearchHit,
  type ThreadStatus,
  type ToolCall,
  redactChatDebugText,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import { badRequest, conflict, notFound } from "../util/errors";
import { compact, decodeCursor, likeEscape, opt, pageResult, parseJson, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";
import type { RoleRepository } from "./roles";

interface ThreadRow {
  id: string;
  role_id: string;
  task_id: string | null;
  project_id: string | null;
  title: string;
  kind: string;
  parent_thread_id: string | null;
  handoff_json: string | null;
  branch_from_message_id: string | null;
  pinned_pod_id: string | null;
  first_pod_id: string | null;
  status: string;
  auto_archive_on_task_land: number;
  unread_count: number;
  last_read_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ThreadMessageRow {
  id: string;
  thread_id: string;
  author_type: string;
  author_id: string;
  author_name: string;
  content: string;
  attachments_json: string;
  tool_calls_json: string;
  run_id: string | null;
  pod_id?: string | null;
  copied_from_message_id: string | null;
  created_at: string;
}

export interface TaskMessageRow {
  id: string;
  task_id: string;
  thread_id: string;
  kind: string;
  author_type: string;
  author_id: string;
  author_name: string;
  content: string;
  attachments_json: string;
  tool_calls_json: string;
  run_id: string | null;
  pod_id?: string | null;
  source_ref: string | null;
  created_at: string;
}

const threadFromRow = (r: ThreadRow): Thread =>
  compact({
    id: r.id as ThreadId,
    roleId: r.role_id as AgentId,
    taskId: opt(r.task_id) as TaskId | undefined,
    projectId: opt(r.project_id) as ProjectId | undefined,
    title: r.title,
    kind: r.kind as ThreadKind,
    handoff: r.handoff_json ? JSON.parse(r.handoff_json) : undefined,
    parentThreadId: opt(r.parent_thread_id) as ThreadId | undefined,
    branchFromMessageId: opt(r.branch_from_message_id) as MessageId | undefined,
    pinnedPodId: opt(r.pinned_pod_id) as PodId | undefined,
    firstPodId: r.pinned_pod_id ? undefined : opt(r.first_pod_id) as PodId | undefined,
    status: r.status as ThreadStatus,
    autoArchiveOnTaskLand: r.auto_archive_on_task_land === 1,
    unreadCount: r.unread_count,
    lastReadAt: opt(r.last_read_at),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

const messageFromRow = (r: Omit<ThreadMessageRow, "copied_from_message_id">): ThreadMessage =>
  compact({
    id: r.id as MessageId,
    threadId: r.thread_id as ThreadId,
    authorType: r.author_type as AuthorType,
    authorId: r.author_id,
    authorName: r.author_name,
    content: r.content,
    attachments: parseJson<Attachment[]>(r.attachments_json, []),
    toolCalls: parseJson<ToolCall[]>(r.tool_calls_json, []),
    runId: opt(r.run_id) as RunId | undefined,
    podId: opt(r.pod_id ?? null) as PodId | undefined,
    createdAt: r.created_at,
  });

export const taskMessageFromRow = (r: TaskMessageRow): TaskThreadMessage =>
  compact({
    id: r.id as MessageId,
    taskId: r.task_id as TaskId,
    threadId: r.thread_id as ThreadId,
    authorType: r.author_type as AuthorType,
    authorId: r.author_id,
    authorName: r.author_name,
    content: r.content,
    attachments: parseJson<Attachment[]>(r.attachments_json, []),
    toolCalls: parseJson<ToolCall[]>(r.tool_calls_json, []),
    podId: opt(r.pod_id ?? null) as PodId | undefined,
    createdAt: r.created_at,
  });

/** The text of a message: what `transcriptAfter` returns. */
export type TranscriptText = Pick<ThreadMessage, "id" | "authorType" | "authorId" | "authorName" | "content" | "createdAt">;

/** A message as the agent prompt reads it. Tool calls are not loaded: read `transcript()` or `listMessages()` for those. */
export type PromptMessage = Omit<ThreadMessage, "toolCalls">;

const PROMPT_COLUMNS = "id, thread_id, author_type, author_id, author_name, content, attachments_json, run_id, pod_id, created_at";

const promptMessageFromRow = (r: Omit<ThreadMessageRow, "tool_calls_json" | "copied_from_message_id">): PromptMessage =>
  compact({
    id: r.id as MessageId,
    threadId: r.thread_id as ThreadId,
    authorType: r.author_type as AuthorType,
    authorId: r.author_id,
    authorName: r.author_name,
    content: r.content,
    attachments: parseJson<Attachment[]>(r.attachments_json, []),
    runId: opt(r.run_id) as RunId | undefined,
    podId: opt(r.pod_id ?? null) as PodId | undefined,
    createdAt: r.created_at,
  });

export interface CreateThreadInput {
  /** A new thread's id, when the caller chose it (not for a `task_thread`). */
  id?: ThreadId;
  /** Legacy: every thread belongs to Helm (`DEFAULT_MAIN_AGENT_ID`) whatever is passed. */
  roleId?: string;
  title?: string;
  kind?: ThreadKind;
  taskId?: string;
  projectId?: ProjectId;
  parentThreadId?: string;
  handoff?: Thread["handoff"];
  branchFromMessageId?: string;
  /** The only pod that may run it, or the one that runs it while it is there; default the parent thread's. */
  pinnedPodId?: PodId;
  firstPodId?: PodId;
  /** Defaults to the role's `autoArchiveSideChats` for side chats linked to a task. */
  autoArchiveOnTaskLand?: boolean;
}

export interface PostMessageInput {
  id?: MessageId;
  content: string;
  authorType: AuthorType;
  authorId: string;
  authorName?: string;
  attachments?: Attachment[];
  toolCalls?: ToolCall[];
  runId?: string;
  createdAt?: string;
  /** The pod whose work this is, when another one writes it down: the pod that went on with a run stores what the first one did. */
  podId?: PodId;
  /** The message it takes its place right before, in the same thread. For a reply to what came before that one. */
  before?: MessageId;
}

export interface PostTaskMessageInput extends PostMessageInput {
  kind?: "message" | "result";
}

/** Lower-cased, de-duplicated query words for `threads.search` (bounded so a pasted paragraph stays cheap). */
export function threadSearchTokens(query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).map((word) => word.slice(0, 64)).filter(Boolean);
  return [...new Set(words)].slice(0, 8);
}

/** Excerpt length for `threads.search` snippets. */
export const THREAD_SNIPPET_CHARS = 120;

/**
 * A ~120-char excerpt of `content` centred on the first matching token (whitespace collapsed,
 * secrets redacted before slicing so a cut never exposes half a credential).
 */
export function threadSearchSnippet(content: string, tokens: readonly string[], width = THREAD_SNIPPET_CHARS): string {
  const text = redactChatDebugText(content).replace(/\s+/g, " ").trim();
  if (text.length <= width) return text;
  const lower = text.toLowerCase();
  const hits = tokens.map((token) => ({ at: lower.indexOf(token), len: token.length })).filter((hit) => hit.at >= 0);
  const first = hits.sort((a, b) => a.at - b.at)[0];
  if (!first) return `${text.slice(0, width - 1).trimEnd()}…`;
  const center = first.at + Math.floor(first.len / 2);
  const start = Math.max(0, Math.min(text.length - width, center - Math.floor(width / 2)));
  const end = Math.min(text.length, start + width);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

/**
 * Authors whose messages count as unread for the owner. Internal `system`
 * notes (e.g. T3 Code watcher wake-ups) are not: the agent's reply to them is.
 */
const countsAsUnread = (t: AuthorType): boolean => t !== "owner" && t !== "system";

/**
 * Threads. Role-main chats and side chats keep messages in `thread_messages`;
 * a task's dedicated `task_thread` keeps them in `task_messages` (the task's
 * conversation), so each thread has exactly one message store.
 */
export class ThreadRepository {
  constructor(
    private readonly ctx: CoreContext,
    private readonly roles: RoleRepository,
  ) {}

  /* -------------------------------- reads -------------------------------- */

  get(id: string): Thread | undefined {
    const r = this.ctx.db.get<ThreadRow>("SELECT * FROM threads WHERE id = ?", id);
    return r ? threadFromRow(r) : undefined;
  }

  require(id: string): Thread {
    const t = this.get(id);
    if (!t) throw notFound("thread", id);
    return t;
  }

  list(
    q: { taskId?: string; projectId?: string; status?: ThreadStatus; kind?: ThreadKind; includeQuestions?: boolean; limit?: number; cursor?: string } = {},
  ): { items: Thread[]; nextCursor?: string } {
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.taskId) (where.push("task_id = ?"), params.push(q.taskId));
    if (q.projectId) (where.push("project_id = ?"), params.push(q.projectId));
    if (q.status) (where.push("status = ?"), params.push(q.status));
    if (q.kind) (where.push("kind = ?"), params.push(q.kind));
    // Hidden `system_internal` threads (AgentRuntime.complete) are listed only when asked for by kind.
    else where.push("kind <> 'system_internal'");
    // One indexed lookup per auto-titled chat, with no transcript or screen context in the response.
    const question = q.includeQuestions ? `, CASE WHEN handoff_json IS NULL AND kind != 'task_thread'
      AND (title LIKE 'Point & Ask · %' OR title LIKE 'Ask · %' OR title IN ('Main', ''))
      THEN (SELECT content FROM thread_messages WHERE thread_id = threads.id AND author_type = 'owner'
        ORDER BY created_at, id LIMIT 1) END AS question` : "";
    const rows = this.ctx.db.all<ThreadRow & { question?: string }>(
      `SELECT *${question} FROM threads ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    );
    return pageResult(rows.map(row => {
      const thread = threadFromRow(row);
      const text = row.question?.split(/<helm_(?:point_context|view_context|citations)>/, 1)[0]?.trim();
      if (text) thread.firstQuestion = threadSearchSnippet(text, []);
      return thread;
    }), limit, offset);
  }

  /** `threads.messages`: newest first by default (protocol contract); `order: "asc"` for transcripts. */
  listMessages(
    threadId: string,
    q: { limit?: number; cursor?: string; order?: "asc" | "desc" } = {},
  ): { items: ThreadMessage[]; nextCursor?: string } {
    const thread = this.require(threadId);
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const dir = q.order === "asc" ? "ASC" : "DESC";
    const table = thread.kind === "task_thread" ? "task_messages" : "thread_messages";
    const rows = this.ctx.db.all<ThreadMessageRow>(
      `SELECT * FROM ${table} WHERE thread_id = ? ORDER BY created_at ${dir}, id ${dir} LIMIT ? OFFSET ?`,
      threadId,
      limit + 1,
      offset,
    );
    return pageResult(rows.map(messageFromRow), limit, offset);
  }

  /** Number of messages in a thread (task threads count their task messages). */
  messageCount(threadId: string): number {
    const thread = this.require(threadId);
    const table = thread.kind === "task_thread" ? "task_messages" : "thread_messages";
    return this.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE thread_id = ?`, threadId)?.n ?? 0;
  }

  /** The thread's newest message, optionally only by one author type (non-empty content preferred). */
  latestMessage(threadId: string, authorType?: ThreadMessage["authorType"]): ThreadMessage | undefined {
    const thread = this.require(threadId);
    const filter = `thread_id = ?${authorType ? " AND author_type = ?" : ""} AND TRIM(content) != ''`;
    const args = authorType ? [threadId, authorType] : [threadId];
    const table = thread.kind === "task_thread" ? "task_messages" : "thread_messages";
    const r = this.ctx.db.get<ThreadMessageRow>(`SELECT * FROM ${table} WHERE ${filter} ORDER BY created_at DESC, id DESC LIMIT 1`, ...args);
    return r ? messageFromRow(r) : undefined;
  }

  /** Full transcript, oldest first. */
  transcript(threadId: string): ThreadMessage[] {
    return this.listMessages(threadId, { limit: 100_000, order: "asc" }).items;
  }

  /** The newest `limit` messages for a prompt, oldest first: `transcript().slice(-limit)` without the tool calls (often most of a chat's bytes). */
  recentTranscript(threadId: string, limit: number): PromptMessage[] {
    const table = this.require(threadId).kind === "task_thread" ? "task_messages" : "thread_messages";
    return this.ctx.db
      .all<ThreadMessageRow>(`SELECT ${PROMPT_COLUMNS} FROM ${table} WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`, threadId, limit)
      .map(promptMessageFromRow)
      .reverse();
  }

  /**
   * Up to `limit` messages this pod got after `afterId`, in that order, without attachments or tool calls. Not in
   * `transcript()` order: a late reply, or a message from another pod, can take its place before ones already read.
   * No `afterId` starts at the beginning; one that is not in this thread falls back to every message with a greater id.
   */
  transcriptAfter(threadId: string, afterId: string | undefined, limit: number): TranscriptText[] {
    const table = this.require(threadId).kind === "task_thread" ? "task_messages" : "thread_messages";
    const at = afterId === undefined
      ? undefined
      : this.ctx.db.get<{ seq: number }>(
          `SELECT o.seq FROM ${table} m JOIN op_log o ON o.entity_id = m.id WHERE m.id = ? AND m.thread_id = ? ORDER BY o.seq LIMIT 1`, afterId, threadId)?.seq;
    const after = afterId === undefined ? "" : at === undefined ? "AND m.id > ?" : "AND o.seq > ?";
    const params = afterId === undefined ? [] : [at ?? afterId];
    return this.ctx.db.all<TranscriptText>(
      `SELECT m.id, m.author_type AS authorType, m.author_id AS authorId, m.author_name AS authorName, m.content, m.created_at AS createdAt
       FROM ${table} m JOIN op_log o ON o.entity_id = m.id AND o.kind = 'append'
       WHERE m.thread_id = ? ${after} ORDER BY o.seq LIMIT ?`,
      threadId,
      ...params,
      limit,
    );
  }

  getMessage(id: string, scope: { threadId?: string; taskId?: string } = {}): ThreadMessage | undefined {
    const r = this.ctx.db.get<ThreadMessageRow>("SELECT * FROM thread_messages WHERE id = ?", id);
    if (r) {
      if (scope.threadId && r.thread_id !== scope.threadId) return undefined;
      if (scope.taskId && this.get(r.thread_id)?.taskId !== scope.taskId) return undefined;
      return messageFromRow(r);
    }
    const t = this.ctx.db.get<TaskMessageRow>("SELECT * FROM task_messages WHERE id = ?", id);
    if (!t || (scope.threadId && t.thread_id !== scope.threadId) || (scope.taskId && t.task_id !== scope.taskId)) return undefined;
    return messageFromRow(t);
  }

  /**
   * `threads.search`: threads whose title, or one of whose messages, contains every query word
   * (case-insensitive substring, parameterized). One hit per thread with its newest matching message
   * and a redacted excerpt; title matches rank first, then the most recent match.
   */
  search(q: { query: string; limit?: number }): ThreadSearchHit[] {
    const tokens = threadSearchTokens(q.query);
    if (!tokens.length) return [];
    const limit = Math.max(1, Math.min(30, q.limit ?? 12));
    // LIKE ignores ASCII case by itself; `lower(column)` would copy every message on each search.
    const all = (column: string) => tokens.map(() => `${column} LIKE ? ESCAPE '\\'`).join(" AND ");
    const patterns = tokens.map((token) => `%${likeEscape(token)}%`);
    const titled = this.ctx.db.all<ThreadRow>(
      `SELECT * FROM threads WHERE kind <> 'system_internal' AND ${all("title")} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      ...patterns,
      limit,
    );
    // Newest matching messages across both stores; scan a bounded window, then keep the best one per thread.
    const matches = this.ctx.db.all<{ id: string; thread_id: string; content: string; created_at: string }>(
      `SELECT id, thread_id, content, created_at FROM (
         SELECT id, thread_id, content, created_at FROM thread_messages WHERE ${all("content")}
         UNION ALL
         SELECT id, thread_id, content, created_at FROM task_messages WHERE ${all("content")}
       ) ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...patterns,
      ...patterns,
      Math.min(600, limit * 20),
    );
    const best = new Map<string, (typeof matches)[number]>();
    for (const row of matches) if (!best.has(row.thread_id)) best.set(row.thread_id, row);
    const threads = new Map(titled.map((row) => [row.id, row]));
    const missing = [...best.keys()].filter((id) => !threads.has(id));
    const rows = this.ctx.db.all<ThreadRow>(`SELECT * FROM threads WHERE kind <> 'system_internal' AND id IN (${missing.map(() => "?").join(", ")})`, ...missing);
    for (const row of rows) threads.set(row.id, row);
    const titleIds = new Set(titled.map((row) => row.id));
    const ranked = [...threads.values()].map((row) => {
      const message = best.get(row.id);
      const matchedAt = message?.created_at ?? row.updated_at;
      return { row, message, title: titleIds.has(row.id), matchedAt };
    }).sort((a, b) => Number(b.title) - Number(a.title) || b.matchedAt.localeCompare(a.matchedAt) || b.row.id.localeCompare(a.row.id));
    return ranked.slice(0, limit).map(({ row, message }) => compact({
      threadId: row.id as ThreadId,
      title: row.title,
      kind: row.kind as ThreadKind,
      roleId: row.role_id as AgentId,
      taskId: opt(row.task_id) as TaskId | undefined,
      projectId: opt(row.project_id) as ProjectId | undefined,
      messageId: message?.id as MessageId | undefined,
      snippet: message ? threadSearchSnippet(message.content, tokens) : undefined,
      updatedAt: row.updated_at,
    }) as ThreadSearchHit);
  }

  /* ------------------------------- writes -------------------------------- */

  /**
   * `threads.create`. With `branchFromMessageId` this is a fork: the new child
   * thread starts with copies of the parent's history up to and including
   * that message.
   */
  create(input: CreateThreadInput): Thread {
    const kind = input.kind ?? "side_chat";
    if (kind === "task_thread") {
      // A task has exactly one task thread: return (or lazily create) it.
      if (!input.taskId) throw badRequest("task_thread requires taskId");
      return this.ensureTaskThread(input.taskId);
    }
    return this.insertThread(input, input.id);
  }

  /** Valid AgentId sentinel for task threads created on a pod that has no agents yet. */
  private static readonly UNASSIGNED_TASK_ROLE_ID = "agt_00000000000000000000000000" as AgentId;

  private insertThread(input: CreateThreadInput, id = newId("thread"), opts: { seed?: boolean } = {}): Thread {
    const kind = input.kind ?? "side_chat";
    const allowUnassigned =
      (kind === "task_thread" || isCanonicalProjectThread({ id, projectId: input.projectId })) &&
      input.roleId === ThreadRepository.UNASSIGNED_TASK_ROLE_ID;
    const role = allowUnassigned ? undefined : this.roles.require(DEFAULT_MAIN_AGENT_ID);
    if (input.branchFromMessageId && !input.parentThreadId) throw badRequest("branchFromMessageId requires parentThreadId");
    if (input.taskId && !this.ctx.db.get("SELECT 1 FROM tasks WHERE id = ?", input.taskId)) {
      throw notFound("task", input.taskId);
    }
    if (input.projectId && !this.ctx.db.get("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL", input.projectId)) {
      throw notFound("project", input.projectId);
    }
    return this.ctx.db.tx(() => {
      const parent = input.parentThreadId ? this.require(input.parentThreadId) : undefined;
      const place = input.pinnedPodId || input.firstPodId ? input : parent;
      const now = nowOf(this.ctx);
      const autoArchive =
        input.autoArchiveOnTaskLand ?? (kind === "side_chat" && !!input.taskId && Boolean(role?.autoArchiveSideChats));
      const targetTask = kind === "side_chat" && input.taskId && !input.branchFromMessageId
        ? this.ctx.db.get<{ key_num: number; title: string; thread_id: string | null }>(
          "SELECT key_num, title, thread_id FROM tasks WHERE id = ?",
          input.taskId,
        )
        : undefined;
      const becomesPrimary = Boolean(targetTask && !targetTask.thread_id);
      const initialTitle = becomesPrimary && targetTask && !input.title?.trim()
        ? `T-${targetTask.key_num}: ${targetTask.title}`
        : (input.title ?? "");
      this.ctx.oplog.commit("threads", id, "upsert", {
        id,
        role_id: role?.id ?? ThreadRepository.UNASSIGNED_TASK_ROLE_ID,
        task_id: input.taskId ?? null,
        project_id: input.projectId ?? null,
        title: initialTitle,
        kind,
        ...(input.handoff && { handoff_json: JSON.stringify(input.handoff) }),
        parent_thread_id: input.parentThreadId ?? null,
        branch_from_message_id: input.branchFromMessageId ?? null,
        pinned_pod_id: place?.pinnedPodId ?? null,
        first_pod_id: place?.pinnedPodId ? null : place?.firstPodId ?? null,
        status: "active",
        auto_archive_on_task_land: autoArchive ? 1 : 0,
        unread_count: 0,
        last_read_at: null,
        archived_at: null,
        created_at: now,
        updated_at: now,
      }, opts);
      if (input.parentThreadId && input.branchFromMessageId) {
        this.copyHistory(input.parentThreadId, input.branchFromMessageId, id);
      } else if (becomesPrimary && input.taskId) {
        // Same rule as `linkTask`: a task without a chat opens the one started for it. A fork never takes over.
        this.ctx.oplog.commit("tasks", input.taskId, "patch", { thread_id: id });
      }
      return ThreadSchema.parse(this.get(id));
    });
  }

  /** Fork `threadId` at `branchFromMessageId` into a new side chat (inherits role, task, and project). */
  branch(threadId: string, branchFromMessageId: string, opts: { title?: string } = {}): Thread {
    const parent = this.require(threadId);
    return this.create({
      roleId: this.roles.get(DEFAULT_MAIN_AGENT_ID)?.id ?? parent.roleId,
      title: opts.title ?? (parent.title ? `${parent.title} (branch)` : "Branch"),
      kind: "side_chat",
      taskId: parent.taskId,
      projectId: parent.projectId,
      parentThreadId: parent.id,
      branchFromMessageId,
    });
  }

  private copyHistory(parentId: string, upToMessageId: string, childId: string): void {
    const history = this.transcript(parentId);
    const idx = history.findIndex((m) => m.id === upToMessageId);
    if (idx < 0) throw badRequest(`message ${upToMessageId} is not in thread ${parentId}`);
    for (const m of history.slice(0, idx + 1)) {
      const id = newId("message");
      this.ctx.oplog.commit("thread_messages", id, "append", {
        id,
        thread_id: childId,
        author_type: m.authorType,
        author_id: m.authorId,
        author_name: m.authorName,
        content: m.content,
        attachments_json: toJson(m.attachments),
        tool_calls_json: toJson(m.toolCalls),
        run_id: m.runId ?? null,
        copied_from_message_id: m.id,
        created_at: m.createdAt,
      });
    }
  }

  /** The role's primary conversation, created on first use. */
  ensureRoleMainThreadWithResult(roleId: string, opts: { seed?: boolean } = {}): { thread: Thread; created: boolean } {
    return this.ctx.db.tx(() => {
      const existing = this.ctx.db.get<ThreadRow>(
        "SELECT * FROM threads WHERE role_id = ? AND kind = 'role_main' ORDER BY created_at, id LIMIT 1",
        roleId,
      );
      if (existing) return { thread: threadFromRow(existing), created: false };
      const role = this.roles.require(roleId);
      // Two pods repairing the same legacy role converge on one main thread.
      const id = ThreadIdSchema.parse(`thr_${role.id.slice("agt_".length)}`);
      const thread = this.insertThread({ roleId, kind: "role_main", title: role.name }, id, opts);
      return { thread, created: true };
    });
  }

  /**
   * Ensure and return a project's canonical context chat (deterministic `thr_<project-ulid>`,
   * `kind: "side_chat"`, `projectId`), unarchiving it if it was previously archived.
   */
  ensureProjectThreadWithResult(projectId: string): { thread: Thread; created: boolean; restored: boolean } {
    return this.ctx.db.tx(() => {
      const project = this.ctx.db.get<{ id: string; name: string }>(
        "SELECT id, name FROM projects WHERE id = ? AND deleted_at IS NULL",
        projectId,
      );
      if (!project) throw notFound("project", projectId);
      const id = projectThreadId(project.id as ProjectId);
      const existing = this.get(id);
      if (existing) {
        let thread = existing;
        let restored = false;
        if (thread.status === "archived") {
          thread = this.unarchive(id);
          restored = true;
        }
        if (thread.projectId !== project.id) {
          this.ctx.oplog.commit("threads", id, "patch", { project_id: project.id });
          thread = this.require(id);
        }
        return { thread, created: false, restored };
      }
      const helm = this.roles.get(DEFAULT_MAIN_AGENT_ID);
      const thread = this.insertThread(
        {
          roleId: helm?.id ?? ThreadRepository.UNASSIGNED_TASK_ROLE_ID,
          kind: "side_chat",
          projectId: project.id as ProjectId,
          title: project.name,
        },
        id,
      );
      return { thread, created: true, restored: false };
    });
  }

  /** Ensure and return a project's canonical context chat. */
  ensureProjectThread(projectId: string): Thread {
    return this.ensureProjectThreadWithResult(projectId).thread;
  }

  /** `threads.send` (without the run): append a message; side effects on unread counts. */
  reply(threadId: string, input: PostMessageInput): ThreadMessage {
    const thread = this.require(threadId);
    if (thread.status === "archived") throw conflict(`thread ${threadId} is archived`);
    if (thread.kind === "task_thread") {
      const m = this.postToTaskThread(thread.taskId as string, input);
      return this.getMessage(m.id) as ThreadMessage;
    }
    const parsedAttachments = (input.attachments ?? []).map((a) => Attachment.parse(a));
    return this.ctx.db.tx(() => {
      const id = this.nextMessageId(input.id);
      const now = input.createdAt ?? nowOf(this.ctx);
      const createdAt = this.placeBefore("thread_messages", id, input.before)
        ?? (input.createdAt ?? this.afterLatest("thread_messages", threadId, now));
      this.ctx.oplog.commit("thread_messages", id, "append", {
        id,
        thread_id: threadId,
        author_type: input.authorType,
        author_id: input.authorId,
        author_name: input.authorName ?? "",
        content: input.content,
        attachments_json: toJson(parsedAttachments),
        tool_calls_json: toJson(input.toolCalls ?? []),
        run_id: input.runId ?? null,
        pod_id: input.podId,
        copied_from_message_id: null,
        created_at: createdAt,
      });
      this.touch(thread, input.authorType, input.before ? now : createdAt);
      return this.getMessage(id) as ThreadMessage;
    });
  }

  /**
   * Append to a task's dedicated thread (creating it lazily). Owner is the
   * task's owner role, falling back to the orchestrator.
   */
  postToTaskThread(taskId: string, input: PostTaskMessageInput): TaskThreadMessage {
    return this.ctx.db.tx(() => {
      const thread = this.ensureTaskThread(taskId);
      const id = this.nextMessageId(input.id);
      const now = input.createdAt ?? nowOf(this.ctx);
      const createdAt = this.placeBefore("task_messages", id, input.before)
        ?? (input.createdAt ?? this.afterLatest("task_messages", thread.id, now));
      this.ctx.oplog.commit("task_messages", id, "append", {
        id,
        task_id: taskId,
        thread_id: thread.id,
        kind: input.kind ?? "message",
        author_type: input.authorType,
        author_id: input.authorId,
        author_name: input.authorName ?? "",
        content: input.content,
        attachments_json: toJson((input.attachments ?? []).map((a) => Attachment.parse(a))),
        tool_calls_json: input.toolCalls?.length ? toJson(input.toolCalls) : undefined,
        run_id: input.runId ?? null,
        pod_id: input.podId,
        created_at: createdAt,
      });
      this.touch(thread, input.authorType, input.before ? now : createdAt);
      if (countsAsUnread(input.authorType)) {
        const t = this.ctx.db.get<{ unread_count: number }>("SELECT unread_count FROM tasks WHERE id = ?", taskId);
        this.ctx.oplog.commit("tasks", taskId, "patch", {
          unread_count: (t?.unread_count ?? 0) + 1,
          ...(input.kind === "result" ? { needs_attention: 1 } : {}),
        });
      }
      return taskMessageFromRow(this.ctx.db.get<TaskMessageRow>("SELECT * FROM task_messages WHERE id = ?", id) as TaskMessageRow);
    });
  }

  /**
   * Keep messages written to the same thread strictly ordered in milliseconds even when two arrive
   * within one clock tick, so `placeBefore` always has room to place an answer before a waiting message.
   */
  private afterLatest(table: "thread_messages" | "task_messages", threadId: string, now: string): string {
    const latest = this.ctx.db.get<{ created_at: string }>(
      `SELECT created_at FROM ${table} WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`,
      threadId,
    )?.created_at;
    return latest && latest >= now ? new Date(Date.parse(latest) + 1).toISOString() : now;
  }

  /**
   * The time that puts message `id` right before message `next`: messages stand in the order of their times, then ids.
   * None when another message came in the same millisecond as `next`, or there is no such message.
   */
  private placeBefore(table: "thread_messages" | "task_messages", id: MessageId, next: MessageId | undefined): string | undefined {
    const after = next && this.getMessage(next);
    if (!after) return undefined;
    const at = new Date(Date.parse(after.createdAt) - 1).toISOString();
    const between = this.ctx.db.get(`SELECT 1 FROM ${table} WHERE thread_id = ? AND (created_at, id) > (?, ?) AND (created_at, id) < (?, ?) LIMIT 1`,
      after.threadId, at, id, after.createdAt, after.id);
    return between ? undefined : at;
  }

  private nextMessageId(assigned?: MessageId): MessageId {
    if (assigned === undefined) return newId("message");
    const id = MessageId.parse(assigned);
    if (this.getMessage(id)) throw conflict(`message ${id} already exists`);
    return id;
  }

  /** The task's thread, created lazily and owned by Helm. `dispatch` replaces an archived one. */
  ensureTaskThread(taskId: string, opts: { dispatch?: boolean } = {}): Thread {
    const task = this.ctx.db.get<{ id: string; title: string; thread_id: string | null; key_num: number }>(
      "SELECT id, title, thread_id, key_num FROM tasks WHERE id = ?",
      taskId,
    );
    if (!task) throw notFound("task", taskId);
    const usable = (t: Thread | undefined) => t && t.kind === "task_thread" && (!opts.dispatch || t.status === "active");
    const primary = task.thread_id ? this.get(task.thread_id) : undefined;
    if (usable(primary)) return primary as Thread;
    // The task's primary thread may be a linked side chat (whose history lives in `thread_messages`):
    // task messages still need a dedicated task thread, which then must not steal the primary link.
    const keepPrimary = primary?.kind === "side_chat" && primary.taskId === taskId;
    if (keepPrimary) {
      const existing = this.ctx.db.get<ThreadRow>(
        "SELECT * FROM threads WHERE task_id = ? AND kind = 'task_thread' ORDER BY (status = 'active') DESC, created_at DESC, id DESC LIMIT 1",
        taskId,
      );
      const found = existing ? threadFromRow(existing) : undefined;
      if (usable(found)) return found as Thread;
    }
    const helm = this.roles.get(DEFAULT_MAIN_AGENT_ID);
    return this.ctx.db.tx(() => {
      const thread = this.insertThread({
        roleId: helm?.id ?? ThreadRepository.UNASSIGNED_TASK_ROLE_ID,
        kind: "task_thread",
        taskId,
        title: `T-${task.key_num}: ${task.title}`,
      });
      if (!keepPrimary) this.ctx.oplog.commit("tasks", taskId, "patch", { thread_id: thread.id });
      return thread;
    });
  }

  /**
   * Link, relink (`taskId` = another task) or unlink (`taskId: null`) a side chat and a task.
   * The thread keeps `kind: "side_chat"`, so its history stays in `thread_messages`. The role's
   * main chat is never bound to one task, and a dedicated `task_thread` stays bound to its task.
   * The task's primary `thread_id` points at the chat when it had none, and is cleared on the
   * previous task when it pointed at this chat.
   */
  linkTask(threadId: string, taskId: string | null): { thread: Thread; taskId: TaskId | null; previousTaskId?: TaskId } {
    const thread = this.require(threadId);
    if (thread.kind === "role_main") throw badRequest("the main chat cannot be linked to a task");
    if (thread.kind === "task_thread") throw badRequest("a task's dedicated thread stays linked to its task");
    if (isCanonicalProjectThread(thread)) throw badRequest("a project's canonical chat cannot be linked to a task");
    if (thread.kind !== "side_chat") throw badRequest(`a ${thread.kind} thread cannot be linked to a task`);
    const taskRow = (id: string) => this.ctx.db.get<{ id: string; key_num: number; title: string; thread_id: string | null }>(
      "SELECT id, key_num, title, thread_id FROM tasks WHERE id = ?",
      id,
    );
    const targetTask = taskId !== null ? taskRow(taskId) : undefined;
    if (taskId !== null && !targetTask) throw notFound("task", taskId);
    return this.ctx.db.tx(() => {
      const prevTaskId = thread.taskId;
      const becomesPrimary = Boolean(targetTask && (!targetTask.thread_id || targetTask.thread_id === threadId));
      const canonicalTitle = targetTask ? `T-${targetTask.key_num}: ${targetTask.title}` : undefined;
      if (prevTaskId === (taskId ?? undefined)) {
        if (taskId !== null && targetTask && !targetTask.thread_id) {
          this.ctx.oplog.commit("tasks", taskId, "patch", { thread_id: thread.id });
        }
        if (becomesPrimary && canonicalTitle && thread.title !== canonicalTitle) {
          this.ctx.oplog.commit("threads", threadId, "patch", { title: canonicalTitle });
        }
        return { thread: this.require(threadId), taskId: (taskId ?? null) as TaskId | null };
      }
      this.ctx.oplog.commit("threads", threadId, "patch", {
        task_id: taskId,
        updated_at: nowOf(this.ctx),
        ...(becomesPrimary && canonicalTitle && thread.title !== canonicalTitle ? { title: canonicalTitle } : {}),
      });
      if (prevTaskId && taskRow(prevTaskId)?.thread_id === threadId) {
        this.ctx.oplog.commit("tasks", prevTaskId, "patch", { thread_id: null });
      }
      if (taskId !== null && targetTask && !targetTask.thread_id) {
        this.ctx.oplog.commit("tasks", taskId, "patch", { thread_id: threadId });
      }
      return compact({ thread: this.require(threadId), taskId: taskId as TaskId | null, previousTaskId: prevTaskId });
    });
  }

  reassignThread(threadId: string, roleId: AgentId): Thread {
    this.require(threadId);
    this.roles.require(roleId);
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("threads", threadId, "patch", { role_id: roleId, updated_at: now });
    return this.require(threadId);
  }

  /** Let only `podId` run the chat (`only`), or first, or any pod (`null`). `updated_at` is kept, as in `setTitle`. */
  setPod(threadId: string, podId: PodId | null, only: boolean): Thread {
    this.require(threadId);
    // Both, so that of two changes on two computers one counts as a whole.
    this.ctx.oplog.commit("threads", threadId, "patch", { pinned_pod_id: only ? podId : null, first_pod_id: only ? null : podId });
    return this.require(threadId);
  }

  /**
   * Rename a thread (replicated `threads` patch, so the title syncs to paired pods). With `ifTitle`,
   * a compare-and-set: returns `undefined` without writing when the current title differs.
   * `updated_at` is kept so a rename doesn't pose as new activity.
   */
  setTitle(threadId: string, title: string, opts: { ifTitle?: string } = {}): Thread | undefined {
    return this.ctx.db.tx(() => {
      const t = this.require(threadId);
      if (opts.ifTitle !== undefined && t.title !== opts.ifTitle) return undefined;
      if (t.title === title) return t;
      this.ctx.oplog.commit("threads", threadId, "patch", { title });
      return this.require(threadId);
    });
  }

  /**
   * Reconcile any stale primary task chat titles in SQLite with their live `T-<n>: <task.title>`
   * (covers both dedicated `task_thread`s and `side_chat`s promoted to `tasks.thread_id`, including
   * shipped/archived tasks). No-op with zero oplog writes when everything already matches.
   */
  syncTaskThreadTitles(): number {
    const stale = this.ctx.db.all<{ id: string; expected: string }>(
      `SELECT t.id, ('T-' || k.key_num || ': ' || k.title) AS expected
       FROM threads t
       JOIN tasks k ON k.id = t.task_id
       WHERE (t.kind = 'task_thread' OR k.thread_id = t.id)
         AND t.title != ('T-' || k.key_num || ': ' || k.title)`,
    );
    if (stale.length === 0) return 0;
    this.ctx.db.tx(() => {
      for (const row of stale) {
        this.ctx.oplog.commit("threads", row.id, "patch", { title: row.expected });
      }
    });
    return stale.length;
  }

  /**
   * Point tasks that have no chat at the oldest active side chat started for them (chats created before
   * `create` did this). Workers link themselves when they want to. No oplog writes once repaired.
   */
  linkOrphanTaskChats(): number {
    const orphans = this.ctx.db.all<{ task_id: string; thread_id: string }>(
      `SELECT k.id AS task_id, (
         SELECT t.id FROM threads t WHERE t.task_id = k.id AND t.kind = 'side_chat' AND t.status = 'active'
           AND t.handoff_json IS NULL AND t.branch_from_message_id IS NULL ORDER BY t.created_at, t.id LIMIT 1
       ) AS thread_id FROM tasks k WHERE k.thread_id IS NULL`,
    ).filter((row) => row.thread_id);
    if (!orphans.length) return 0;
    this.ctx.db.tx(() => {
      for (const row of orphans) this.ctx.oplog.commit("tasks", row.task_id, "patch", { thread_id: row.thread_id });
    });
    return orphans.length;
  }

  /**
   * Turn a background worker into an ordinary chat of its own: it stops reporting to the chat that started
   * it and is listed like any other. It keeps its project and where it came from.
   */
  detachHandoff(threadId: string): Thread {
    const thread = this.require(threadId);
    if (!thread.handoff) return thread;
    this.ctx.oplog.commit("threads", threadId, "patch", {
      handoff_json: null,
      ...(thread.handoff.projectId && !thread.projectId && { project_id: thread.handoff.projectId }),
    });
    return this.require(threadId);
  }

  /** How many messages in a (non-task) thread were written by `authorType`. */
  countMessages(threadId: string, authorType: AuthorType): number {
    return this.ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM thread_messages WHERE thread_id = ? AND author_type = ?",
      threadId,
      authorType,
    )?.n ?? 0;
  }

  markRead(threadId: string): void {
    this.require(threadId);
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("threads", threadId, "patch", { unread_count: 0, last_read_at: now });
  }

  /** Archive a thread. Archived chats never keep an unread count (no phantom badges). */
  archive(threadId: string): Thread {
    const t = this.require(threadId);
    if (t.status === "archived" && t.unreadCount <= 0) return t;
    if (t.status === "archived") {
      this.ctx.oplog.commit("threads", threadId, "patch", { unread_count: 0 });
      return this.require(threadId);
    }
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("threads", threadId, "patch", {
      status: "archived", archived_at: now, updated_at: now, ...(t.unreadCount > 0 ? { unread_count: 0, last_read_at: now } : {}),
    });
    return this.require(threadId);
  }

  /** Restore an archived thread. `updated_at` is kept so a restored chat doesn't pose as new activity. */
  unarchive(threadId: string): Thread {
    const t = this.require(threadId);
    if (t.status !== "archived") return t;
    this.ctx.oplog.commit("threads", threadId, "patch", { status: "active", archived_at: null });
    return this.require(threadId);
  }

  /**
   * Apply one mass action to many threads in a single transaction. Unknown ids, duplicates and rows the
   * action would not change are skipped; role main threads are never archived. Returns the changed threads.
   */
  bulk(threadIds: readonly string[], action: ThreadBulkAction): Thread[] {
    return this.ctx.db.tx(() => {
      const changed: Thread[] = [];
      for (const id of new Set(threadIds)) {
        const t = this.get(id);
        if (!t) continue;
        if (action === "mark_read") {
          if (t.unreadCount <= 0) continue;
          this.markRead(id);
        } else if (action === "archive") {
          if (t.kind === "role_main" || isCanonicalProjectThread(t) || t.status === "archived") continue;
          this.archive(id);
        } else {
          if (t.status !== "archived") continue;
          this.unarchive(id);
        }
        changed.push(this.require(id));
      }
      return changed;
    });
  }

  /**
   * Archive all active threads linked to a task when it lands (`shipped` or `archived`):
   * - Always archives the task's canonical `task_thread`.
   * - Archives any linked `side_chat` that opted into `auto_archive_on_task_land`.
   * Returns archived thread ids.
   */
  autoArchiveForTask(taskId: string): ThreadId[] {
    const rows = this.ctx.db.all<{ id: string }>(
      `SELECT id FROM threads WHERE task_id = ? AND status = 'active'
         AND (kind = 'task_thread' OR (kind = 'side_chat' AND auto_archive_on_task_land = 1))
         ORDER BY created_at`,
      taskId,
    );
    return this.ctx.db.tx(() => rows.map((r) => this.archive(r.id).id));
  }

  /**
   * One-time backfill for pods upgrading from versions that only auto-archived `side_chat`s:
   * archives any still-active `task_thread` (or auto-archivable `side_chat`) whose task is
   * already `shipped` or `archived`. Commits through the oplog so mesh peers replicate cleanly.
   */
  archiveLandedTaskThreads(): ThreadId[] {
    const rows = this.ctx.db.all<{ id: string }>(
      `SELECT th.id FROM threads th
         JOIN tasks t ON t.id = th.task_id
        WHERE th.status = 'active'
          AND t.status IN ('shipped', 'archived')
          AND (th.kind = 'task_thread' OR (th.kind = 'side_chat' AND th.auto_archive_on_task_land = 1))
        ORDER BY th.created_at`,
    );
    if (rows.length === 0) return [];
    return this.ctx.db.tx(() => rows.map((r) => this.archive(r.id).id));
  }

  private touch(thread: Thread, authorType: AuthorType, at: string): void {
    // Hidden internal threads never carry an unread badge.
    const unread = countsAsUnread(authorType) && thread.kind !== "system_internal" ? (this.get(thread.id)?.unreadCount ?? 0) + 1 : undefined;
    this.ctx.oplog.commit("threads", thread.id, "patch", {
      updated_at: at > thread.updatedAt ? at : thread.updatedAt,
      ...(unread !== undefined ? { unread_count: unread } : {}),
    });
  }
}
