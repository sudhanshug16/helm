import { afterEach, describe, expect, test } from "bun:test";
import { emptyMacroRunTelemetry, IssueReportSchema, MacroRunRecordSchema, type MacroRunRecord } from "@helm/protocol";
import { HelmCore } from "../core";
import { HelmError } from "../util/errors";
import { testClock } from "./helpers";

const cores: HelmCore[] = [];
afterEach(() => {
  for (const c of cores.splice(0)) c.close();
});

function setup() {
  const clock = testClock();
  const core = new HelmCore({ clock: clock.clock });
  cores.push(core);
  return { core, clock };
}

const run = (over: Partial<MacroRunRecord> = {}): MacroRunRecord => ({
  runId: "run-1",
  macroId: "pr-triage",
  macroName: "PR triage",
  triggerKind: "manual",
  triggerEventId: null,
  status: "ok",
  startedAt: "2026-12-07T12:00:00.000Z",
  finishedAt: "2026-12-07T12:00:01.000Z",
  durationMs: 1000,
  logs: [{ ts: "2026-12-07T12:00:00.500Z", level: "info", message: "fetched 3 PRs" }],
  telemetry: emptyMacroRunTelemetry(),
  error: null,
  ...over,
});

describe("migration v7", () => {
  test("creates macro and issue tables with their indexes", () => {
    const { core } = setup();
    const names = core.db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE name IN ('macro_runs','macro_kv','issue_reports','idx_macro_runs_macro','idx_macro_runs_started')")
      .map((r) => r.name)
      .sort();
    expect(names).toEqual(["idx_macro_runs_macro", "idx_macro_runs_started", "issue_reports", "macro_kv", "macro_runs"]);
  });

  test("new tables stay pod-local (no op-log entries)", () => {
    const { core } = setup();
    const before = core.oplog.count();
    core.macroRuns.record(run());
    core.macroKv.set("pr-triage", "cursor", 1);
    core.issues.create({ kind: "helm_bug", severity: "low", title: "t", description: "", attachments: [] });
    expect(core.oplog.count()).toBe(before);
  });
});

describe("MacroRunsRepository", () => {
  test("records and round-trips a run that validates against the protocol schema", () => {
    const { core } = setup();
    const telemetry = {
      mcpCalls: 4,
      callsByTool: { "db.get_user": 3, "gh.list_prs": 1 },
      sqlCount: 12,
      rowsReturned: 30,
      nPlusOneWarnings: [{ serverId: "db", tool: "get_user", count: 3, source: "client_loop" as const, message: "loop" }],
    };
    const saved = core.macroRuns.record(run({ resultJson: { prs: [1, 2] }, telemetry }));
    expect(MacroRunRecordSchema.parse(saved)).toEqual(saved);
    expect(saved.resultJson).toEqual({ prs: [1, 2] });
    expect(saved.telemetry).toEqual(telemetry);
    expect(core.macroRuns.get("missing")).toBeUndefined();

    // Idempotent by runId.
    core.macroRuns.record(run({ status: "error", error: "boom" }));
    expect(core.macroRuns.list()).toHaveLength(1);
    expect(core.macroRuns.get("run-1")).toMatchObject({ status: "error", error: "boom" });
    expect(core.macroRuns.get("run-1")?.resultJson).toBeUndefined();
  });

  test("lists newest first with filters and computes health", () => {
    const { core } = setup();
    const n1 = { ...emptyMacroRunTelemetry(), nPlusOneWarnings: [{ serverId: "db", tool: "t", count: 9, source: "server_meta" as const, message: "m" }] };
    core.macroRuns.record(run({ runId: "r1", startedAt: "2026-12-07T10:00:00.000Z", status: "ok" }));
    core.macroRuns.record(run({ runId: "r2", startedAt: "2026-12-07T11:00:00.000Z", status: "error", telemetry: n1 }));
    core.macroRuns.record(run({ runId: "r3", startedAt: "2026-12-07T12:00:00.000Z", status: "budget_exceeded", telemetry: n1 }));
    core.macroRuns.record(run({ runId: "o1", macroId: "other", startedAt: "2026-12-07T13:00:00.000Z" }));

    expect(core.macroRuns.list().map((r) => r.runId)).toEqual(["o1", "r3", "r2", "r1"]);
    expect(core.macroRuns.list({ macroId: "pr-triage", limit: 2 }).map((r) => r.runId)).toEqual(["r3", "r2"]);
    expect(core.macroRuns.list({ status: "error" }).map((r) => r.runId)).toEqual(["r2"]);
    expect(core.macroRuns.list({ since: "2026-12-07T11:30:00.000Z" }).map((r) => r.runId)).toEqual(["o1", "r3"]);

    expect(core.macroRuns.health("pr-triage")).toEqual({
      lastRunAt: "2026-12-07T12:00:00.000Z",
      lastRunStatus: "budget_exceeded",
      recentNPlusOneCount: 2,
      recentErrorCount: 2,
    });
    expect(core.macroRuns.health("pr-triage", 1)).toMatchObject({ recentNPlusOneCount: 1, recentErrorCount: 1 });
    expect(core.macroRuns.health("never-ran")).toEqual({ lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0 });

    expect(core.macroRuns.pruneBefore("2026-12-07T11:30:00.000Z")).toBe(2);
    expect(core.macroRuns.deleteForMacro("other")).toBe(1);
    expect(core.macroRuns.list().map((r) => r.runId)).toEqual(["r3"]);
  });
});

