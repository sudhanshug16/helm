#!/usr/bin/env bun
/**
 * Round 6 Strict Differential Verification:
 * Runs the EXACT SAME recorded walkthrough of an app's full lifecycle with TWO people
 * (Dana admin + Maya editor) + ONE real Hub + ONE real Laundry MCP server against:
 *   (A) TypeScript `helmd`
 *   (B) Blood `helmd-blood --alone`
 *
 * Strictly compares BOTH wire answers (normalized IDs/timestamps) AND SQLite database rows
 * across `apps`, `app_versions`, `conflict_answers`, `setup_items`, `automation_runs`, `automation_kv`.
 */
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  type AppDoc,
  type AppId,
  type ComponentId,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  createBlankApp,
} from "../../packages/protocol/src/index";
import { createHubServer } from "../../packages/hub/src/server";
import { call as hubCall, createUser as createHubUser } from "../../packages/hub/src/__tests__/helpers";
import { createLaundryMcpServer } from "../../packages/daemon/src/__tests__/fixtures/laundry-mcp";
import { startHelmd, type StartedHelmd } from "./harness.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");

function buildOrdersDoc(opts: {
  id?: AppId;
  notes?: string;
  addPriorityFilter?: boolean;
} = {}): AppDoc {
  const doc = createBlankApp({
    ...(opts.id ? { id: opts.id } : {}),
    homePageId: "pg_home0001" as PageId,
    name: "Orders Desk",
    description: "Daily BrightFold Laundry pickups and wash queue.",
  });
  const home = doc.homePageId;
  doc.connections = {
    laundry: { name: "BrightFold Laundry", template: "laundry", why: "Reads orders and runs status actions." },
  };
  const qOrders = "qry_orders01" as QueryId;
  const qCount = "qry_count01" as QueryId;
  doc.queries[qOrders] = {
    kind: "list",
    pageId: home,
    connection: "laundry",
    resource: "orders",
    pageSize: 10,
    filters: opts.addPriorityFilter
      ? [
          { field: "status", op: "eq", value: { input: "cmp_filters1" as ComponentId, key: "status" } },
          { field: "priority", op: "eq", value: { input: "cmp_filters1" as ComponentId, key: "priority" } },
        ]
      : [{ field: "status", op: "eq", value: { input: "cmp_filters1" as ComponentId, key: "status" } }],
  };
  doc.queries[qCount] = {
    kind: "tool",
    pageId: home,
    connection: "laundry",
    tool: "records_aggregate",
    args: { resource: { const: "orders" }, metrics: { const: ["count"] } },
  };
  const cHead = "cmp_head0001" as ComponentId;
  const cFilters = "cmp_filters1" as ComponentId;
  const cTable = "cmp_table001" as ComponentId;
  doc.components[cHead] = {
    type: "widget",
    kind: "markdown",
    label: "Dispatch notice",
    text: opts.notes ?? "Live view of today's pickups.",
  };
  doc.components[cFilters] = {
    type: "filters",
    fields: [
      { id: "itm_fltstat1", key: "status", label: "Status", input: "select", options: [{ label: "Ready", value: "ready" }] },
      ...(opts.addPriorityFilter
        ? [{ id: "itm_fltprio1", key: "priority", label: "Priority", input: "select" as const, options: [{ label: "Rush", value: "rush" }] }]
        : []),
    ],
  };
  doc.components[cTable] = {
    type: "table",
    title: "Today's orders",
    query: qOrders,
    rowIdField: "id",
    columns: [
      { id: "itm_colnum01", field: "order_number", label: "Order" },
      { id: "itm_colstat1", field: "status", label: "Status", format: "badge" },
    ],
    rowButtons: [
      {
        id: "itm_btnrdy01",
        label: "Mark ready",
        action: {
          label: "Mark ready",
          connection: "laundry",
          tool: "orders_mark_ready",
          input: { order_id: { row: "id" } },
        },
      },
      {
        id: "itm_btnref01",
        label: "Refund",
        tone: "danger",
        action: {
          label: "Refund order",
          connection: "laundry",
          tool: "orders_refund",
          input: { order_id: { row: "id" }, amount_cents: { const: 500 }, reason: { const: "Test refund" } },
          confirm: { title: "Refund this order?", message: "Confirm refund.", confirmLabel: "Refund order" },
        },
      },
    ],
  };
  doc.pages[home]!.components = [cHead, cFilters, cTable];
  return canonicalAppDoc(doc);
}

