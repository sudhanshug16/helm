import {
  isTerminalRunStatus, previewToolCall, type AgentRun, type ChatUi, type SyncCursor, type Thread, type ThreadId, type ThreadMessage, type ThreadStatus,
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
  /**
   * Opens a new file in place of this one, which is damaged and set aside. `fill` writes to the new one first: when that
   * fails, this one stays where it is and in use.
   */
  startOver?(fill: (sql: Sql) => void): Sql;
}

/** Drops every write. */
const NO_SQL: Sql = { exec: () => undefined, run: () => undefined, all: () => [], tx: (task) => task() };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, mesh_key TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, unread INTEGER NOT NULL, updated_at TEXT NOT NULL,
  paged INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS threads_newest ON threads(status, updated_at, id);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, mesh_key TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS messages_newest ON messages(thread_id, created_at, id);
CREATE INDEX IF NOT EXISTS messages_age ON messages(created_at);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, mesh_key TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL, json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runs_thread ON runs(thread_id, id);
CREATE TABLE IF NOT EXISTS chat_uis (id TEXT PRIMARY KEY, mesh_key TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS chat_uis_thread ON chat_uis(thread_id, created_at, id);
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

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
/** Also a row that is no JSON any more: damage that SQLite did not notice. */
export const isDamage = (error: unknown) => error instanceof SyntaxError || /malformed|not a database/i.test(reason(error));

/**
 * Chats on the phone's disk: threads, messages, the last run of each thread, how far they are synced, and unsent messages.
 *
 * Any page of the file can be damaged, and much of it is read while the app starts, which must not fail for it. So a read
 * that fails is not an error here. A new file takes the place of a damaged one, with the unsent messages that can still be
 * read; the chats come again from the pods. Where that is not possible, or the phone is full, this is from then on a store
 * that keeps nothing, except unsent messages as long as their own table can be used. The damaged file then stays, and the
 * next start of the app tries again.
 */
export class ChatStore {
  private sql: { chats: Sql; unsent: Sql };
  /** A new file took the place of a damaged one, so every chat is gone from here. That happens once at most: then it is the disk. */
  replaced = false;
  /** What could be read of the unsent messages in a damaged file that had to stay. For when their table can't be used. */
  private rescued: OutboxEntry[] = [];
  /** Resolves the active account/mesh scope so cached chats stay isolated per mesh. */
  private scopeProvider?: () => string;

  constructor(private readonly file: Sql = NO_SQL, now = Date.now()) {
    this.sql = { chats: file, unsent: file };
    try {
      const runCols = file.all<{ name: string }>("PRAGMA table_info(runs)");
      if (runCols.length && !runCols.some((col) => col.name === "id")) file.exec("DROP TABLE runs");
      file.exec(SCHEMA);
      for (const table of ["threads", "messages", "runs", "chat_uis"] as const) {
        const cols = file.all<{ name: string }>(`PRAGMA table_info(${table})`);
        if (cols.length && !cols.some((col) => col.name === "mesh_key")) {
          file.exec(`ALTER TABLE ${table} ADD COLUMN mesh_key TEXT NOT NULL DEFAULT ''`);
        }
      }
      const oldest = new Date(now - KEEP_DAYS * 86_400_000).toISOString();
      file.run("DELETE FROM messages WHERE created_at < ?", [oldest]);
      // A chat keeps its newest run, whatever its age.
      file.run("DELETE FROM runs WHERE COALESCE(json_extract(json, '$.finishedAt'), json_extract(json, '$.startedAt'), '') < ? AND id NOT IN (SELECT MAX(id) FROM runs GROUP BY thread_id)", [oldest]);
      file.run("UPDATE threads SET paged = 0 WHERE paged = 1 AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = threads.id)", []);
    } catch (error) {
      // Damaged, or the phone is full.
      this.giveUp("chats", error);
    }
  }

  /** Binds the active account/mesh scope provider (wired by `helm.tsx` / `ChatOutbox`). */
  setScopeProvider(provider: (() => string) | undefined): void {
    this.scopeProvider = provider;
  }

  /** Active mesh scope (`""` when unscoped). */
  activeScope(): string {
    return this.scopeProvider?.() ?? "";
  }

  /** Migrates cached rows and outbox entries from `fromScope` to `toScope` (e.g. when mesh id is discovered). */
  migrateScope(fromScope: string, toScope: string): void {
    if (!fromScope || !toScope || fromScope === toScope) return;
    this.write((sql) => sql.tx(() => {
      for (const table of ["threads", "messages", "runs", "chat_uis"] as const) {
        sql.run(`UPDATE ${table} SET mesh_key = ? WHERE mesh_key = ?`, [toScope, fromScope]);
      }
      for (const k of ["cursor", "ahead"] as const) {
        const oldKey = scopedMetaKey(fromScope, k);
        const newKey = scopedMetaKey(toScope, k);
        const existing = sql.all<{ value: string }>("SELECT value FROM meta WHERE key = ?", [oldKey])[0];
        if (existing) {
          sql.run("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", [newKey, existing.value]);
          sql.run("DELETE FROM meta WHERE key = ?", [oldKey]);
        }
      }
    }));
    const entries = this.outbox();
    for (const entry of entries) {
      if (entry.meshKey === fromScope) {
        this.putOutbox({ ...entry, meshKey: toScope });
      }
    }
  }

  /** False when nothing can be kept, so chats must come from the pod each time. It can become false at any call. */
  get durable(): boolean {
    return this.sql.chats !== NO_SQL;
  }

  private giveUp(part: "chats" | "unsent", error: unknown) {
    if (isDamage(error) && this.file.startOver && !this.replaced) return this.startOver(error);
    console.warn(`Helm ${part === "chats" ? "chats" : "unsent messages"} are not kept on this phone:`, reason(error));
    this.sql[part] = NO_SQL;
  }

  private startOver(damage: unknown) {
    console.warn("Helm's chats on this phone were damaged and are downloaded again:", reason(damage));
    this.replaced = true;
    const unsent = readableUnsent(this.file);
    try {
      const sql = this.file.startOver!((sql) => {
        sql.exec(SCHEMA);
        sql.tx(() => unsent.forEach((entry) => putUnsent(sql, entry)));
      });
      this.sql = { chats: sql, unsent: sql };
    } catch (error) {
      this.rescued = unsent;
      this.giveUp("chats", error);
    }
  }

  private read<T>(sql: string, params: readonly Value[] = [], part: "chats" | "unsent" = "chats"): T[] {
    try {
      return this.sql[part].all<{ json: string }>(sql, params).map((row) => JSON.parse(row.json) as T);
    } catch (error) {
      const { replaced } = this;
      this.giveUp(part, error);
      return this.replaced === replaced ? [] : this.read(sql, params, part);
    }
  }

  /**
   * Throws when the phone is full, say, but not for a damaged file: trying again would not help. What was to be written
   * about chats is then lost with them, because a new file must not claim to have what came before it.
   */
  private write(task: (sql: Sql) => void, part: "chats" | "unsent" = "chats"): void {
    try {
      task(this.sql[part]);
    } catch (error) {
      if (!isDamage(error)) throw error;
      const { replaced } = this;
      this.giveUp(part, error);
      if (part === "unsent" && this.replaced !== replaced) this.write(task, part);
    }
  }

  /** What this phone holds, as `threads.changes` takes it. It leaves out what came from a pod that was behind: see `ahead`. */
  cursor(): SyncCursor | undefined {
    return this.read<SyncCursor>("SELECT value AS json FROM meta WHERE key = ?", [scopedMetaKey(this.activeScope(), "cursor")])[0];
  }

  /**
   * How far the phone got on pods that lacked something it has, and since when it has had to (ms). `cursor` stays where it
   * was meanwhile: see `ChatSync`.
   */
  ahead(): Ahead | undefined {
    return this.read<Ahead>("SELECT value AS json FROM meta WHERE key = ?", [scopedMetaKey(this.activeScope(), "ahead")])[0];
  }

  /** Forgets `ahead`, and with it whatever the phone holds beyond `behind`, so that it comes again. */
  settle(behind: SyncCursor): void {
    const scope = this.activeScope();
    const cursor = Object.fromEntries(Object.entries(this.cursor() ?? {}).map(([podId, seq]) => [podId, Math.min(seq, behind[podId] ?? seq)]));
    this.write((sql) => sql.tx(() => {
      sql.run("DELETE FROM meta WHERE key = ?", [scopedMetaKey(scope, "ahead")]);
      setMeta(sql, scope, "cursor", cursor);
    }));
  }

  /**
   * Stores rows and, with them, how far they bring the phone. `replace` first drops every chat. `behind`: the rows come
   * from a pod that lacks something the phone has, so a thread it last saw earlier than the phone did is not taken.
   */
  save(rows: ChatRows, { cursor, ahead, replace, behind }: { cursor?: SyncCursor; ahead?: Ahead; replace?: boolean; behind?: boolean } = {}): void {
    const scope = this.activeScope();
    this.write((sql) => sql.tx(() => {
      if (replace) dropChats(sql, scope);
      for (const thread of rows.threads ?? []) {
        sql.run(
          `INSERT INTO threads (id, mesh_key, status, unread, updated_at, json) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET mesh_key = excluded.mesh_key, status = excluded.status, unread = excluded.unread, updated_at = excluded.updated_at, json = excluded.json
           ${behind ? "WHERE excluded.updated_at >= threads.updated_at" : ""}`,
          [thread.id, scope, thread.status, thread.unreadCount, thread.updatedAt, JSON.stringify(thread)],
        );
      }
      for (const message of rows.messages ?? []) {
        const kept = { ...message, toolCalls: message.toolCalls.map((call) => previewToolCall(call, TOOL_PREVIEW_REQUEST_CHARS)) };
        sql.run("INSERT OR REPLACE INTO messages (id, mesh_key, thread_id, created_at, json) VALUES (?, ?, ?, ?, ?)",
          [message.id, scope, message.threadId, message.createdAt, JSON.stringify(kept)]);
      }
      for (const run of rows.runs ?? []) {
        sql.run("INSERT OR REPLACE INTO runs (id, mesh_key, thread_id, json) VALUES (?, ?, ?, ?)", [run.id, scope, run.threadId, JSON.stringify(run)]);
      }
      if (cursor) setMeta(sql, scope, "cursor", cursor);
      if (ahead) setMeta(sql, scope, "ahead", ahead);
    }));
  }

  /**
   * Stores the newest page of a chat. From then on changes keep its history without gaps. False when there is no room for
   * it: the chat can be shown all the same.
   */
  savePage(threadId: ThreadId, messages: readonly ThreadMessage[]): boolean {
    try {
      this.save({ messages });
      this.write((sql) => sql.run("UPDATE threads SET paged = 1 WHERE id = ? AND mesh_key = ?", [threadId, this.activeScope()]));
      return true;
    } catch (error) {
      console.warn("Helm could not keep a chat on this phone:", reason(error));
      return false;
    }
  }

  /** Stores runs for a chat. False when there is no room: the chat still shows them in memory. */
  saveRuns(runs: readonly AgentRun[]): boolean {
    if (!runs.length) return true;
    try {
      this.save({ runs });
      return true;
    } catch (error) {
      console.warn("Helm could not keep runs on this phone:", reason(error));
      return false;
    }
  }

  /** Stores inline UIs for a chat. False when there is no room: the chat still shows them in memory. */
  saveUis(uis: readonly ChatUi[]): boolean {
    if (!uis.length) return true;
    const scope = this.activeScope();
    try {
      this.write((sql) => sql.tx(() => {
        for (const ui of uis) {
          sql.run("INSERT OR REPLACE INTO chat_uis (id, mesh_key, thread_id, created_at, json) VALUES (?, ?, ?, ?, ?)",
            [ui.id, scope, ui.threadId, ui.createdAt, JSON.stringify(ui)]);
        }
      }));
      return true;
    } catch (error) {
      console.warn("Helm could not keep inline UIs on this phone:", reason(error));
      return false;
    }
  }

  /** Inline UIs cached for a chat, oldest first. */
  uis(threadId: string): ChatUi[] {
    return this.read<ChatUi>("SELECT json FROM chat_uis WHERE thread_id = ? AND mesh_key = ? ORDER BY created_at ASC, id ASC", [threadId, this.activeScope()]);
  }

  /** Newest first, like `threads.list`. */
  threads(status: ThreadStatus, limit: number): Thread[] {
    return this.read<Thread>("SELECT json FROM threads WHERE status = ? AND mesh_key = ? ORDER BY updated_at DESC, id DESC LIMIT ?", [status, this.activeScope(), limit]);
  }

  thread(id: string): Thread | undefined {
    return this.read<Thread>("SELECT json FROM threads WHERE id = ? AND mesh_key = ?", [id, this.activeScope()])[0];
  }

  /** Newest first, like `threads.messages`. */
  messages(threadId: string, limit = SHOWN): ThreadMessage[] {
    return this.read<ThreadMessage>("SELECT json FROM messages WHERE thread_id = ? AND mesh_key = ? ORDER BY created_at DESC, id DESC LIMIT ?", [threadId, this.activeScope(), limit]);
  }

  /**
   * Oldest first (chronological), containing the newest `limit` cached messages for `threadId`.
   * Reads synchronously in feed order so opening a chat paints the bottom immediately.
   */
  messagesChronological(threadId: string, limit = SHOWN): ThreadMessage[] {
    return this.messages(threadId, limit).reverse();
  }

  /** Synchronous cached snapshot for opening one chat (both message orders, runs, inline UIs, thread). */
  openSnapshot(threadId: string, limit = SHOWN) {
    const messages = this.messages(threadId, limit);
    return {
      thread: this.thread(threadId),
      messages,
      messagesChronological: [...messages].reverse(),
      runs: this.threadRuns(threadId, limit),
      uis: this.uis(threadId),
    };
  }

  /** Newest first, like `runs.list`. */
  threadRuns(threadId: string, limit = SHOWN): AgentRun[] {
    return this.read<AgentRun>("SELECT json FROM runs WHERE thread_id = ? AND mesh_key = ? ORDER BY id DESC LIMIT ?", [threadId, this.activeScope(), limit]);
  }

  run(threadId: string): AgentRun | undefined {
    let last: AgentRun | undefined;
    for (const run of this.read<AgentRun>("SELECT json FROM runs WHERE thread_id = ? AND mesh_key = ?", [threadId, this.activeScope()])) {
      if (isLastRun(last, run)) last = run;
    }
    return last;
  }

  runs(): AgentRun[] {
    const byThread = new Map<string, AgentRun>();
    for (const run of this.read<AgentRun>("SELECT json FROM runs WHERE mesh_key = ?", [this.activeScope()])) {
      if (isLastRun(byThread.get(run.threadId), run)) byThread.set(run.threadId, run);
    }
    return [...byThread.values()];
  }

  /** Active chats whose messages are not here yet: every unread one, then the `recent` newest. */
  unpaged(recent: number): ThreadId[] {
    const scope = this.activeScope();
    return this.read<Thread>(
      `SELECT json FROM threads WHERE paged = 0 AND status = 'active' AND mesh_key = ? AND (unread > 0
         OR id IN (SELECT id FROM threads WHERE status = 'active' AND mesh_key = ? ORDER BY updated_at DESC, id DESC LIMIT ?))
       ORDER BY unread > 0 DESC, updated_at DESC`, [scope, scope, recent]).map((thread) => thread.id);
  }

  /** Forgets cached inline UIs (which may hold company app snapshots) without wiping personal chats. */
  clearUis(scope?: string): void {
    if (scope !== undefined) {
      this.write((sql) => sql.run("DELETE FROM chat_uis WHERE mesh_key = ? OR mesh_key = ''", [scope]));
    } else {
      this.write((sql) => sql.run("DELETE FROM chat_uis", []));
    }
  }

  /** Forgets cached chats (for `scope` when given, else every chat across all scopes). */
  clear(scope?: string): void {
    this.write((sql) => sql.tx(() => dropChats(sql, scope)));
  }

  /* Unsent messages (see `ChatOutbox`), oldest first. */

  outbox(): OutboxEntry[] {
    const kept = this.read<OutboxEntry>("SELECT json FROM outbox ORDER BY id", [], "unsent");
    return this.sql.unsent === NO_SQL ? this.rescued : kept;
  }

  putOutbox(entry: OutboxEntry): void {
    this.write((sql) => putUnsent(sql, entry), "unsent");
  }

  removeOutbox(id: string): void {
    this.write((sql) => sql.run("DELETE FROM outbox WHERE id = ?", [id]), "unsent");
  }

  /** Deletes unsent outbox rows (for `meshKey` when given, else all outbox rows) on sign-out / disconnect. */
  clearOutbox(meshKey?: string): void {
    if (meshKey === undefined) {
      this.rescued = [];
      this.write((sql) => sql.run("DELETE FROM outbox", []), "unsent");
      return;
    }
    this.rescued = this.rescued.filter((entry) => entry.meshKey && entry.meshKey !== meshKey);
    const all = this.outbox();
    const doomed = all.filter((entry) => !entry.meshKey || entry.meshKey === meshKey);
    if (!doomed.length) return;
    this.write((sql) => sql.tx(() => {
      for (const entry of doomed) sql.run("DELETE FROM outbox WHERE id = ?", [entry.id]);
    }), "unsent");
  }
}

function scopedMetaKey(scope: string, key: "cursor" | "ahead"): string {
  return scope ? `${scope}\u0000${key}` : key;
}

function putUnsent(sql: Sql, entry: OutboxEntry) {
  sql.run("INSERT OR REPLACE INTO outbox (id, json) VALUES (?, ?)", [entry.id, JSON.stringify(entry)]);
}

/** The unsent messages in a damaged file, except those on the damaged pages: it is read from both ends, up to these. */
function readableUnsent(sql: Sql): OutboxEntry[] {
  const found = new Map<string, OutboxEntry>();
  for (const [after, order, start] of [[">", "ASC", -1], ["<", "DESC", Number.MAX_SAFE_INTEGER]] as const) {
    try {
      for (let at: number = start; ;) {
        const row = sql.all<{ at: number; json: string }>(`SELECT rowid AS at, json FROM outbox NOT INDEXED WHERE rowid ${after} ? ORDER BY rowid ${order} LIMIT 1`, [at])[0];
        if (!row) break;
        at = row.at;
        try {
          const entry = JSON.parse(row.json) as OutboxEntry;
          found.set(entry.id, entry);
        } catch { /* this row only */ }
      }
    } catch { /* the damage begins here */ }
  }
  return [...found.values()].sort((a, b) => a.id < b.id ? -1 : 1);
}

function setMeta(sql: Sql, scope: string, key: "cursor" | "ahead", value: SyncCursor | Ahead) {
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [scopedMetaKey(scope, key), JSON.stringify(value)]);
}

function dropChats(sql: Sql, scope?: string) {
  if (scope !== undefined) {
    for (const table of ["threads", "messages", "runs", "chat_uis"]) {
      sql.run(`DELETE FROM ${table} WHERE mesh_key = ? OR mesh_key = ''`, [scope]);
    }
    sql.run("DELETE FROM meta WHERE key IN (?, ?, 'cursor', 'ahead')", [scopedMetaKey(scope, "cursor"), scopedMetaKey(scope, "ahead")]);
    return;
  }
  for (const table of ["threads", "messages", "runs", "chat_uis", "meta"]) sql.run(`DELETE FROM ${table}`, []);
}

/** Whether `run` is what a chat shows as its last run, given the one it shows now. Run ids sort by when they were made. */
function isLastRun(shown: AgentRun | undefined, run: AgentRun): boolean {
  if (!shown || shown.id === run.id) return true;
  const active = !isTerminalRunStatus(shown.status);
  return active === !isTerminalRunStatus(run.status) ? run.id > shown.id : !active;
}
