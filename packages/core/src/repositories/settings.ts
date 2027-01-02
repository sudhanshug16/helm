import { decodeHlc, type Hlc } from "@helm/protocol";
import { settingEntityId } from "../oplog/sync";
import { parseJson, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

/** Keys with this prefix stay on this pod (identity, local preferences) and are never replicated. */
export const LOCAL_SETTING_PREFIX = "local.";

/** JSON key/value settings. Replicated through the op log unless the key starts with `local.`. */
export class SettingsRepository {
  constructor(private readonly ctx: CoreContext) {}

  get<T>(key: string, fallback: T): T {
    const row = this.ctx.db.get<{ value_json: string }>("SELECT value_json FROM settings WHERE key = ?", key);
    return row ? parseJson<T>(row.value_json, fallback) : fallback;
  }

  /**
   * The `podId` that authored the current replicated value of `key` (from `sync_entity_state`'s LWW clock),
   * or `undefined` when missing, local-only, or unverified.
   */
  authorOf(key: string): string | undefined {
    const row = this.ctx.db.get<{ clocks_json: string }>(
      "SELECT clocks_json FROM sync_entity_state WHERE tbl = 'settings' AND entity_id = ? AND deleted_hlc IS NULL",
      settingEntityId(key),
    );
    if (!row) return undefined;
    try {
      const clocks = JSON.parse(row.clocks_json) as Record<string, string>;
      const clock = clocks.value_json ?? clocks.key;
      return clock ? decodeHlc(clock as Hlc).podId : undefined;
    } catch {
      return undefined;
    }
  }

  set<T>(key: string, value: T): T {
    const now = nowOf(this.ctx);
    if (key.startsWith(LOCAL_SETTING_PREFIX)) {
      this.ctx.db.run(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        key,
        toJson(value),
        now,
      );
    } else {
      this.ctx.oplog.commit("settings", settingEntityId(key), "upsert", { key, value_json: toJson(value), updated_at: now });
    }
    return value;
  }

  list(prefix = ""): Record<string, unknown> {
    const rows = this.ctx.db.all<{ key: string; value_json: string }>(
      "SELECT key, value_json FROM settings WHERE key LIKE ? ESCAPE '\\' ORDER BY key",
      `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
    );
    return Object.fromEntries(rows.map((r) => [r.key, parseJson(r.value_json, null)]));
  }
}

/** Non-replicated scalar bookkeeping (`local_meta`). */
export function getLocalMeta(ctx: Pick<CoreContext, "db">, key: string): string | undefined {
  return ctx.db.get<{ value: string }>("SELECT value FROM local_meta WHERE key = ?", key)?.value;
}

export function setLocalMeta(ctx: Pick<CoreContext, "db">, key: string, value: string): void {
  ctx.db.run(
    "INSERT INTO local_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
}
