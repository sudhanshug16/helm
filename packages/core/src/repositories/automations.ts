import {
  cleanName,
  emptyAutomationRunTelemetry,
  type AutomationLogEntry,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationRunTelemetry,
  type AutomationTriggerKind,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import { badRequest } from "../util/errors";
import { parseJson, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface AutomationRunRow {
  run_id: string;
  automation_id: string;
  automation_name: string;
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

export interface AutomationRunListQuery {
  automationId?: string;
  status?: AutomationRunStatus;
  /** Only runs that started at or after this ISO timestamp. */
  since?: string;
  limit?: number;
}

/** Recent-health rollup for one automation (feeds `AutomationSummary`). */
export interface AutomationRunHealth {
  lastRunAt: string | null;
  lastRunStatus: AutomationRunStatus | null;
  /** N+1 warnings across the most recent runs. */
  recentNPlusOneCount: number;
  /** `error` / `budget_exceeded` runs among the most recent runs. */
  recentErrorCount: number;
}

const MAX_LIST_LIMIT = 500;

function rowToRun(r: AutomationRunRow): AutomationRunRecord {
  const run: AutomationRunRecord = {
    runId: r.run_id,
    automationId: r.automation_id,
    automationName: r.automation_name,
    triggerKind: r.trigger_kind as AutomationTriggerKind,
    triggerEventId: r.trigger_event_id,
    status: r.status as AutomationRunStatus,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    durationMs: r.duration_ms,
    logs: parseJson<AutomationLogEntry[]>(r.logs_json, []),
    telemetry: { ...emptyAutomationRunTelemetry(), ...parseJson<Partial<AutomationRunTelemetry>>(r.telemetry_json, {}) },
    error: r.error,
  };
  if (r.result_json !== null) run.resultJson = parseJson<unknown>(r.result_json, null);
  return run;
}

/** Pod-local history of Deterministic Automation runs (`automation_runs`). Not replicated. */
export class AutomationRunsRepository {
  constructor(private readonly ctx: CoreContext) {}

  /** Insert or replace a run record (idempotent by `runId`). */
  record(run: AutomationRunRecord): AutomationRunRecord {
    this.ctx.db.run(
      `INSERT OR REPLACE INTO automation_runs
         (run_id, automation_id, automation_name, trigger_kind, trigger_event_id, status, started_at, finished_at,
          duration_ms, result_json, logs_json, telemetry_json, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.runId,
      run.automationId,
      cleanName(run.automationName, 120),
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
    return this.get(run.runId) as AutomationRunRecord;
  }

  get(runId: string): AutomationRunRecord | undefined {
    const row = this.ctx.db.get<AutomationRunRow>("SELECT * FROM automation_runs WHERE run_id = ?", runId);
    return row ? rowToRun(row) : undefined;
  }

  /** Newest first. */
  list(q: AutomationRunListQuery = {}): AutomationRunRecord[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.automationId) {
      where.push("automation_id = ?");
      params.push(q.automationId);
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
    const sql = `SELECT * FROM automation_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                 ORDER BY started_at DESC, run_id DESC LIMIT ?`;
    return this.ctx.db.all<AutomationRunRow>(sql, ...params, limit).map(rowToRun);
  }

  /** Health over the latest `recent` runs of one automation. */
  health(automationId: string, recent = 20): AutomationRunHealth {
    const last = this.ctx.db.get<{ started_at: string; status: string }>(
      "SELECT started_at, status FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC, run_id DESC LIMIT 1",
      automationId,
    );
    const agg = this.ctx.db.get<{ errors: number | null; n1: number | null }>(
      `SELECT SUM(CASE WHEN status IN ('error', 'budget_exceeded') THEN 1 ELSE 0 END) AS errors,
              SUM(COALESCE(json_array_length(telemetry_json, '$.nPlusOneWarnings'), 0)) AS n1
       FROM (SELECT status, telemetry_json FROM automation_runs WHERE automation_id = ?
             ORDER BY started_at DESC, run_id DESC LIMIT ?)`,
      automationId,
      Math.max(1, recent),
    );
    return {
      lastRunAt: last?.started_at ?? null,
      lastRunStatus: (last?.status as AutomationRunStatus | undefined) ?? null,
      recentNPlusOneCount: agg?.n1 ?? 0,
      recentErrorCount: agg?.errors ?? 0,
    };
  }

  /** Delete runs that started before `beforeIso`; returns the number removed. */
  pruneBefore(beforeIso: string): number {
    return this.ctx.db.run("DELETE FROM automation_runs WHERE started_at < ?", beforeIso).changes;
  }

  /**
   * Retention: delete runs that started before `beforeIso`, but always keep each automation's
   * newest `keepLatest`, so rarely-run automations never lose their history or health.
   */
  pruneOld(beforeIso: string, keepLatest: number): number {
    const { db } = this.ctx;
    return db.tx(() => {
      let removed = 0;
      // Only automations with a run past the cutoff. `+` keeps SQLite on the `started_at` index: a plain DISTINCT walks every run.
      const due = db.all<{ id: string }>("SELECT DISTINCT +automation_id AS id FROM automation_runs WHERE started_at < ?", beforeIso);
      for (const { id } of due) {
        const newestExtra = db.get<{ started_at: string; run_id: string }>(
          "SELECT started_at, run_id FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC, run_id DESC LIMIT 1 OFFSET ?",
          id,
          keepLatest,
        );
        if (!newestExtra) continue;
        removed += db.run(
          "DELETE FROM automation_runs WHERE automation_id = ? AND started_at < ? AND (started_at, run_id) <= (?, ?)",
          id,
          beforeIso,
          newestExtra.started_at,
          newestExtra.run_id,
        ).changes;
      }
      return removed;
    });
  }

  /** Delete every run of an automation (e.g. when the automation is deleted). */
  deleteForAutomation(automationId: string): number {
    return this.ctx.db.run("DELETE FROM automation_runs WHERE automation_id = ?", automationId).changes;
  }
}

/** Largest serialized value an automation may persist under one key. */
export const AUTOMATION_KV_MAX_VALUE_BYTES = 1_000_000;

/** Pod-local, per-automation JSON key/value state (`automation_kv`) exposed to automations as `ctx.kv`. Not replicated. */
export class AutomationKvRepository {
  constructor(private readonly ctx: CoreContext) {}

  get<T>(automationId: string, key: string): T | undefined;
  get<T>(automationId: string, key: string, fallback: T): T;
  get<T>(automationId: string, key: string, fallback?: T): T | undefined {
    const row = this.ctx.db.get<{ value_json: string }>(
      "SELECT value_json FROM automation_kv WHERE automation_id = ? AND key = ?",
      automationId,
      key,
    );
    return row ? parseJson<T | undefined>(row.value_json, fallback) : fallback;
  }

  set<T>(automationId: string, key: string, value: T): T {
    if (!key) throw badRequest("automation kv key must be non-empty");
    if (value === undefined) throw badRequest("automation kv value must not be undefined; use delete()");
    const json = toJson(value);
    if (Buffer.byteLength(json, "utf8") > AUTOMATION_KV_MAX_VALUE_BYTES) {
      throw badRequest(`automation kv value for ${automationId}/${key} exceeds ${AUTOMATION_KV_MAX_VALUE_BYTES} bytes`);
    }
    this.ctx.db.run(
      `INSERT INTO automation_kv (automation_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(automation_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      automationId,
      key,
      json,
      nowOf(this.ctx),
    );
    return value;
  }

  delete(automationId: string, key: string): boolean {
    return this.ctx.db.run("DELETE FROM automation_kv WHERE automation_id = ? AND key = ?", automationId, key).changes > 0;
  }

  /** All keys of one automation, optionally filtered by key prefix. */
  list(automationId: string, prefix = ""): Record<string, unknown> {
    const rows = this.ctx.db.all<{ key: string; value_json: string }>(
      "SELECT key, value_json FROM automation_kv WHERE automation_id = ? AND key LIKE ? ESCAPE '\\' ORDER BY key",
      automationId,
      `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
    );
    return Object.fromEntries(rows.map((r) => [r.key, parseJson<unknown>(r.value_json, null)]));
  }

  /** Remove all state of one automation; returns the number of keys removed. */
  clear(automationId: string): number {
    return this.ctx.db.run("DELETE FROM automation_kv WHERE automation_id = ?", automationId).changes;
  }
}
