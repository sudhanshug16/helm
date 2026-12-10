import {
  emptyMacroRunTelemetry,
  type MacroLogEntry,
  type MacroRunRecord,
  type MacroRunStatus,
  type MacroRunTelemetry,
  type MacroTriggerKind,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import { badRequest } from "../util/errors";
import { parseJson, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface MacroRunRow {
  run_id: string;
  macro_id: string;
  macro_name: string;
  trigger_kind: string;
  trigger_event_id: string | null;
  status: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  result_json: string | null;
  logs_json: string;
  telemetry_json: string;
  error: string | null;
}

export interface MacroRunListQuery {
  macroId?: string;
  status?: MacroRunStatus;
  /** Only runs that started at or after this ISO timestamp. */
  since?: string;
  limit?: number;
}

/** Recent-health rollup for one macro (feeds `MacroSummary`). */
export interface MacroRunHealth {
  lastRunAt: string | null;
  lastRunStatus: MacroRunStatus | null;
  /** N+1 warnings across the most recent runs. */
  recentNPlusOneCount: number;
  /** `error` / `budget_exceeded` runs among the most recent runs. */
  recentErrorCount: number;
}

const MAX_LIST_LIMIT = 500;

function rowToRun(r: MacroRunRow): MacroRunRecord {
  const run: MacroRunRecord = {
    runId: r.run_id,
    macroId: r.macro_id,
    macroName: r.macro_name,
    triggerKind: r.trigger_kind as MacroTriggerKind,
    triggerEventId: r.trigger_event_id,
    status: r.status as MacroRunStatus,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    durationMs: r.duration_ms,
    logs: parseJson<MacroLogEntry[]>(r.logs_json, []),
    telemetry: { ...emptyMacroRunTelemetry(), ...parseJson<Partial<MacroRunTelemetry>>(r.telemetry_json, {}) },
    error: r.error,
  };
  if (r.result_json !== null) run.resultJson = parseJson<unknown>(r.result_json, null);
  return run;
}

/** Pod-local history of Deterministic Macro runs (`macro_runs`). Not replicated. */
export class MacroRunsRepository {
  constructor(private readonly ctx: CoreContext) {}

  /** Insert or replace a run record (idempotent by `runId`). */
  record(run: MacroRunRecord): MacroRunRecord {
    this.ctx.db.run(
      `INSERT OR REPLACE INTO macro_runs
         (run_id, macro_id, macro_name, trigger_kind, trigger_event_id, status, started_at, finished_at,
          duration_ms, result_json, logs_json, telemetry_json, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.runId,
      run.macroId,
      run.macroName,
      run.triggerKind,
      run.triggerEventId ?? null,
      run.status,
      run.startedAt,
      run.finishedAt,
      Math.max(0, Math.round(run.durationMs)),
      run.resultJson === undefined ? null : toJson(run.resultJson),
      toJson(run.logs),
      toJson(run.telemetry),
      run.error ?? null,
    );
    return this.get(run.runId) as MacroRunRecord;
  }

  get(runId: string): MacroRunRecord | undefined {
    const row = this.ctx.db.get<MacroRunRow>("SELECT * FROM macro_runs WHERE run_id = ?", runId);
    return row ? rowToRun(row) : undefined;
  }

  /** Newest first. */
  list(q: MacroRunListQuery = {}): MacroRunRecord[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.macroId) {
      where.push("macro_id = ?");
      params.push(q.macroId);
    }
    if (q.status) {
      where.push("status = ?");
      params.push(q.status);
    }
    if (q.since) {
      where.push("started_at >= ?");
      params.push(q.since);
    }
    const limit = Math.min(Math.max(1, q.limit ?? 50), MAX_LIST_LIMIT);
    const sql = `SELECT * FROM macro_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                 ORDER BY started_at DESC, run_id DESC LIMIT ?`;
    return this.ctx.db.all<MacroRunRow>(sql, ...params, limit).map(rowToRun);
  }

  /** Health over the latest `recent` runs of one macro. */
  health(macroId: string, recent = 20): MacroRunHealth {
    const last = this.ctx.db.get<{ started_at: string; status: string }>(
      "SELECT started_at, status FROM macro_runs WHERE macro_id = ? ORDER BY started_at DESC, run_id DESC LIMIT 1",
      macroId,
    );
    const agg = this.ctx.db.get<{ errors: number | null; n1: number | null }>(
      `SELECT SUM(CASE WHEN status IN ('error', 'budget_exceeded') THEN 1 ELSE 0 END) AS errors,
              SUM(COALESCE(json_array_length(telemetry_json, '$.nPlusOneWarnings'), 0)) AS n1
       FROM (SELECT status, telemetry_json FROM macro_runs WHERE macro_id = ?
             ORDER BY started_at DESC, run_id DESC LIMIT ?)`,
      macroId,
      Math.max(1, recent),
    );
    return {
      lastRunAt: last?.started_at ?? null,
      lastRunStatus: (last?.status as MacroRunStatus | undefined) ?? null,
      recentNPlusOneCount: agg?.n1 ?? 0,
      recentErrorCount: agg?.errors ?? 0,
    };
  }

  /** Delete runs that started before `beforeIso`; returns the number removed. */
  pruneBefore(beforeIso: string): number {
    return this.ctx.db.run("DELETE FROM macro_runs WHERE started_at < ?", beforeIso).changes;
  }

  /** Delete every run of a macro (e.g. when the macro is deleted). */
  deleteForMacro(macroId: string): number {
    return this.ctx.db.run("DELETE FROM macro_runs WHERE macro_id = ?", macroId).changes;
  }
}

/** Largest serialized value a macro may persist under one key. */
export const MACRO_KV_MAX_VALUE_BYTES = 1_000_000;

/** Pod-local, per-macro JSON key/value state (`macro_kv`) exposed to macros as `ctx.kv`. Not replicated. */
export class MacroKvRepository {
  constructor(private readonly ctx: CoreContext) {}

  get<T>(macroId: string, key: string): T | undefined;
  get<T>(macroId: string, key: string, fallback: T): T;
  get<T>(macroId: string, key: string, fallback?: T): T | undefined {
    const row = this.ctx.db.get<{ value_json: string }>(
      "SELECT value_json FROM macro_kv WHERE macro_id = ? AND key = ?",
      macroId,
      key,
    );
    return row ? parseJson<T | undefined>(row.value_json, fallback) : fallback;
  }

  set<T>(macroId: string, key: string, value: T): T {
    if (!key) throw badRequest("macro kv key must be non-empty");
    if (value === undefined) throw badRequest("macro kv value must not be undefined; use delete()");
    const json = toJson(value);
    if (Buffer.byteLength(json, "utf8") > MACRO_KV_MAX_VALUE_BYTES) {
      throw badRequest(`macro kv value for ${macroId}/${key} exceeds ${MACRO_KV_MAX_VALUE_BYTES} bytes`);
    }
    this.ctx.db.run(
      `INSERT INTO macro_kv (macro_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(macro_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      macroId,
      key,
      json,
      nowOf(this.ctx),
    );
    return value;
  }

  delete(macroId: string, key: string): boolean {
    return this.ctx.db.run("DELETE FROM macro_kv WHERE macro_id = ? AND key = ?", macroId, key).changes > 0;
  }

  /** All keys of one macro, optionally filtered by key prefix. */
  list(macroId: string, prefix = ""): Record<string, unknown> {
    const rows = this.ctx.db.all<{ key: string; value_json: string }>(
      "SELECT key, value_json FROM macro_kv WHERE macro_id = ? AND key LIKE ? ESCAPE '\\' ORDER BY key",
      macroId,
      `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
    );
    return Object.fromEntries(rows.map((r) => [r.key, parseJson<unknown>(r.value_json, null)]));
  }

  /** Remove all state of one macro; returns the number of keys removed. */
  clear(macroId: string): number {
    return this.ctx.db.run("DELETE FROM macro_kv WHERE macro_id = ?", macroId).changes;
  }
}
