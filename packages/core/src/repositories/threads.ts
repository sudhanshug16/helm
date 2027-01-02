import {
  Attachment,
  cleanName,
  DEFAULT_MAIN_AGENT_ID,
  isCanonicalProjectThread,
  messageParts,
  newId,
  plainText,
  projectThreadId,
  redactChatDebugText,
  searchSnippet,
  stripMarkdown,
  Thread as ThreadSchema,
  ThreadId as ThreadIdSchema,
  threadNotices,
  type AgentId,
  type AuthorType,
  type ChatUi,
  type ChatUiId,
  type ChatUiKind,
  type ChatUiPayload,
  MessageId,
  type MessageOrder,
  type MessageVersion,
  type PodId,
  type ProjectId,
  type RunId,
  type TaskId,
  type TaskThreadMessage,
  type Thread,
  type ThreadBulkAction,
  type ThreadFindHit,
  type ThreadId,
  type ThreadKind,
  type ThreadLastMessage,
  type ThreadMessage,
  type ThreadSearchHit,
  type ThreadStatus,
  type ToolCall,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import { badRequest, conflict, notFound } from "../util/errors";
import { compact, decodeCursor, likeEscape, opt, pageResult, parseJson, placeholders, toJson } from "../util/rows";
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
  order_json?: string | null;
  run_id: string | null;
  from_outside?: number;
  pod_id?: string | null;
  edited_at?: string | null;
  previous_versions_json?: string | null;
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
  order_json?: string | null;
  run_id: string | null;
  from_outside?: number;
  pod_id?: string | null;
  edited_at?: string | null;
  previous_versions_json?: string | null;
  source_ref: string | null;
  created_at: string;
}

// The start of a message is enough for one line. A secret cut off here still counts as one (`redactPemPrivateKeys`, `TRUNCATED_TAIL_RULES`).
const LAST_MESSAGE_SUBQUERY = `, CASE WHEN kind = 'task_thread'
  THEN (SELECT json_object('content', substr(content, 1, 6000), 'authorType', author_type, 'authorName', author_name, 'hasAtt', CASE WHEN attachments_json != '[]' THEN 1 ELSE 0 END)
        FROM task_messages WHERE thread_id = threads.id ORDER BY created_at DESC, id DESC LIMIT 1)
  ELSE (SELECT json_object('content', substr(content, 1, 6000), 'authorType', author_type, 'authorName', author_name, 'hasAtt', CASE WHEN attachments_json != '[]' THEN 1 ELSE 0 END)
        FROM thread_messages WHERE thread_id = threads.id ORDER BY created_at DESC, id DESC LIMIT 1)
END AS last_msg`;

interface RawLastMsg {
  content?: string;
  authorType?: string;
  authorName?: string;
  hasAtt?: number;
}

function formatLastMessage(rawJson: string | null | undefined): ThreadLastMessage | undefined {
  if (!rawJson) return undefined;
  const raw = parseJson<RawLastMsg | undefined>(rawJson, undefined);
  if (!raw || !raw.authorType) return undefined;
  const content = raw.content ?? "";
  let text = "";
  if (content.trim()) {
    const cleaned = content.includes("<helm_") || content.includes("</helm_") || content.includes("<HELM_") || content.includes("</HELM_") || content.startsWith("[Browser Tab #")
      ? plainText(messageParts({
        id: "msg_preview" as MessageId,
        authorType: raw.authorType as AuthorType,
        authorId: "",
        authorName: raw.authorName ?? "",
        content,
        attachments: [],
        toolCalls: [],
      }), { mode: "plain", redact: true })
      : redactChatDebugText(stripMarkdown(content));
    text = searchSnippet(cleaned, [], 140);
  }
  if (!text && raw.hasAtt) text = "Attachment";
  if (!text) return undefined;
  const authorName = raw.authorName?.trim();
  return {
    text,
    authorType: raw.authorType as AuthorType,
    ...(authorName ? { authorName } : {}),
  };
}

