import { openDatabaseSync, type SQLiteBindValue } from "expo-sqlite";
import type { Sql } from "./chat-store";

/** The phone's own database file. The app still works when it cannot be opened, but then keeps nothing. */
export function openDb(): Sql | undefined {
  try {
    const db = openDatabaseSync("helm-chats.db");
    // The first read of the file, so a damaged one fails here.
    db.execSync("PRAGMA journal_mode = WAL");
    return {
      exec: (sql) => db.execSync(sql),
      run: (sql, params) => { db.runSync(sql, params as SQLiteBindValue[]); },
      all: <T>(sql: string, params: readonly (string | number | null)[] = []) => db.getAllSync<T>(sql, params as SQLiteBindValue[]),
      tx: (task) => db.withTransactionSync(task),
    };
  } catch (error) {
    console.warn("Helm chats are not kept on this phone:", error instanceof Error ? error.message : error);
    return undefined;
  }
}
