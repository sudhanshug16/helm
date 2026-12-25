import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAutomationRunTelemetry, IssueReportSchema, AutomationRunRecordSchema, type AutomationRunRecord } from "@helm/protocol";
import { HelmCore } from "../core";
import type { SqlParam } from "../db/database";
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from "../db/schema";
import { HelmError } from "../util/errors";
import { testClock } from "./helpers";

const cores: HelmCore[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const c of cores.splice(0)) c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const clock = testClock();
  const core = new HelmCore({ clock: clock.clock });
  cores.push(core);
  return { core, clock };
}

const run = (over: Partial<AutomationRunRecord> = {}): AutomationRunRecord => ({
  runId: "run-1",
  automationId: "pr-triage",
  automationName: "PR triage",
  triggerKind: "manual",
  triggerEventId: null,
  status: "ok",
  startedAt: "2026-12-07T12:00:00.000Z",
  finishedAt: "2026-12-07T12:00:01.000Z",
  durationMs: 1000,
  logs: [{ ts: "2026-12-07T12:00:00.500Z", level: "info", message: "fetched 3 PRs" }],
  telemetry: emptyAutomationRunTelemetry(),
  error: null,
  ...over,
});

describe("automation tables (migrations v7 + v13)", () => {
  test("a fresh database has automation and issue tables with their indexes, and no macro_id column", () => {
    const { core } = setup();
    const names = core.db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE name IN ('automation_runs','automation_kv','issue_reports','idx_automation_runs_automation','idx_automation_runs_started')")
      .map((r) => r.name)
      .sort();
    expect(names).toEqual(["automation_kv", "automation_runs", "idx_automation_runs_automation", "idx_automation_runs_started", "issue_reports"]);
    const issueColumns = core.db.all<{ name: string }>("PRAGMA table_info(issue_reports)").map((c) => c.name);
    expect(issueColumns).toContain("automation_id");
    expect(issueColumns).not.toContain("macro_id");
  });

  test("v13 renames a populated v12 database in place (runs, kv, issues, activity)", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-automations-v13-"));
    dirs.push(dir);
    const path = join(dir, "helm.sqlite");
    const raw = new Database(path);
    for (const m of MIGRATIONS.filter((m) => m.version <= 12)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 12");
    const at = "2026-12-07T12:00:00.000Z";
    raw.run(
      "INSERT INTO macro_runs (run_id, macro_id, macro_name, trigger_kind, status, started_at, finished_at, duration_ms, logs_json, telemetry_json) VALUES ('run-old', 'pr-triage', 'PR triage', 'manual', 'ok', ?, ?, 5, '[]', ?)",
      [at, at, JSON.stringify(emptyAutomationRunTelemetry())],
    );
    raw.run("INSERT INTO macro_kv (macro_id, key, value_json, updated_at) VALUES ('pr-triage', 'cursor', '42', ?)", [at]);
    raw.run(
      "INSERT INTO issue_reports (id, kind, severity, title, macro_id, created_at, updated_at) VALUES ('iss-old', 'macro_bug', 'low', 'Broken', 'pr-triage', ?, ?)",
      [at, at],
    );
    raw.run("INSERT INTO user_activity (id, ts, kind, section, title, target_key) VALUES ('act-old', ?, 'macro', 'macros', 'PR triage', 'macros:pr-triage')", [at]);
    raw.close();

    const core = new HelmCore({ path });
    cores.push(core);
    expect(core.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBe(16);
    expect(core.automationRuns.get("run-old")).toMatchObject({ automationId: "pr-triage", automationName: "PR triage", status: "ok" });
    expect(core.automationKv.get("pr-triage", "cursor")).toBe(42);
    expect(core.issues.list({ automationId: "pr-triage" }).map((i) => [i.id, i.kind])).toEqual([["iss-old", "automation_bug"]]);
    expect(core.activity.list({ kind: "app" }).map((e) => [e.id, e.section])).toEqual([["act-old", "apps"]]);
    expect(core.db.all("SELECT name FROM sqlite_master WHERE name LIKE '%macro%'")).toEqual([]);
    // Re-running migrations on an up-to-date database is a no-op.
    expect(core.db.migrate()).toBe(LATEST_SCHEMA_VERSION);
  });

  test("new tables stay pod-local (no op-log entries)", () => {
    const { core } = setup();
    const before = core.oplog.count();
    core.automationRuns.record(run());
    core.automationKv.set("pr-triage", "cursor", 1);
    core.issues.create({ kind: "helm_bug", severity: "low", title: "t", description: "", attachments: [] });
    expect(core.oplog.count()).toBe(before);
  });
});

describe("AutomationRunsRepository", () => {
  test("records and round-trips a run that validates against the protocol schema", () => {
    const { core } = setup();
    const telemetry = {
      mcpCalls: 4,
      callsByTool: { "db.get_user": 3, "gh.list_prs": 1 },
      sqlCount: 12,
      rowsReturned: 30,
      nPlusOneWarnings: [{ serverId: "db", tool: "get_user", count: 3, source: "client_loop" as const, message: "loop" }],
    };
    const saved = core.automationRuns.record(run({ resultJson: { prs: [1, 2] }, telemetry }));
    expect(AutomationRunRecordSchema.parse(saved)).toEqual(saved);
    expect(saved.resultJson).toEqual({ prs: [1, 2] });
    expect(saved.telemetry).toEqual(telemetry);
    expect(core.automationRuns.get("missing")).toBeUndefined();

    // Idempotent by runId.
    core.automationRuns.record(run({ status: "error", error: "boom" }));
    expect(core.automationRuns.list()).toHaveLength(1);
    expect(core.automationRuns.get("run-1")).toMatchObject({ status: "error", error: "boom" });
    expect(core.automationRuns.get("run-1")?.resultJson).toBeUndefined();
  });

  test("lists newest first with filters and computes health", () => {
    const { core } = setup();
    const n1 = { ...emptyAutomationRunTelemetry(), nPlusOneWarnings: [{ serverId: "db", tool: "t", count: 9, source: "server_meta" as const, message: "m" }] };
    core.automationRuns.record(run({ runId: "r1", startedAt: "2026-12-07T10:00:00.000Z", status: "ok" }));
    core.automationRuns.record(run({ runId: "r2", startedAt: "2026-12-07T11:00:00.000Z", status: "error", telemetry: n1 }));
    core.automationRuns.record(run({ runId: "r3", startedAt: "2026-12-07T12:00:00.000Z", status: "budget_exceeded", telemetry: n1 }));
    core.automationRuns.record(run({ runId: "o1", automationId: "other", startedAt: "2026-12-07T13:00:00.000Z" }));

    expect(core.automationRuns.list().map((r) => r.runId)).toEqual(["o1", "r3", "r2", "r1"]);
    expect(core.automationRuns.list({ automationId: "pr-triage", limit: 2 }).map((r) => r.runId)).toEqual(["r3", "r2"]);
    expect(core.automationRuns.list({ status: "error" }).map((r) => r.runId)).toEqual(["r2"]);
    expect(core.automationRuns.list({ since: "2026-12-07T11:30:00.000Z" }).map((r) => r.runId)).toEqual(["o1", "r3"]);

    expect(core.automationRuns.health("pr-triage")).toEqual({
      lastRunAt: "2026-12-07T12:00:00.000Z",
      lastRunStatus: "budget_exceeded",
      recentNPlusOneCount: 2,
      recentErrorCount: 2,
    });
    expect(core.automationRuns.health("pr-triage", 1)).toMatchObject({ recentNPlusOneCount: 1, recentErrorCount: 1 });
    expect(core.automationRuns.health("never-ran")).toEqual({ lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0 });

    expect(core.automationRuns.pruneBefore("2026-12-07T11:30:00.000Z")).toBe(2);
    expect(core.automationRuns.deleteForAutomation("other")).toBe(1);
    expect(core.automationRuns.list().map((r) => r.runId)).toEqual(["r3"]);
  });
});

describe("automation run retention", () => {
  test("prunes old runs but keeps each automation's newest ones", () => {
    const { core } = setup();
    for (let i = 0; i < 6; i++) core.automationRuns.record(run({ runId: `busy${i}`, automationId: "busy", startedAt: `2026-12-0${i + 1}T10:00:00.000Z` }));
    for (let i = 0; i < 2; i++) core.automationRuns.record(run({ runId: `rare${i}`, automationId: "rare", startedAt: `2026-01-0${i + 1}T10:00:00.000Z` }));

    expect(core.automationRuns.pruneOld("2026-12-05T00:00:00.000Z", 3)).toBe(3);
    expect(core.automationRuns.list().map((r) => r.runId)).toEqual(["busy5", "busy4", "busy3", "rare1", "rare0"]);
    expect(core.automationRuns.pruneOld("2026-12-05T00:00:00.000Z", 3)).toBe(0);
    // Recent runs survive even beyond the per-automation floor.
    expect(core.automationRuns.pruneOld("2026-12-05T00:00:00.000Z", 1)).toBe(2);
    expect(core.automationRuns.list().map((r) => r.runId)).toEqual(["busy5", "busy4", "rare1"]);
  });

  test("leaves the same runs as ranking every run, for random histories with tied timestamps", () => {
    const { core } = setup();
    let seed = 20261225;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const ids = () => core.db.all<{ run_id: string }>("SELECT run_id FROM automation_runs ORDER BY run_id").map((r) => r.run_id);
    let pruned = 0;
    for (let round = 0; round < 40; round++) {
      core.db.run("DELETE FROM automation_runs");
      for (let a = 0; a < 4; a++) {
        const runs = rand(14);
        const days = 1 + rand(9); // few days, many runs: most rounds have ties, some of them at the cutoff
        for (let i = 0; i < runs; i++) {
          core.automationRuns.record(run({ runId: `r${rand(1_000_000)}-${a}-${i}`, automationId: `auto${a}`, startedAt: `2026-12-0${1 + rand(days)}T10:00:00.000Z` }));
        }
      }
      const cutoff = `2026-12-0${1 + rand(9)}T10:00:00.000Z`;
      const keep = rand(8);
      const before = ids();
      const due = core.db.all<{ run_id: string }>(
        `SELECT run_id FROM (
           SELECT run_id, started_at, ROW_NUMBER() OVER (PARTITION BY automation_id ORDER BY started_at DESC, run_id DESC) AS n FROM automation_runs
         ) WHERE n > ? AND started_at < ?`,
        keep,
        cutoff,
      ).map((r) => r.run_id);
      expect(core.automationRuns.pruneOld(cutoff, keep)).toBe(due.length);
      expect(ids()).toEqual(before.filter((id) => !due.includes(id)));
      pruned += due.length;
    }
    expect(pruned).toBeGreaterThan(100);
  });

  test("does not read every run to find what is due", () => {
    const { core } = setup();
    for (let i = 0; i < 6; i++) core.automationRuns.record(run({ runId: `r${i}`, startedAt: `2026-12-0${i + 1}T10:00:00.000Z` }));
    const queries: [string, SqlParam[]][] = [];
    for (const method of ["all", "get", "run"] as const) {
      const original = core.db[method].bind(core.db) as (sql: string, ...params: SqlParam[]) => unknown;
      (core.db as unknown as Record<string, typeof original>)[method] = (sql, ...params) => {
        queries.push([sql, params]);
        return original(sql, ...params);
      };
    }
    expect(core.automationRuns.pruneOld("2026-12-05T00:00:00.000Z", 3)).toBe(3);
    const plans = queries.flatMap(([sql, params]) => core.db.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]);
    const scans = plans.map((r) => r.detail).filter((d) => d.startsWith("SCAN"));
    expect(plans.length).toBeGreaterThan(0);
    expect(scans).toEqual([]);
  });
});