const threadFromRow = (r: ThreadRow & { last_msg?: string | null }): Thread =>
  compact({
    id: r.id as ThreadId,
    roleId: r.role_id as AgentId,
    taskId: opt(r.task_id) as TaskId | undefined,
    projectId: opt(r.project_id) as ProjectId | undefined,
    title: r.title,
    kind: r.kind as ThreadKind,
    lastMessage: formatLastMessage(r.last_msg),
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
    order: r.order_json ? parseJson<MessageOrder | undefined>(r.order_json, undefined) : undefined,
    runId: opt(r.run_id) as RunId | undefined,
    ...(r.from_outside === 1 ? { fromOutside: true } : {}),
    podId: opt(r.pod_id ?? null) as PodId | undefined,
    editedAt: opt(r.edited_at ?? null),
    previousVersions: r.previous_versions_json ? parseJson<MessageVersion[] | undefined>(r.previous_versions_json, undefined) : undefined,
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
    order: r.order_json ? parseJson<MessageOrder | undefined>(r.order_json, undefined) : undefined,
    podId: opt(r.pod_id ?? null) as PodId | undefined,
    createdAt: r.created_at,
  });

/** The text of a message: what `transcriptAfter` returns. */
export type TranscriptText = Pick<ThreadMessage, "id" | "authorType" | "authorId" | "authorName" | "content" | "createdAt">;

/** A message as the agent prompt reads it. Tool calls are not loaded: read `transcript()` or `listMessages()` for those. */
export type PromptMessage = Omit<ThreadMessage, "toolCalls">;

const PROMPT_COLUMNS = "id, thread_id, author_type, author_id, author_name, content, attachments_json, run_id, from_outside, pod_id, created_at";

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
    ...(r.from_outside === 1 ? { fromOutside: true } : {}),
    podId: opt(r.pod_id ?? null) as PodId | undefined,
    editedAt: opt(r.edited_at ?? null),
    previousVersions: r.previous_versions_json ? parseJson<MessageVersion[] | undefined>(r.previous_versions_json, undefined) : undefined,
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
  /** Interleaved order of `content` slices and `toolCalls` ids. Omit when absent. */
  order?: MessageOrder;
  runId?: string;
  /** True when this message carries work started by an outside event. */
  fromOutside?: boolean;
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

const WORD_TOKEN_RE = /^[\p{L}\p{N}]{2,}$/u;
const WORD_PARTS_RE = /[\p{L}\p{N}]{2,}/gu;

/** Build an FTS5 prefix-AND query (`"tok"*`) from clean word runs. */
function ftsMatchQuery(words: readonly string[]): string {
  return [...new Set(words)].map((w) => `"${w.replace(/"/g, '""')}"*`).join(" ");
}

interface SearchableMessageRow {
  id: string;
  thread_id: string;
  author_type: string;
  author_id: string;
  author_name: string;
  content: string;
  attachments_json?: string | null;
  tool_calls_json?: string | null;
  order_json?: string | null;
  created_at: string;
}

interface ChatUiIndexRow {
  id: string;
  thread_id: string;
  run_id: string | null;
  tool_call_id: string | null;
  title: string;
  fallback: string;
  kind: string;
  created_at: string;
}

const chatUiForSearch = (r: ChatUiIndexRow): ChatUi => ({
  id: r.id as ChatUiId,
  threadId: r.thread_id as ThreadId,
  ...(r.run_id ? { runId: r.run_id as RunId } : {}),
  ...(r.tool_call_id ? { toolCallId: r.tool_call_id } : {}),
  title: r.title,
  fallback: r.fallback,
  kind: r.kind as ChatUiKind,
  payload: {} as ChatUiPayload,
  createdAt: r.created_at,
});

/**
 * Clean, mark-free, secret-redacted text stored in the pod-local `message_search` index.
 * Uses `chat-view.ts` (`messageParts` + `plainText`) with a fast path when a message has no
 * XML context tags, attachments, tool calls, or system event formatting.
 */
