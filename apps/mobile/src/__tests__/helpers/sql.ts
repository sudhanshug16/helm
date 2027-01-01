import { Database } from "bun:sqlite";
import type { Sql } from "../../lib/chat-store";

/** The phone's database on Bun's SQLite. Pass a path to open the same file twice, as a restarted app does. */
export function openSql(path = ":memory:"): Sql & { close(): void } {
  const db = new Database(path);
  return {
    exec: (sql) => { db.exec(sql); },
    run: (sql, params) => { db.query(sql).run(...params); },
    all: <T>(sql: string, params: readonly (string | number | null)[] = []) => db.query(sql).all(...params) as T[],
    tx: (task) => db.transaction(task)(),
    close: () => db.close(),
  };
}
