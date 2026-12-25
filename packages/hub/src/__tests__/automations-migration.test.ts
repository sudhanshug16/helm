import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubStore, HUB_MIGRATIONS } from "../db";
import { MASTER_TEMPLATE_SETTING_KEY } from "../routes/template";

const dirs: string[] = [];
const stores: HubStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.raw.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const open = (path: string) => {
  const store = new HubStore(path);
  stores.push(store);
  return store;
};

const retiredNames = (db: Database) => db.query("SELECT name FROM sqlite_master WHERE name LIKE '%macro%'").all();
const columns = (db: Database, table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

describe("hub migration v6 (Apps & Automations naming)", () => {
  test("a fresh hub database uses automation names only", () => {
    const store = open(":memory:");
    expect(columns(store.raw, "hub_automation_runs")).toEqual(expect.arrayContaining(["automation_id", "automation_name"]));
    expect(columns(store.raw, "hub_event_claims")).toContain("automation_id");
    expect(columns(store.raw, "hub_issues")).toContain("automation_id");
  });

  test("a populated v4 hub database is renamed in place, keeping runs, claims, issues and the template's pinned list", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-hub-v5-"));
    dirs.push(dir);
    const path = join(dir, "hub.db");
    const raw = new Database(path, { create: true });
    raw.exec("PRAGMA synchronous = OFF"); // a throwaway fixture: do not wait for the disk after every statement
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 4)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 4");
    const at = "2026-12-07T12:00:00.000Z";
    raw.run(
      `INSERT INTO hub_macro_runs (run_id, macro_id, macro_name, user_id, device_id, trigger_kind, status, started_at, finished_at,
         duration_ms, mcp_calls, rows_returned, sql_count, received_at) VALUES ('run-old', 'pr-triage', 'PR triage', NULL, 'dev-1', 'manual', 'ok', ?, ?, 5, 1, 2, 3, ?)`,
      [at, at, at],
    );
    raw.run(
      `INSERT INTO hub_events (id, user_id, scope, topic, source, payload_json, headers_json, received_at)
       VALUES ('evt-1', NULL, 'shared', 'github.push', 'org', '{}', '{}', ?)`,
      [at],
    );
    raw.run(
      "INSERT INTO hub_event_claims (macro_id, event_id, claimed_by_user_id, claimed_by_device_id, claimed_at) VALUES ('pr-triage', 'evt-1', 'usr-1', 'dev-1', ?)",
      [at],
    );
    raw.run(
      `INSERT INTO hub_issues (id, user_id, device_id, kind, severity, title, description, macro_id, status, created_at, updated_at)
       VALUES ('iss-old', NULL, 'dev-1', 'macro_bug', 'low', 'Broken', '', 'pr-triage', 'open', ?, ?)`,
      [at, at],
    );
    raw.run("INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)", [
      MASTER_TEMPLATE_SETTING_KEY,
      JSON.stringify({ version: 1, pinnedSharedMacros: ["pr-triage", "deploy-alert"] }),
      at,
    ]);
    raw.close();

    const store = open(path);
    expect((store.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(HUB_MIGRATIONS.at(-1)!.version);
    expect(retiredNames(store.raw)).toEqual([]);
    expect(store.listRuns({ automationId: "pr-triage", limit: 10 }).map((r) => [r.runId, r.automationId, r.automationName])).toEqual([
      ["run-old", "pr-triage", "PR triage"],
    ]);
    // The existing claim still wins: another device cannot claim the same (automation, event).
    expect(store.claimEvent({ automationId: "pr-triage", eventId: "evt-1", userId: "usr-2", deviceId: "dev-2" })).toMatchObject({
      claimed: false, claimedByDeviceId: "dev-1",
    });
    expect(store.getIssue("iss-old")).toMatchObject({ kind: "automation_bug", automationId: "pr-triage" });
    expect(store.getSetting<Record<string, unknown>>(MASTER_TEMPLATE_SETTING_KEY)?.value).toEqual({
      version: 1, pinnedSharedAutomations: ["pr-triage", "deploy-alert"],
    });
  });
});
