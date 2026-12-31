import {
  isTerminalRunStatus, previewToolCall, type AgentRun, type SyncCursor, type Thread, type ThreadId, type ThreadMessage, type ThreadStatus,
} from "@helm/protocol";
import type { OutboxEntry } from "./outbox";
import { TOOL_PREVIEW_REQUEST_CHARS } from "./tool-preview";

type Value = string | number | null;
/** The few database calls the store needs: `expo-sqlite` on the phone, `bun:sqlite` in tests. */
export interface Sql {
  exec(sql: string): void;
  run(sql: string, params: readonly Value[]): void;
  all<T>(sql: string, params?: readonly Value[]): T[];
  tx(task: () => void): void;
}

/** Drops every write. */
const NO_SQL: Sql = { exec: () => undefined, run: () => undefined, all: () => [], tx: (task) => task() };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, status TEXT NOT NULL, unread INTEGER NOT NULL, updated_at TEXT NOT NULL,
  paged INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS threads_newest ON threads(status, updated_at, id);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS messages_newest ON messages(thread_id, created_at, id);
CREATE INDEX IF NOT EXISTS messages_age ON messages(created_at);
CREATE TABLE IF NOT EXISTS runs (thread_id TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, json TEXT NOT NULL);
`;
/** Older messages leave the phone. Opening their chat online downloads them again. */
const KEEP_DAYS = 60;
/** Messages an open chat shows before the pod answers. */
const SHOWN = 100;

/** One page of `threads.changes`, or the same rows from live events. */
export interface ChatRows {
  threads?: readonly Thread[];
  messages?: readonly ThreadMessage[];
  runs?: readonly AgentRun[];
}

export interface Ahead { cursor: SyncCursor; since: number }

/** Chats on the phone's disk: threads, messages, the last run of each thread, how far they are synced, and unsent messages. */
export class ChatStore {
  private readonly sql: Sql;
  /** False when nothing can be kept, so chats must come from the pod each time. */
  readonly durable: boolean;

  constructor(sql: Sql | undefined, now = Date.now()) {
    try {
      sql?.exec(SCHEMA);
      sql?.run("DELETE FROM messages WHERE created_at < ?", [new Date(now - KEEP_DAYS * 86_400_000).toISOString()]);
      sql?.run("UPDATE threads SET paged = 0 WHERE paged = 1 AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = threads.id)", []);
    } catch (error) {
      // Damaged, or the phone is full. This runs while the app starts, which must not fail for it.
      console.warn("Helm chats are not kept on this phone:", error instanceof Error ? error.message : error);
      sql = undefined;
    }
    this.sql = sql ?? NO_SQL;
    this.durable = sql !== undefined;
  }

  /** What this phone holds, as `threads.changes` takes it. It leaves out what came from a pod that was behind: see `ahead`. */
  cursor(): SyncCursor | undefined {
    const row = this.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'cursor'")[0];
    return row && JSON.parse(row.value) as SyncCursor;
  }

  /**
   * How far the phone got on pods that lacked something it has, and since when it has had to (ms). `cursor` stays where it
   * was meanwhile: see `ChatSync`.
   */
  ahead(): Ahead | undefined {
    const row = this.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = 'ahead'")[0];
    return row && JSON.parse(row.value) as Ahead;
  }

  /** Forgets `ahead`, and with it whatever the phone holds beyond `behind`, so that it comes again. */
  settle(behind: SyncCursor): void {
    const cursor = Object.fromEntries(Object.entries(this.cursor() ?? {}).map(([podId, seq]) => [podId, Math.min(seq, behind[podId] ?? seq)]));
    this.sql.tx(() => {
      this.sql.run("DELETE FROM meta WHERE key = 'ahead'", []);
      this.setMeta("cursor", cursor);
    });
  }

  private setMeta(key: "cursor" | "ahead", value: SyncCursor | Ahead) {
    this.sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, JSON.stringify(value)]);
  }

  /**
   * Stores rows and, with them, how far they bring the phone. `replace` first drops every chat. `behind`: the rows come
   * from a pod that lacks something the phone has, so a thread it last saw earlier than the phone did is not taken.
   */
  save(rows: ChatRows, { cursor, ahead, replace, behind }: { cursor?: SyncCursor; ahead?: Ahead; replace?: boolean; behind?: boolean } = {}): void {
    this.sql.tx(() => {
      if (replace) this.dropChats();
      for (const thread of rows.threads ?? []) {
        this.sql.run(
          `INSERT INTO threads (id, status, unread, updated_at, json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status, unread = excluded.unread, updated_at = excluded.updated_at, json = excluded.json
           ${behind ? "WHERE excluded.updated_at >= threads.updated_at" : ""}`,
          [thread.id, thread.status, thread.unreadCount, thread.updatedAt, JSON.stringify(thread)],
        );
      }
      for (const message of rows.messages ?? []) {
        const kept = { ...message, toolCalls: message.toolCalls.map((call) => previewToolCall(call, TOOL_PREVIEW_REQUEST_CHARS)) };
        this.sql.run("INSERT OR REPLACE INTO messages (id, thread_id, created_at, json) VALUES (?, ?, ?, ?)",
          [message.id, message.threadId, message.createdAt, JSON.stringify(kept)]);
      }
      for (const run of rows.runs ?? []) {
        if (isLastRun(this.run(run.threadId), run)) {
          this.sql.run("INSERT OR REPLACE INTO runs (thread_id, json) VALUES (?, ?)", [run.threadId, JSON.stringify(run)]);
        }
      }
      if (cursor) this.setMeta("cursor", cursor);
      if (ahead) this.setMeta("ahead", ahead);
    });
  }

  /** Stores the newest page of a chat. From then on changes keep its history without gaps. */
  savePage(threadId: ThreadId, messages: readonly ThreadMessage[]): void {
    this.save({ messages });
    this.sql.run("UPDATE threads SET paged = 1 WHERE id = ?", [threadId]);
  }

  /** Newest first, like `threads.list`. */
  threads(status: ThreadStatus, limit: number): Thread[] {
    return this.parse<Thread>("SELECT json FROM threads WHERE status = ? ORDER BY updated_at DESC, id DESC LIMIT ?", [status, limit]);
  }

  thread(id: string): Thread | undefined {
    return this.parse<Thread>("SELECT json FROM threads WHERE id = ?", [id])[0];
  }

  /** Newest first, like `threads.messages`. */
  messages(threadId: string, limit = SHOWN): ThreadMessage[] {
    return this.parse<ThreadMessage>("SELECT json FROM messages WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", [threadId, limit]);
  }

  run(threadId: string): AgentRun | undefined {
    return this.parse<AgentRun>("SELECT json FROM runs WHERE thread_id = ?", [threadId])[0];
  }

  runs(): AgentRun[] {
    return this.parse<AgentRun>("SELECT json FROM runs", []);
  }

  /** Active chats whose messages are not here yet: every unread one, then the `recent` newest. */
  unpaged(recent: number): ThreadId[] {
    return this.sql.all<{ id: ThreadId }>(
      `SELECT id FROM threads WHERE paged = 0 AND status = 'active' AND (unread > 0
         OR id IN (SELECT id FROM threads WHERE status = 'active' ORDER BY updated_at DESC, id DESC LIMIT ?))
       ORDER BY unread > 0 DESC, updated_at DESC`, [recent]).map((row) => row.id);
  }

  /** Forgets every chat (not unsent messages): the phone has no pod any more. */
  clear(): void {
    this.sql.tx(() => this.dropChats());
  }

  private dropChats() {
    for (const table of ["threads", "messages", "runs", "meta"]) this.sql.run(`DELETE FROM ${table}`, []);
  }

  /* Unsent messages (see `ChatOutbox`), oldest first. */

  outbox(): OutboxEntry[] {
    return this.parse<OutboxEntry>("SELECT json FROM outbox ORDER BY id", []);
  }

  putOutbox(entry: OutboxEntry): void {
    this.sql.run("INSERT OR REPLACE INTO outbox (id, json) VALUES (?, ?)", [entry.id, JSON.stringify(entry)]);
  }

  removeOutbox(id: string): void {
    this.sql.run("DELETE FROM outbox WHERE id = ?", [id]);
  }

  private parse<T>(sql: string, params: readonly Value[]): T[] {
    return this.sql.all<{ json: string }>(sql, params).map((row) => JSON.parse(row.json) as T);
  }
}

/** Whether `run` is what a chat shows as its last run, given the one it shows now. Run ids sort by when they were made. */
function isLastRun(shown: AgentRun | undefined, run: AgentRun): boolean {
  if (!shown || shown.id === run.id) return true;
  const active = !isTerminalRunStatus(shown.status);
  return active === !isTerminalRunStatus(run.status) ? run.id > shown.id : !active;
}
