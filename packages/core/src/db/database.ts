import { Database, type SQLQueryBindings } from "bun:sqlite";
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from "./schema";

export type SqlParam = SQLQueryBindings;

export interface OpenDatabaseOptions {
  /** File path, or `":memory:"` (default) for an ephemeral database. */
  path?: string;
  readonly?: boolean;
}

/**
 * Thin wrapper over `bun:sqlite` that applies Helm's pragmas and migrations
 * and offers typed query helpers. All methods are synchronous.
 */
export class HelmDatabase {
  readonly raw: Database;
  readonly path: string;

  constructor(opts: OpenDatabaseOptions = {}) {
    this.path = opts.path ?? ":memory:";
    this.raw = opts.readonly
      ? new Database(this.path, { readonly: true, strict: true })
      : new Database(this.path, { create: true, strict: true });
    if (!opts.readonly) {
      // WAL is unavailable for in-memory DBs; SQLite silently keeps "memory" there.
      this.raw.exec("PRAGMA journal_mode = WAL");
      this.raw.exec("PRAGMA synchronous = NORMAL");
    }
    this.raw.exec("PRAGMA foreign_keys = ON");
    this.raw.exec("PRAGMA busy_timeout = 5000");
    if (!opts.readonly) this.migrate();
  }

  /** Apply all pending migrations inside one transaction each. Idempotent. */
  migrate(): number {
    const current = (this.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    for (const m of MIGRATIONS) {
      if (m.version <= current) continue;
      this.raw.transaction(() => {
        this.raw.exec(m.sql);
        this.raw.exec(`PRAGMA user_version = ${m.version}`);
      })();
    }
    return LATEST_SCHEMA_VERSION;
  }

  get schemaVersion(): number {
    return (this.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  all<T>(sql: string, ...params: SqlParam[]): T[] {
    return this.raw.query(sql).all(...params) as T[];
  }

  /** Read rows one at a time until `visit` returns false, so later rows are never loaded. */
  scan<T>(sql: string, params: SqlParam[], visit: (row: T) => boolean): void {
    const stmt = this.raw.prepare(sql);
    try {
      for (const row of stmt.iterate(...params)) if (!visit(row as T)) return;
    } finally {
      // A half-read statement stays open and blocks WAL checkpoints.
      stmt.finalize();
    }
  }

  get<T>(sql: string, ...params: SqlParam[]): T | undefined {
    return (this.raw.query(sql).get(...params) as T | null) ?? undefined;
  }

  run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid: number | bigint } {
    return this.raw.query(sql).run(...params);
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /**
   * Run `fn` in a transaction (nested calls become savepoints). bun:sqlite is
   * synchronous, so a transaction is also an atomic read-check-write section.
   */
  tx<T>(fn: () => T): T {
    return this.raw.transaction(fn)();
  }

  close(): void {
    this.raw.close();
  }
}

export function openDatabase(opts: OpenDatabaseOptions = {}): HelmDatabase {
  return new HelmDatabase(opts);
}