describe("AutomationKvRepository", () => {
  test("stores JSON per automation with prefix listing", () => {
    const { core, clock } = setup();
    expect(core.automationKv.get("m1", "missing")).toBeUndefined();
    expect(core.automationKv.get("m1", "missing", 5)).toBe(5);
    core.automationKv.set("m1", "seen:1", { at: "x" });
    core.automationKv.set("m1", "seen:2", true);
    core.automationKv.set("m1", "cursor", 10);
    core.automationKv.set("m2", "cursor", 99);
    clock.advance(1000);
    core.automationKv.set("m1", "cursor", 11);

    expect(core.automationKv.get("m1", "cursor")).toBe(11);
    expect(core.automationKv.get("m2", "cursor")).toBe(99);
    expect(core.automationKv.list("m1", "seen:")).toEqual({ "seen:1": { at: "x" }, "seen:2": true });
    expect(core.db.get<{ updated_at: string }>("SELECT updated_at FROM automation_kv WHERE automation_id='m1' AND key='cursor'")?.updated_at).toBe(
      "2026-12-07T12:00:01.000Z",
    );
    // LIKE wildcards in prefixes are escaped.
    core.automationKv.set("m1", "a_b", 1);
    core.automationKv.set("m1", "axb", 2);
    expect(Object.keys(core.automationKv.list("m1", "a_"))).toEqual(["a_b"]);

    expect(core.automationKv.delete("m1", "cursor")).toBe(true);
    expect(core.automationKv.delete("m1", "cursor")).toBe(false);
    expect(core.automationKv.clear("m1")).toBe(4);
    expect(core.automationKv.list("m1")).toEqual({});
    expect(core.automationKv.list("m2")).toEqual({ cursor: 99 });
  });

  test("rejects empty keys, undefined and oversized values", () => {
    const { core } = setup();
    expect(() => core.automationKv.set("m1", "", 1)).toThrow(HelmError);
    expect(() => core.automationKv.set("m1", "k", undefined)).toThrow(HelmError);
    expect(() => core.automationKv.set("m1", "k", "x".repeat(1_000_001))).toThrow(HelmError);
  });
});

