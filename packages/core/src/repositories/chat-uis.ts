import {
  ChatUi as ChatUiSchema,
  ChatUiId,
  cleanName,
  newId,
  type ChatUi,
  type ChatUiKind,
  type ChatUiPayload,
  type RunId,
  type ThreadId,
} from "@helm/protocol";
import { conflict, notFound } from "../util/errors";
import { compact, opt, parseJson, placeholders, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface ChatUiRow {
  id: string;
  thread_id: string;
  run_id: string | null;
  tool_call_id: string | null;
  title: string;
  fallback: string;
  kind: string;
  payload_json: string;
  created_at: string;
}

const chatUiFromRow = (r: ChatUiRow): ChatUi =>
  compact({
    id: r.id as ChatUiId,
    threadId: r.thread_id as ThreadId,
    runId: opt(r.run_id) as RunId | undefined,
    toolCallId: opt(r.tool_call_id),
    title: r.title,
    fallback: r.fallback,
    kind: r.kind as ChatUiKind,
    payload: parseJson<ChatUiPayload>(r.payload_json, {}),
    createdAt: r.created_at,
  });

export interface CreateChatUiInput {
  id?: ChatUiId;
  threadId: ThreadId;
  runId?: RunId;
  toolCallId?: string;
  title: string;
  fallback: string;
  kind: ChatUiKind;
  payload: ChatUiPayload;
  createdAt?: string;
}

/**
 * Immutable inline UI snapshots (`chat_uis`, replicated through the op log).
 * Each row is written once and never mutated; payloads larger than 64 KB store a
 * content-addressed `blob` reference in `payload` pointing into the attachment store.
 */
export class ChatUiRepository {
  constructor(private readonly ctx: CoreContext) {}

  create(input: CreateChatUiInput): ChatUi {
    if (!this.ctx.db.get("SELECT 1 FROM threads WHERE id = ?", input.threadId)) {
      throw notFound("thread", input.threadId);
    }
    const id = input.id ? ChatUiId.parse(input.id) : newId("chatUi");
    if (this.get(id)) throw conflict(`chat UI ${id} already exists`);
    const createdAt = input.createdAt ?? nowOf(this.ctx);
    const validated = ChatUiSchema.parse({
      id,
      threadId: input.threadId,
      ...(input.runId && { runId: input.runId }),
      ...(input.toolCallId && { toolCallId: input.toolCallId }),
      title: cleanName(input.title, 200),
      fallback: input.fallback,
      kind: input.kind,
      payload: input.payload,
      createdAt,
    });
    this.ctx.oplog.commit("chat_uis", validated.id, "append", {
      id: validated.id,
      thread_id: validated.threadId,
      run_id: validated.runId ?? null,
      tool_call_id: validated.toolCallId ?? null,
      title: validated.title,
      fallback: validated.fallback,
      kind: validated.kind,
      payload_json: toJson(validated.payload),
      created_at: validated.createdAt,
    });
    return this.get(validated.id) as ChatUi;
  }

  get(id: string): ChatUi | undefined {
    const row = this.ctx.db.get<ChatUiRow>("SELECT * FROM chat_uis WHERE id = ?", id);
    return row ? chatUiFromRow(row) : undefined;
  }

  listByThread(threadId: string, opts: { limit?: number } = {}): ChatUi[] {
    const limit = Math.max(1, Math.min(2_000, opts.limit ?? 500));
    return this.ctx.db
      .all<ChatUiRow>(
        "SELECT * FROM chat_uis WHERE thread_id = ? ORDER BY created_at ASC, id ASC LIMIT ?",
        threadId,
        limit,
      )
      .map(chatUiFromRow);
  }

  listByRun(runId: string): ChatUi[] {
    return this.ctx.db
      .all<ChatUiRow>(
        "SELECT * FROM chat_uis WHERE run_id = ? ORDER BY created_at ASC, id ASC",
        runId,
      )
      .map(chatUiFromRow);
  }

  listByIds(ids: readonly string[]): ChatUi[] {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    return this.ctx.db
      .all<ChatUiRow>(
        `SELECT * FROM chat_uis WHERE id IN (${placeholders(unique.length)}) ORDER BY created_at ASC, id ASC`,
        ...unique,
      )
      .map(chatUiFromRow);
  }
}
