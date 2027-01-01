import { File } from "expo-file-system";
import { defaultDatabaseDirectory, openDatabaseSync, type SQLiteBindValue, type SQLiteDatabase } from "expo-sqlite";
import { isDamage, type Sql } from "./chat-store";

const NAME = "helm-chats.db";
/** Where the last damaged file goes. It is there for whoever wants to look what happened; Helm doesn't read it again. */
const DAMAGED = "helm-chats-damaged.db";
/** Becomes the phone's file once it has the unsent messages of a damaged one. */
const NEW = "helm-chats-new.db";

/** The phone's own database file. The app still works when it cannot be opened, but then keeps nothing. */
export function openDb(): Sql | undefined {
  try {
    try {
      return open();
    } catch (error) {
      if (!isDamage(error)) throw error;
      console.warn("Helm's chats on this phone could not be read and are downloaded again:", error);
      setAside();
      return open();
    }
  } catch (error) {
    console.warn("Helm chats are not kept on this phone:", error instanceof Error ? error.message : error);
    return undefined;
  }
}

function open(): Sql {
  // The app was ended between the two moves in `startOver`.
  if (!fileOf(NAME).exists && fileOf(NEW).exists) move(NEW, NAME);
  const db = openDatabaseSync(NAME);
  try {
    // The first read of the file, so a damaged one fails here.
    db.execSync("PRAGMA journal_mode = WAL");
  } catch (error) {
    db.closeSync();
    throw error;
  }
  return {
    ...calls(db),
    startOver: (fill) => {
      // Makes room too, for a phone that is full.
      remove(DAMAGED);
      remove(NEW);
      // Not in WAL mode, so that once it is closed all of it is in the one file that is moved.
      const fresh = openDatabaseSync(NEW);
      try {
        fill(calls(fresh));
        fresh.closeSync();
      } catch (error) {
        try { fresh.closeSync(); } catch { /* it was closed */ }
        remove(NEW);
        throw error;
      }
      db.closeSync();
      setAside();
      return open();
    },
  };
}

const calls = (db: SQLiteDatabase): Sql => ({
  exec: (sql) => db.execSync(sql),
  run: (sql, params) => { db.runSync(sql, params as SQLiteBindValue[]); },
  all: <T>(sql: string, params: readonly (string | number | null)[] = []) => db.getAllSync<T>(sql, params as SQLiteBindValue[]),
  tx: (task) => db.withTransactionSync(task),
});

const setAside = () => move(NAME, DAMAGED);

/** A database, and what SQLite keeps beside it, which it would otherwise take for another file's. */
const PARTS = ["", "-wal", "-shm", "-journal"];
const fileOf = (name: string) => new File(`file://${defaultDatabaseDirectory}/${name}`);

function remove(name: string) {
  for (const part of PARTS) {
    const file = fileOf(name + part);
    if (file.exists) file.delete();
  }
}

/** In place of whatever is there. */
function move(from: string, to: string) {
  remove(to);
  for (const part of PARTS) {
    const file = fileOf(from + part);
    if (file.exists) file.move(fileOf(to + part));
  }
}