describe("MacroKvRepository", () => {
  test("stores JSON per macro with prefix listing", () => {
    const { core, clock } = setup();
    expect(core.macroKv.get("m1", "missing")).toBeUndefined();
    expect(core.macroKv.get("m1", "missing", 5)).toBe(5);
    core.macroKv.set("m1", "seen:1", { at: "x" });
    core.macroKv.set("m1", "seen:2", true);
    core.macroKv.set("m1", "cursor", 10);
    core.macroKv.set("m2", "cursor", 99);
    clock.advance(1000);
    core.macroKv.set("m1", "cursor", 11);

    expect(core.macroKv.get("m1", "cursor")).toBe(11);
    expect(core.macroKv.get("m2", "cursor")).toBe(99);
    expect(core.macroKv.list("m1", "seen:")).toEqual({ "seen:1": { at: "x" }, "seen:2": true });
    expect(core.db.get<{ updated_at: string }>("SELECT updated_at FROM macro_kv WHERE macro_id='m1' AND key='cursor'")?.updated_at).toBe(
      "2026-12-07T12:00:01.000Z",
    );
    // LIKE wildcards in prefixes are escaped.
    core.macroKv.set("m1", "a_b", 1);
    core.macroKv.set("m1", "axb", 2);
    expect(Object.keys(core.macroKv.list("m1", "a_"))).toEqual(["a_b"]);

    expect(core.macroKv.delete("m1", "cursor")).toBe(true);
    expect(core.macroKv.delete("m1", "cursor")).toBe(false);
    expect(core.macroKv.clear("m1")).toBe(4);
    expect(core.macroKv.list("m1")).toEqual({});
    expect(core.macroKv.list("m2")).toEqual({ cursor: 99 });
  });

  test("rejects empty keys, undefined and oversized values", () => {
    const { core } = setup();
    expect(() => core.macroKv.set("m1", "", 1)).toThrow(HelmError);
    expect(() => core.macroKv.set("m1", "k", undefined)).toThrow(HelmError);
    expect(() => core.macroKv.set("m1", "k", "x".repeat(1_000_001))).toThrow(HelmError);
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
        macroId: "pr-triage",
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
    expect(b).not.toHaveProperty("macroId");

    expect(core.issues.list().map((i) => i.id)).toEqual([b.id, a.id]);
    expect(core.issues.list({ kind: "backend_n_plus_one" }).map((i) => i.id)).toEqual([a.id]);
    expect(core.issues.list({ macroId: "pr-triage" }).map((i) => i.id)).toEqual([a.id]);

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