export function indexableMessageText(row: SearchableMessageRow, uis?: readonly ChatUi[]): string {
  const hasAttachments = !!row.attachments_json && row.attachments_json !== "[]";
  const hasTools = !!row.tool_calls_json && row.tool_calls_json !== "[]";
  const content = row.content ?? "";
  if (
    row.author_type !== "system" &&
    !hasAttachments &&
    (!hasTools || !uis?.length) &&
    !content.includes("<helm_") &&
    !content.includes("</helm_") &&
    !content.includes("<HELM_") &&
    !content.includes("</HELM_") &&
    !content.startsWith("[Browser Tab #")
  ) {
    if (!content.trim()) return "";
    return redactChatDebugText(stripMarkdown(content));
  }
  const msg = {
    id: row.id as MessageId,
    authorType: row.author_type as AuthorType,
    authorId: row.author_id,
    authorName: row.author_name ?? "",
    content,
    attachments: hasAttachments ? parseJson<Attachment[]>(row.attachments_json!, []) : [],
    toolCalls: hasTools ? parseJson<ToolCall[]>(row.tool_calls_json!, []) : [],
    ...(row.order_json ? { order: parseJson<MessageOrder | undefined>(row.order_json, undefined) } : {}),
  };
  return plainText(messageParts(msg, uis?.length ? { uis } : {}), { mode: "plain", redact: true });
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
    const r = this.ctx.db.get<ThreadRow & { last_msg?: string | null }>(`SELECT *${LAST_MESSAGE_SUBQUERY} FROM threads WHERE id = ?`, id);
    return r ? threadFromRow(r) : undefined;
  }

  require(id: string): Thread {
    const t = this.get(id);
    if (!t) throw notFound("thread", id);
    return t;
  }

  list(
    q: { taskId?: string; projectId?: string; status?: ThreadStatus; kind?: ThreadKind; includeQuestions?: boolean; includeNotices?: boolean; limit?: number; cursor?: string } = {},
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
    const needQuestion = Boolean(q.includeQuestions || q.includeNotices);
    const question = needQuestion ? `, CASE WHEN handoff_json IS NULL AND kind != 'task_thread'
      AND (title LIKE 'Point & Ask · %' OR title LIKE 'Ask · %' OR title IN ('Main', ''))
      THEN (SELECT content FROM thread_messages WHERE thread_id = threads.id AND author_type = 'owner'
        ORDER BY created_at, id LIMIT 1) END AS question` : "";
    const rows = this.ctx.db.all<ThreadRow & { question?: string; last_msg?: string | null }>(
      `SELECT *${LAST_MESSAGE_SUBQUERY}${question} FROM threads ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    );
    const taskMap = new Map<string, { id: TaskId; key: `T-${number}`; title: string; threadId?: ThreadId }>();
    if (q.includeNotices) {
      const taskIds = [...new Set(rows.map((r) => r.task_id).filter((id): id is string => !!id))];
      if (taskIds.length) {
        const tasks = this.ctx.db.all<{ id: string; key_num: number; title: string; thread_id: string | null }>(
          `SELECT id, key_num, title, thread_id FROM tasks WHERE id IN (${placeholders(taskIds.length)})`,
          ...taskIds,
        );
        for (const t of tasks) {
          taskMap.set(t.id, {
            id: t.id as TaskId,
            key: `T-${t.key_num}` as `T-${number}`,
            title: t.title,
            ...(t.thread_id ? { threadId: t.thread_id as ThreadId } : {}),
          });
        }
      }
    }
    return pageResult(rows.map((row) => {
      const thread = threadFromRow(row);
      if (q.includeQuestions && row.question) {
        const snippet = searchSnippet(row.question, [], THREAD_SNIPPET_CHARS);
        if (snippet) thread.firstQuestion = snippet;
      }
      if (q.includeNotices) {
        const task = thread.taskId ? taskMap.get(thread.taskId) : undefined;
        thread.notices = threadNotices({
          thread,
          ...(task && { task }),
          ...(row.question && { firstOwnerMessage: row.question }),
        });
      }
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

  /** The thread's newest message, optionally only by one author type (non-empty content or inline UI preferred). */
  latestMessage(threadId: string, authorType?: ThreadMessage["authorType"]): ThreadMessage | undefined {
    const thread = this.require(threadId);
    const table = thread.kind === "task_thread" ? "task_messages" : "thread_messages";
    const filter = `thread_id = ?${authorType ? " AND author_type = ?" : ""} AND (TRIM(content) != '' OR (tool_calls_json != '[]' AND EXISTS (SELECT 1 FROM chat_uis u WHERE u.thread_id = ${table}.thread_id)))`;
    const args = authorType ? [threadId, authorType] : [threadId];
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
   * `threads.search`: threads whose title, or one of whose messages' clean plain text (no XML or
   * Markdown marks, inline UI fallbacks included), contains every query word. One hit per thread
   * with its newest matching message and a clean redacted excerpt; title matches rank first.
   */
  search(q: { query: string; limit?: number }): ThreadSearchHit[] {
    const tokens = threadSearchTokens(q.query);
    if (!tokens.length) return [];
    const limit = Math.max(1, Math.min(30, q.limit ?? 12));
    const all = (column: string) => tokens.map(() => `${column} LIKE ? ESCAPE '\\'`).join(" AND ");
    const patterns = tokens.map((token) => `%${likeEscape(token)}%`);
    const titled = this.ctx.db.all<ThreadRow>(
      `SELECT * FROM threads WHERE kind <> 'system_internal' AND ${all("title")} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      ...patterns,
      limit,
    );

    const scanLimit = Math.min(600, limit * 20);
    const allPureWords = tokens.every((t) => WORD_TOKEN_RE.test(t));
    const wordParts = tokens.flatMap((t) => t.match(WORD_PARTS_RE) ?? []);
    let matches: { id: string; thread_id: string; plain_text: string; created_at: string }[];
    if (wordParts.length > 0) {
      const fts = ftsMatchQuery(allPureWords ? tokens : wordParts);
      matches = this.ctx.db.all(
        `SELECT ms.message_id AS id, ms.thread_id, ms.plain_text, ms.created_at
         FROM message_search_fts f
         JOIN message_search ms ON ms.rowid = f.rowid
         WHERE message_search_fts MATCH ? AND ${all("ms.plain_text")}
         ORDER BY ms.created_at DESC, ms.message_id DESC
         LIMIT ?`,
        fts,
        ...patterns,
        scanLimit,
      );
    } else {
      matches = this.ctx.db.all(
        `SELECT message_id AS id, thread_id, plain_text, created_at
         FROM message_search
         WHERE ${all("plain_text")}
         ORDER BY created_at DESC, message_id DESC
         LIMIT ?`,
        ...patterns,
        scanLimit,
      );
    }

    const best = new Map<string, (typeof matches)[number]>();
    for (const row of matches) if (!best.has(row.thread_id)) best.set(row.thread_id, row);
    const threads = new Map(titled.map((row) => [row.id, row]));
    const missing = [...best.keys()].filter((id) => !threads.has(id));
    if (missing.length) {
      const rows = this.ctx.db.all<ThreadRow>(
        `SELECT * FROM threads WHERE kind <> 'system_internal' AND id IN (${placeholders(missing.length)})`,
        ...missing,
      );
      for (const row of rows) threads.set(row.id, row);
    }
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
      snippet: message ? searchSnippet(message.plain_text, tokens, THREAD_SNIPPET_CHARS) : undefined,
      updatedAt: row.updated_at,
    }) as ThreadSearchHit);
  }

  /** Load a person-facing thread; hides `system_internal` threads everywhere in one place. */
  requireVisible(threadId: string): Thread {
    const thread = this.require(threadId);
    if (thread.kind === "system_internal") throw notFound("thread", threadId);
    return thread;
  }

  /**
   * `threads.find`: find every matching message inside one chat (including messages not loaded yet),
   * ordered chronologically (`created_at ASC, message_id ASC`).
   */
  findInThread(q: { threadId: string; query: string; limit?: number }): { items: ThreadFindHit[]; total: number } {
    this.requireVisible(q.threadId);
    const tokens = threadSearchTokens(q.query);
    if (!tokens.length) return { items: [], total: 0 };
    const limit = Math.max(1, Math.min(200, q.limit ?? 100));
    const all = (column: string) => tokens.map(() => `${column} LIKE ? ESCAPE '\\'`).join(" AND ");
    const patterns = tokens.map((token) => `%${likeEscape(token)}%`);
    const allPureWords = tokens.every((t) => WORD_TOKEN_RE.test(t));
    const wordParts = tokens.flatMap((t) => t.match(WORD_PARTS_RE) ?? []);
    let rows: { id: string; plain_text: string; created_at: string }[];
    if (wordParts.length > 0) {
      const fts = ftsMatchQuery(allPureWords ? tokens : wordParts);
      rows = this.ctx.db.all(
        `SELECT ms.message_id AS id, ms.plain_text, ms.created_at
         FROM message_search_fts f
         JOIN message_search ms ON ms.rowid = f.rowid
         WHERE ms.thread_id = ? AND message_search_fts MATCH ? AND ${all("ms.plain_text")}
         ORDER BY ms.created_at ASC, ms.message_id ASC`,
        q.threadId,
        fts,
        ...patterns,
      );
    } else {
      rows = this.ctx.db.all(
        `SELECT message_id AS id, plain_text, created_at
         FROM message_search
         WHERE thread_id = ? AND ${all("plain_text")}
         ORDER BY created_at ASC, message_id ASC`,
        q.threadId,
        ...patterns,
      );
    }
    return {
      total: rows.length,
      items: rows.slice(0, limit).map((row) => ({
        messageId: row.id as MessageId,
        createdAt: row.created_at,
        snippet: searchSnippet(row.plain_text, tokens, THREAD_SNIPPET_CHARS),
      })),
    };
  }

  /**
   * Edit the owner's last message in `threadId`, appending its prior text to `previousVersions`
   * so the old version stays readable. Refuses if the message is not by the owner or is no longer
   * the latest owner message in the thread.
   */
  editMessage(threadId: string, messageId: string, content: string): ThreadMessage {
    const thread = this.requireVisible(threadId);
    if (thread.status === "archived") throw conflict(`thread ${threadId} is archived`);
    const existing = this.getMessage(messageId, { threadId });
    if (!existing) throw notFound("message", messageId);
    if (existing.authorType !== "owner") throw badRequest("Only your own messages can be edited.");
    const table = thread.kind === "task_thread" ? "task_messages" : "thread_messages";
    const newerOwner = this.ctx.db.get<{ id: string }>(
      `SELECT id FROM ${table}
       WHERE thread_id = ? AND author_type = 'owner'
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`,
      threadId,
      existing.createdAt,
      existing.createdAt,
      existing.id,
    );
    if (newerOwner) throw conflict("Only your last message in this chat can be edited.");
    return this.ctx.db.tx(() => {
      const now = nowOf(this.ctx);
      const nextPrevious: MessageVersion[] = [
        ...(existing.previousVersions ?? []),
        { content: existing.content, editedAt: now },
      ];
      this.ctx.oplog.commit(table, messageId, "patch", {
        content,
        edited_at: now,
        previous_versions_json: toJson(nextPrevious),
      });
      const updated = this.getMessage(messageId, { threadId }) as ThreadMessage;
      this.indexMessageRow({
        id: updated.id,
        thread_id: updated.threadId,
        author_type: updated.authorType,
        author_id: updated.authorId,
        author_name: updated.authorName,
        content: updated.content,
        attachments_json: toJson(updated.attachments),
        tool_calls_json: toJson(updated.toolCalls),
        created_at: updated.createdAt,
      });
      return updated;
    });
  }

  /* --------------------------- search index ------------------------------ */

  /** Index (or remove, if clean text is empty) one message row in pod-local `message_search`. */
  indexMessageRow(row: SearchableMessageRow, uis?: readonly ChatUi[]): void {
    const hasTools = !!row.tool_calls_json && row.tool_calls_json !== "[]";
    const threadUis = uis ?? (hasTools ? this.chatUisForThread(row.thread_id) : undefined);
    const plain = indexableMessageText(row, threadUis);
    if (!plain) {
      this.ctx.db.run("DELETE FROM message_search WHERE message_id = ?", row.id);
      return;
    }
    this.ctx.db.run(
      `INSERT INTO message_search (message_id, thread_id, plain_text, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET plain_text = excluded.plain_text, created_at = excluded.created_at`,
      row.id,
      row.thread_id,
      plain,
      row.created_at,
    );
  }

  deleteFromSearchIndex(messageId: string): void {
    this.ctx.db.run("DELETE FROM message_search WHERE message_id = ?", messageId);
  }

  /** Re-index messages in `threadId` that could display a newly arrived `chat_uis` snapshot. */
  reindexThreadUis(threadId: string, runId?: string | null): void {
    const uis = this.chatUisForThread(threadId);
    if (!uis.length) return;
    for (const table of ["thread_messages", "task_messages"] as const) {
      const sql = runId
        ? `SELECT id, thread_id, author_type, author_id, author_name, content, attachments_json, tool_calls_json, order_json, created_at
           FROM ${table} WHERE thread_id = ? AND run_id = ? AND tool_calls_json != '[]'`
        : `SELECT id, thread_id, author_type, author_id, author_name, content, attachments_json, tool_calls_json, order_json, created_at
           FROM ${table} WHERE thread_id = ? AND tool_calls_json != '[]'`;
      const rows = runId
        ? this.ctx.db.all<SearchableMessageRow>(sql, threadId, runId)
        : this.ctx.db.all<SearchableMessageRow>(sql, threadId);
      for (const row of rows) this.indexMessageRow(row, uis);
    }
  }

  /**
   * Build `message_search` + `message_search_fts` once from all stored `thread_messages` and
   * `task_messages` (bulk-inserting with triggers deferred, then one FTS5 `rebuild` pass).
   */
  rebuildSearchIndex(): { indexed: number } {
    const hasAny =
      this.ctx.db.get("SELECT 1 FROM thread_messages LIMIT 1") !== undefined ||
      this.ctx.db.get("SELECT 1 FROM task_messages LIMIT 1") !== undefined;
    if (!hasAny) {
      this.ctx.db.run("DELETE FROM message_search");
      return { indexed: 0 };
    }
    const uisByThread = new Map<string, ChatUi[]>();
    for (const row of this.ctx.db.all<ChatUiIndexRow>(
      "SELECT id, thread_id, run_id, tool_call_id, title, fallback, kind, created_at FROM chat_uis",
    )) {
      let list = uisByThread.get(row.thread_id);
      if (!list) uisByThread.set(row.thread_id, list = []);
      list.push(chatUiForSearch(row));
    }

    let indexed = 0;
    this.ctx.db.tx(() => {
      this.ctx.db.exec(`
        DROP TRIGGER IF EXISTS message_search_ai;
        DROP TRIGGER IF EXISTS message_search_ad;
        DROP TRIGGER IF EXISTS message_search_au;
        DELETE FROM message_search;
      `);
      const insert = this.ctx.db.raw.prepare(
        "INSERT OR REPLACE INTO message_search (message_id, thread_id, plain_text, created_at) VALUES (?, ?, ?, ?)",
      );
      try {
        for (const table of ["thread_messages", "task_messages"] as const) {
          this.ctx.db.scan<SearchableMessageRow>(
            `SELECT id, thread_id, author_type, author_id, author_name, content, attachments_json, tool_calls_json, order_json, created_at FROM ${table}`,
            [],
            (row) => {
              const uis = row.tool_calls_json && row.tool_calls_json !== "[]" ? uisByThread.get(row.thread_id) : undefined;
              const plain = indexableMessageText(row, uis);
              if (plain) {
                insert.run(row.id, row.thread_id, plain, row.created_at);
                indexed++;
              }
              return true;
            },
          );
        }
      } finally {
        insert.finalize();
      }
      this.ctx.db.exec(`
        INSERT INTO message_search_fts(message_search_fts) VALUES('rebuild');
        CREATE TRIGGER IF NOT EXISTS message_search_ai AFTER INSERT ON message_search BEGIN
          INSERT INTO message_search_fts(rowid, plain_text) VALUES (new.rowid, new.plain_text);
        END;
        CREATE TRIGGER IF NOT EXISTS message_search_ad AFTER DELETE ON message_search BEGIN
          INSERT INTO message_search_fts(message_search_fts, rowid, plain_text) VALUES ('delete', old.rowid, old.plain_text);
        END;
        CREATE TRIGGER IF NOT EXISTS message_search_au AFTER UPDATE OF plain_text ON message_search BEGIN
          INSERT INTO message_search_fts(message_search_fts, rowid, plain_text) VALUES ('delete', old.rowid, old.plain_text);
          INSERT INTO message_search_fts(rowid, plain_text) VALUES (new.rowid, new.plain_text);
        END;
      `);
    });
    return { indexed };
  }

  private chatUisForThread(threadId: string): ChatUi[] {
    return this.ctx.db
      .all<ChatUiIndexRow>(
        "SELECT id, thread_id, run_id, tool_call_id, title, fallback, kind, created_at FROM chat_uis WHERE thread_id = ?",
        threadId,
      )
      .map(chatUiForSearch);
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
      const initialTitle = cleanName(
        becomesPrimary && targetTask && !input.title?.trim()
          ? `T-${targetTask.key_num}: ${targetTask.title}`
          : (input.title ?? ""),
        200,
      );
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
        ...(m.order?.length ? { order_json: toJson(m.order) } : {}),
        run_id: m.runId ?? null,
        ...(m.fromOutside ? { from_outside: 1 } : {}),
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

  /** Ensure a deterministic app page chat thread exists (works even before agent seeding during startup migration). */
  ensureAppPageThread(id: ThreadId, title: string): Thread {
    const existing = this.get(id);
    if (existing) return existing;
    const helm = this.roles.get(DEFAULT_MAIN_AGENT_ID);
    const now = nowOf(this.ctx);
    return this.ctx.db.tx(() => {
      this.ctx.oplog.commit("threads", id, "upsert", {
        id,
        role_id: helm?.id ?? DEFAULT_MAIN_AGENT_ID,
        task_id: null,
        project_id: null,
        title: cleanName(title, 200),
        kind: "side_chat",
        parent_thread_id: null,
        branch_from_message_id: null,
        pinned_pod_id: null,
        first_pod_id: null,
        status: "active",
        auto_archive_on_task_land: 0,
        unread_count: 0,
        last_read_at: null,
        created_at: now,
        updated_at: now,
      });
      return this.require(id);
    });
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
        ...(input.order?.length ? { order_json: toJson(input.order) } : {}),
        run_id: input.runId ?? null,
        ...(input.fromOutside ? { from_outside: 1 } : {}),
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
        ...(input.order?.length ? { order_json: toJson(input.order) } : {}),
        run_id: input.runId ?? null,
        ...(input.fromOutside ? { from_outside: 1 } : {}),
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
      const canonicalTitle = targetTask ? cleanName(`T-${targetTask.key_num}: ${targetTask.title}`, 200) : undefined;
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
    const clean = cleanName(title, 200);
    return this.ctx.db.tx(() => {
      const t = this.require(threadId);
      if (opts.ifTitle !== undefined && t.title !== opts.ifTitle) return undefined;
      if (t.title === clean) return t;
      this.ctx.oplog.commit("threads", threadId, "patch", { title: clean });
      return this.require(threadId);
    });
  }

  /**
   * Reconcile any stale primary task chat titles in SQLite with their live `T-<n>: <task.title>`
   * (covers both dedicated `task_thread`s and `side_chat`s promoted to `tasks.thread_id`, including
   * shipped/archived tasks). No-op with zero oplog writes when everything already matches.
   */
  syncTaskThreadTitles(): number {
    const candidates = this.ctx.db.all<{ id: string; title: string; expected: string }>(
      `SELECT t.id, t.title, ('T-' || k.key_num || ': ' || k.title) AS expected
       FROM threads t
       JOIN tasks k ON k.id = t.task_id
       WHERE t.kind = 'task_thread' OR k.thread_id = t.id`,
    );
    const stale = candidates
      .map((row) => ({ id: row.id, title: row.title, cleaned: cleanName(row.expected, 200) }))
      .filter((row) => row.title !== row.cleaned);
    if (stale.length === 0) return 0;
    this.ctx.db.tx(() => {
      for (const row of stale) {
        this.ctx.oplog.commit("threads", row.id, "patch", { title: row.cleaned });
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

  /** Mark an active thread as unread (leaves archived threads with unreadCount = 0). */
  markUnread(threadId: string): Thread {
    const t = this.require(threadId);
    if (t.status === "archived" || t.unreadCount > 0) return t;
    this.ctx.oplog.commit("threads", threadId, "patch", { unread_count: 1 });
    return this.require(threadId);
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