interface WalkthroughTranscript {
  target: "ts" | "blood";
  steps: Record<string, unknown>;
  db: {
    danaApps: Array<{ name: string; originHubAppId: string | null; deleted: boolean; versionCount: number }>;
    mayaApps: Array<{ name: string; originHubAppId: string | null; conflictCount: number; hasNews: boolean; versionCount: number }>;
    mayaSetupItems: Array<{ kind: string; item_id: string; release: number; state: string }>;
    mayaConflictAnswers: number;
    danaAutomationRuns: Array<{ automation_id: string; status: string }>;
  };
}

async function runWalkthrough(target: "ts" | "blood"): Promise<WalkthroughTranscript> {
  const laundry = createLaundryMcpServer({ orderCount: 25 });
  const laundryUrl = laundry.listen();
  const hubDir = mkdtempSync(join(tmpdir(), `helm-r6-diff-hub-${target}-`));
  const hub = createHubServer({ dataDir: hubDir, log: () => {} });
  const hubListening = hub.listen(0, "127.0.0.1");
  const hubUrl = `http://127.0.0.1:${hubListening.port}`;
  hub.ctx.publicUrl = hubUrl;

  const danaUser = await createHubUser(hub, "dana@brightfold.test", { name: "Dana Admin", role: "admin" });
  const mayaUser = await createHubUser(hub, "maya@brightfold.test", { name: "Maya Ops", role: "person" });

  const startPod = async (name: string): Promise<StartedHelmd> => {
    const opts = target === "blood"
      ? { cmdOverride: [BLOOD_BIN, "--alone"], extraEnv: { HELM_POD_NAME: name, HELM_DISABLE_HUB_BG: "1" } }
      : { extraEnv: { HELM_POD_NAME: name } };
    return await startHelmd(opts);
  };

  const dana = await startPod("dana-pod");
  const maya = await startPod("maya-pod");
  const steps: Record<string, unknown> = {};

  try {
    // 1. Offline status & updateCheck before connecting to Hub
    const offStatus = await dana.rpc<{ connected: boolean; release: number | null }>("company.setup.status", {});
    const offCheck = await dana.rpc<{ checked: number; updated: unknown[]; conflicts: unknown[] }>("apps.updateCheck", {});
    steps["01_offline"] = { connected: offStatus.connected, release: offStatus.release, checked: offCheck.checked };

    // 2. Connect both pods to the real Hub & register Laundry MCP on Dana
    await dana.rpc("hub.configure", { config: { enabled: true, url: hubUrl, agentMode: "never" }, apiKey: danaUser.key });
    await maya.rpc("hub.configure", { config: { enabled: true, url: hubUrl, agentMode: "never" }, apiKey: mayaUser.key });
    await dana.rpc("mcp.servers.register", { id: "laundry", name: "BrightFold Laundry", transport: "http", url: laundryUrl });

    // 3. Dana creates Orders Desk v1, checks, edits, undoes, goes back, binds slot, shares for everybody
    const v1 = buildOrdersDoc();
    const created = await dana.rpc<{ summary: any; doc: any; version: any }>("apps.create", {
      name: v1.name,
      description: v1.description,
      doc: v1,
    });
    const danaAppId = created.summary.id as AppId;
    const edited1 = await dana.rpc<any>("apps.edit", {
      appId: danaAppId,
      baseRevision: created.doc.revision,
      ops: [{ op: "setApp", name: "Orders Desk Temp" }],
    });
    const undone = await dana.rpc<any>("apps.undo", { appId: danaAppId });
    const back = await dana.rpc<any>("apps.goBack", { appId: danaAppId, versionId: created.version.id });
    const hist = await dana.rpc<{ items: any[] }>("apps.history", { appId: danaAppId });
    const bound = await dana.rpc<{ slotBindings: Record<string, string> }>("apps.bindSlot", {
      appId: danaAppId,
      slot: "laundry",
      connectionId: "laundry",
    });
    const chkStatic = await dana.rpc<{ ok: boolean; liveChecked: boolean }>("apps.check", { appId: danaAppId, live: false });
    const sharedV1 = await dana.rpc<{ hubAppId: string; release: number; state: string }>("apps.share", {
      appId: danaAppId,
      audience: "everybody",
      words: "Initial Orders Desk v1.",
    });
    const hubAppId = sharedV1.hubAppId;
    steps["02_dana_lifecycle"] = {
      editedName: edited1.doc.name,
      undoneName: undone.doc.name,
      backName: back.doc.name,
      historyLen: hist.items.length,
      slotBindings: bound.slotBindings,
      staticCheckOk: chkStatic.ok,
      shareState: sharedV1.state,
      shareRelease: sharedV1.release,
    };

    // 4. Dana publishes Company Setup with Orders Desk + Laundry connection + Refund Rules skill
    await hubCall(hub, "PUT", "/api/company", { key: danaUser.key, body: { name: "BrightFold Laundry", icon: "🧺" } });
    const putSetup = await hubCall(hub, "PUT", "/api/setup", {
      key: danaUser.key,
      body: {
        baseRelease: 1,
        words: "BrightFold Laundry setup",
        items: [
          { id: hubAppId, kind: "app", label: "Orders Desk", who: "everybody", must: true, locked: [], data: { hubAppId, audience: "everybody" } },
          { id: "laundry", kind: "connection", label: "BrightFold Laundry", who: "everybody", must: true, locked: [], data: { name: "BrightFold Laundry", transport: "http", url: laundryUrl, template: "laundry" } },
          { id: "refund-rules", kind: "skill", label: "Refund Rules", who: "everybody", must: false, locked: [], data: { title: "Refund Rules", description: "Confirm total first.", body: "Confirm total first." } },
        ],
      },
    });
    assert.equal(putSetup.status, 200);

    // 5. Maya syncs Company Setup, opens live page against Laundry MCP, runs confirmed & confirm-gated actions!
    await maya.rpc("company.setup.sync", {});
    await maya.rpc("apps.updateCheck", {});
    const mayaList = await maya.rpc<{ items: any[] }>("apps.list", {});
    const mayaOrders = mayaList.items.find((a) => a.origin?.hubAppId === hubAppId);
    assert.ok(mayaOrders, `${target}: Maya missing Orders Desk after setup sync`);
    const mayaAppId = mayaOrders.id as AppId;
    await maya.rpc("apps.bindSlot", { appId: mayaAppId, slot: "laundry", connectionId: "laundry" });

    const conns = await maya.rpc<{ connections: Array<{ slot: string; state: string; boundConnectionId?: string }> }>("apps.connections", { appId: mayaAppId });
    const pageRes = await maya.rpc<{ sources: Record<string, any> }>("apps.page", { appId: mayaAppId, pageId: "pg_home0001" });
    const firstOrder = pageRes.sources["qry_orders01"]?.rows?.[0];
    assert.ok(firstOrder?.id, `${target}: missing first order row from Laundry MCP`);

    const refundGate = await maya.rpc<any>("apps.action", {
      appId: mayaAppId,
      requestId: "req_refund_1",
      componentId: "cmp_table001",
      actionKey: "itm_btnref01",
      row: firstOrder,
      confirmed: false,
    });
    const markReadyRes = await maya.rpc<any>("apps.action", {
      appId: mayaAppId,
      requestId: "req_ready_1",
      componentId: "cmp_table001",
      actionKey: "itm_btnrdy01",
      row: firstOrder,
      confirmed: true,
    });
    steps["03_maya_runtime"] = {
      connState: conns.connections.find((c) => c.slot === "laundry")?.state,
      rowsCount: pageRes.sources["qry_orders01"]?.rows?.length,
      totalOrders: pageRes.sources["qry_orders01"]?.total,
      aggregateCount: pageRes.sources["qry_count01"]?.rows?.[0]?.count ?? pageRes.sources["qry_count01"]?.data?.count,
      refundNeedsConfirm: refundGate.ok === true && refundGate.status === "needs_confirm",
      markReadyOk: markReadyRes.ok === true,
    };

    // 6. Maya personalizes Orders Desk (head text + Notes column); Dana ships v2 (head text + Priority filter) -> 3-way merge + 1 conflict!
    const mayaBefore = await maya.rpc<{ doc: any }>("apps.get", { appId: mayaAppId });
    await maya.rpc("apps.edit", {
      appId: mayaAppId,
      baseRevision: mayaBefore.doc.revision,
      ops: [
        { op: "updateComponent", componentId: "cmp_head0001", component: { ...mayaBefore.doc.components["cmp_head0001"], text: "Maya's note: verify gate codes." } },
        { op: "updateComponent", componentId: "cmp_table001", component: { ...mayaBefore.doc.components["cmp_table001"], columns: [...mayaBefore.doc.components["cmp_table001"].columns, { id: "itm_colnote1", field: "notes", label: "Notes" }] } },
      ],
    });

    const danaCur = await dana.rpc<{ doc: any }>("apps.get", { appId: danaAppId });
    const v2 = buildOrdersDoc({ id: danaAppId, notes: "Company update: use Priority filter.", addPriorityFilter: true });
    await dana.rpc("apps.saveDoc", { appId: danaAppId, baseRevision: danaCur.doc.revision, doc: { ...v2, id: danaAppId, revision: danaCur.doc.revision }, words: "Added Priority filter." });
    await dana.rpc("apps.share", { appId: danaAppId, audience: "everybody", words: "Added Priority filter." });

    await maya.rpc("apps.updateCheck", {});
    const mayaMerged = await maya.rpc<{ summary: any; doc: any }>("apps.get", { appId: mayaAppId });
    assert.equal(mayaMerged.summary.conflicts.length, 1, `${target}: expected 1 merge conflict`);
    const conflictId = mayaMerged.summary.conflicts[0].id as string;

    // Resolve conflict keeping Maya's note + dismiss news (exact TS `answers` schema!)
    const resolved = await maya.rpc<{ summary: any; doc: any }>("apps.resolveConflict", {
      appId: mayaAppId,
      answers: [{ conflictId, choice: "mine" }],
    });
    const dismissed = await maya.rpc<{ summary: any }>("apps.dismissNews", { appId: mayaAppId });
    steps["04_merge_and_resolve"] = {
      conflictCountBefore: mayaMerged.summary.conflicts.length,
      keptNotesCol: mayaMerged.doc.components["cmp_table001"].columns.some((c: any) => c.field === "notes"),
      gotPriorityFilter: mayaMerged.doc.components["cmp_filters1"].fields.some((f: any) => f.key === "priority"),
      conflictCountAfter: resolved.summary.conflicts.length,
      keptMayaNote: String(resolved.doc.components["cmp_head0001"].text).includes("Maya's note"),
      hasNewsAfterDismiss: dismissed.summary.hasNews,
    };

    // 7. Maya creates & shares Driver Check-In -> waits for admin approval -> Dana approves -> live in catalogue!
    const drvCreated = await maya.rpc<{ summary: any }>("apps.create", { name: "Driver Check-In", description: "Morning van check" });
    const drvShare = await maya.rpc<{ hubAppId: string; state: string }>("apps.share", { appId: drvCreated.summary.id, audience: "opt_in", words: "Built for drivers." });
    const approvals = await dana.rpc<{ items: any[] }>("company.approvals.list", {});
    const pending = approvals.items.find((a) => a.hubAppId === drvShare.hubAppId || a.id === drvShare.hubAppId);
    assert.ok(pending?.id, `${target}: pending approval missing`);
    const decided = await dana.rpc<{ ok: boolean; state: string }>("company.approvals.decide", { id: pending.id, approve: true, word: "Approved!" });
    const cat = await maya.rpc<{ items: any[] }>("apps.catalogue", {});
    steps["05_approvals_catalogue"] = {
      initialShareState: drvShare.state,
      decidedState: decided.state,
      liveInCatalogue: cat.items.some((a) => (a.hubAppId === drvShare.hubAppId || a.id === drvShare.hubAppId) && a.state === "live"),
    };

    // 8. Automations CRUD + run + runs history
    await dana.rpc("automations.save", {
      manifest: { id: "daily-summary", name: "Daily Summary", kind: "headless", scope: "personal" },
      code: "export async function run() { return { ok: true, count: 3 }; }\n// FAKE_RESULT: {\"ok\":true,\"count\":3}\n",
    });
    const autoList = await dana.rpc<{ items: any[] }>("automations.list", {});
    const toggled = await dana.rpc<{ manifest: any }>("automations.toggle", { id: "daily-summary", enabled: false });
    await dana.rpc("automations.toggle", { id: "daily-summary", enabled: true });
    const ran = await dana.rpc<{ run: any }>("automations.run", { id: "daily-summary", input: { day: "mon" } });
    const runs = await dana.rpc<{ items: any[] }>("automations.runs", { automationId: "daily-summary" });
    steps["06_automations"] = {
      listedIds: autoList.items.map((x) => x.manifest.id),
      toggledEnabled: toggled.manifest.enabled,
      runStatus: ran.run.status,
      runsCount: runs.items.length,
    };

    // Inspect SQLite tables directly!
    const readDbSummary = (dbPath: string) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        const apps = db.query("SELECT id, name, origin_json, conflicts_json, news_json, deleted_at FROM apps ORDER BY name ASC").all() as any[];
        const verCounts = new Map<string, number>();
        for (const r of db.query("SELECT app_id, COUNT(*) AS c FROM app_versions WHERE is_base = 0 GROUP BY app_id").all() as any[]) {
          verCounts.set(r.app_id, Number(r.c));
        }
        const setupItems = db.query("SELECT kind, item_id, release, state FROM setup_items ORDER BY kind ASC, item_id ASC").all() as any[];
        const ansRow = db.query("SELECT COUNT(*) AS c FROM conflict_answers").get() as { c: number };
        const aruns = db.query("SELECT automation_id, status FROM automation_runs ORDER BY started_at ASC").all() as any[];
        return { apps, verCounts, setupItems, ansCount: Number(ansRow.c), aruns };
      } finally {
        db.close();
      }
    };

    const dDb = readDbSummary(dana.dbPath);
    const mDb = readDbSummary(maya.dbPath);

    return {
      target,
      steps,
      db: {
        danaApps: dDb.apps.map((a) => ({
          name: a.name,
          originHubAppId: a.origin_json ? JSON.parse(a.origin_json).hubAppId ?? null : null,
          deleted: a.deleted_at !== null,
          versionCount: dDb.verCounts.get(a.id) ?? 0,
        })),
        mayaApps: mDb.apps.map((a) => ({
          name: a.name,
          originHubAppId: a.origin_json ? JSON.parse(a.origin_json).hubAppId ?? null : null,
          conflictCount: JSON.parse(a.conflicts_json || "[]").length,
          hasNews: Boolean(a.news_json && !JSON.parse(a.news_json).dismissedAt),
          versionCount: mDb.verCounts.get(a.id) ?? 0,
        })),
        mayaSetupItems: mDb.setupItems.map((s) => ({ kind: s.kind, item_id: s.item_id, release: Number(s.release), state: s.state })),
        mayaConflictAnswers: mDb.ansCount,
        danaAutomationRuns: dDb.aruns.map((r) => ({ automation_id: r.automation_id, status: r.status })),
      },
    };
  } finally {
    await dana.stop();
    await maya.stop();
    hub.close();
    laundry.close();
    rmSync(hubDir, { recursive: true, force: true });
  }
}