describe("IssueReportsRepository", () => {
  test("creates, lists, updates status, and tracks hub sync", () => {
    const { core, clock } = setup();
    const a = core.issues.create(
      {
        kind: "backend_n_plus_one",
        severity: "high",
        title: "get_user per row",
        description: "25 calls per run",
        automationId: "pr-triage",
        runId: "run-1",
        mcpServerId: "db",
        mcpTool: "get_user",
        attachments: [{ name: "trace.txt", contentType: "text/plain", content: "..." }],
      },
      { userId: "u_1", deviceId: "dev-1" },
    );
    expect(a.id).toMatch(/^iss_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(IssueReportSchema.parse(a)).toEqual(a);
    expect(a).toMatchObject({ status: "open", syncedToHub: false, userId: "u_1", deviceId: "dev-1", createdAt: "2026-12-07T12:00:00.000Z" });

    clock.advance(1000);
    // Input defaults (attachments, content type) are applied by the repository.
    const b = core.issues.create({ kind: "feature_request", severity: "low", title: "Dark charts", description: "" });
    expect(b.attachments).toEqual([]);
    expect(b).not.toHaveProperty("automationId");

    expect(core.issues.list().map((i) => i.id)).toEqual([b.id, a.id]);
    expect(core.issues.list({ kind: "backend_n_plus_one" }).map((i) => i.id)).toEqual([a.id]);
    expect(core.issues.list({ automationId: "pr-triage" }).map((i) => i.id)).toEqual([a.id]);

    clock.advance(1000);
    const acked = core.issues.updateStatus(a.id, "acknowledged");
    expect(acked).toMatchObject({ status: "acknowledged", updatedAt: "2026-12-07T12:00:02.000Z", createdAt: a.createdAt });
    expect(core.issues.list({ status: ["open"] }).map((i) => i.id)).toEqual([b.id]);
    expect(core.issues.list({ status: ["open", "acknowledged"] })).toHaveLength(2);
    expect(() => core.issues.updateStatus("iss_missing", "resolved")).toThrow(HelmError);

    expect(core.issues.listUnsynced().map((i) => i.id)).toEqual([a.id, b.id]);
    expect(core.issues.markSynced([a.id])).toBe(1);
    expect(core.issues.markSynced([a.id])).toBe(0);
    expect(core.issues.markSynced([])).toBe(0);
    expect(core.issues.listUnsynced().map((i) => i.id)).toEqual([b.id]);
    expect(core.issues.get(a.id)?.syncedToHub).toBe(true);
  });

  test("rejects invalid input", () => {
    const { core } = setup();
    expect(() => core.issues.create({ kind: "nope", severity: "low", title: "x", description: "" } as never)).toThrow();
    expect(() => core.issues.create({ kind: "helm_bug", severity: "low", title: " ", description: "", attachments: [] })).toThrow();
  });
});
