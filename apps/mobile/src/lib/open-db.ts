import { File } from "expo-file-system";
import { defaultDatabaseDirectory, openDatabaseSync, type SQLiteBindValue } from "expo-sqlite";
import { isDamage, type Sql } from "./chat-store";

const NAME = "helm-chats.db";
/** Where the last damaged file goes. It is there for whoever wants to look what happened; Helm doesn't read it again. */
const DAMAGED = "helm-chats-damaged.db";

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
  const db = openDatabaseSync(NAME);
  try {
    // The first read of the file, so a damaged one fails here.
    db.execSync("PRAGMA journal_mode = WAL");
  } catch (error) {
    db.closeSync();
    throw error;
  }
  return {
    exec: (sql) => db.execSync(sql),
    run: (sql, params) => { db.runSync(sql, params as SQLiteBindValue[]); },
    all: <T>(sql: string, params: readonly (string | number | null)[] = []) => db.getAllSync<T>(sql, params as SQLiteBindValue[]),
    tx: (task) => db.withTransactionSync(task),
    startOver: () => {
      db.closeSync();
      setAside();
      return open();
    },
  };
}

/** With what SQLite keeps beside the file, which it would otherwise take for the new one's. */
function setAside() {
  for (const suffix of ["", "-wal", "-shm"]) {
    const [file, aside] = [NAME, DAMAGED].map((name) => new File(`file://${defaultDatabaseDirectory}/${name}${suffix}`)) as [File, File];
    if (aside.exists) aside.delete();
    if (file.exists) file.move(aside);
  }
}