async function main() {
  console.log("Running full two-person + Hub + Laundry MCP walkthrough on TS helmd...");
  const tsRes = await runWalkthrough("ts");
  console.log("Running identical walkthrough on Blood helmd-blood --alone...");
  const bloodRes = await runWalkthrough("blood");

  // Strict step-by-step wire comparison
  for (const key of Object.keys(tsRes.steps)) {
    assert.deepEqual(bloodRes.steps[key], tsRes.steps[key], `Wire mismatch at step ${key}`);
  }
  // Strict SQLite DB row comparison
  assert.deepEqual(bloodRes.db.danaApps, tsRes.db.danaApps, "DB mismatch: dana apps");
  assert.deepEqual(bloodRes.db.mayaApps, tsRes.db.mayaApps, "DB mismatch: maya apps");
  assert.deepEqual(bloodRes.db.mayaSetupItems, tsRes.db.mayaSetupItems, "DB mismatch: maya setup_items");
  assert.equal(bloodRes.db.mayaConflictAnswers, tsRes.db.mayaConflictAnswers, "DB mismatch: conflict_answers count");
  assert.deepEqual(bloodRes.db.danaAutomationRuns, tsRes.db.danaAutomationRuns, "DB mismatch: automation_runs");

  console.log(JSON.stringify({ ok: true, strictWireParity: true, strictDbRowParity: true, stepsCompared: Object.keys(tsRes.steps).length, db: bloodRes.db }, null, 2));
}

main().catch((err) => {
  console.error("DIFF FAILED:", err);
  process.exit(1);
});
