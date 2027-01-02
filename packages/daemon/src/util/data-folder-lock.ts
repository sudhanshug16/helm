import { Database } from "bun:sqlite";
import { join } from "node:path";

/** Another Helm already works with the data folder that this one was given. */
export class DataFolderInUseError extends Error {
  constructor(readonly dataDir: string) {
    super(`Helm is already running with the data in ${dataDir}. Close it first, or give this one its own folder with HELM_DATA_DIR.`);
    this.name = "DataFolderInUseError";
  }
}

/** A helmd that is being replaced needs a moment to finish. */
const WAIT_MS = 10_000;

/**
 * One helmd per data folder. Taken before the database is opened: a second helmd would otherwise migrate the data of a
 * running one and notice only afterwards that its port is taken. SQLite holds the lock, because the system frees it
 * when the process dies, in whatever way, on macOS, Linux and Windows alike.
 */
export function lockDataFolder(dataDir: string, waitMs = WAIT_MS): { release(): void } {
  const db = new Database(join(dataDir, "helmd.lock"), { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.round(waitMs))}`);
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY")) throw new DataFolderInUseError(dataDir);
    throw error;
  }
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      db.exec("ROLLBACK");
      db.close();
    },
  };
}
