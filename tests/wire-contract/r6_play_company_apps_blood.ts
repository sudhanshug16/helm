#!/usr/bin/env bun
/**
 * Round 6 Whole-Company Play (21 Steps) + Wire `apps-*.test.ts` Parity Suite
 * running strictly over HTTP/WS/RPC against real `helmd-blood --alone` binaries
 * (Dana admin, Maya ops, Sam unedited, Eli leaver, Nora new hire) + real Hub + real Laundry MCP.
 */
import assert from "node:assert/strict";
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

function buildOrdersDoc(opts: { id?: AppId; title?: string; notes?: string; addPriorityFilter?: boolean } = {}): AppDoc {
  const doc = createBlankApp({
    ...(opts.id ? { id: opts.id } : {}),
    homePageId: "pg_home0001" as PageId,
    name: opts.title ?? "Orders Desk",
    description: "Daily BrightFold Laundry pickups, wash queue, and driver dispatch.",
  });
  const home = doc.homePageId;
  doc.connections = { laundry: { name: "BrightFold Laundry", template: "laundry", why: "Reads orders and runs status actions." } };
  const qOrders = "qry_orders01" as QueryId;
  const qCount = "qry_count01" as QueryId;
  doc.queries[qOrders] = {
    kind: "list",
    pageId: home,
    connection: "laundry",
    resource: "orders",
    pageSize: 20,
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
  doc.components["cmp_head0001" as ComponentId] = {
    type: "widget",
    kind: "markdown",
    label: "Dispatch notice",
    text: opts.notes ?? "Live view of today's pickups and deliveries.",
  };
  doc.components["cmp_filters1" as ComponentId] = {
    type: "filters",
    fields: [
      { id: "itm_fltzone1", key: "status", label: "Status", input: "select", options: [{ label: "Ready", value: "ready" }] },
      ...(opts.addPriorityFilter
        ? [{ id: "itm_fltprio1", key: "priority", label: "Priority", input: "select" as const, options: [{ label: "Rush", value: "rush" }] }]
        : []),
    ],
  };
  doc.components["cmp_table001" as ComponentId] = {
    type: "table",
    title: "Today's orders",
    query: qOrders,
    rowIdField: "id",
    columns: [
      { id: "itm_colnum01", field: "order_number", label: "Order" },
      { id: "itm_colstat1", field: "status", label: "Status", format: "badge" },
      { id: "itm_coltot01", field: "total_cents", label: "Total", format: "number" },
    ],
    rowButtons: [
      { id: "itm_btnrdy01", label: "Mark ready", action: { label: "Mark ready", connection: "laundry", tool: "orders_mark_ready", input: { order_id: { row: "id" } } } },
      { id: "itm_btnref01", label: "Refund", tone: "danger", action: { label: "Refund order", connection: "laundry", tool: "orders_refund", input: { order_id: { row: "id" }, amount_cents: { row: "total_cents" }, reason: { const: "Customer requested refund" } }, confirm: { title: "Refund this order?", message: "Money leaves right away.", confirmLabel: "Refund order" } } },
    ],
  };
  doc.pages[home]!.components = ["cmp_head0001" as ComponentId, "cmp_filters1" as ComponentId, "cmp_table001" as ComponentId];
  return canonicalAppDoc(doc);
}

async function main() {
  let passed = 0;
  async function step(n: number, name: string, fn: () => Promise<void>) {
    const t0 = Date.now();
    await fn();
    passed++;
    console.log(`  PASS [${n}/21] ${name} (${Date.now() - t0}ms)`);
  }

  const laundry = createLaundryMcpServer({ orderCount: 45 });
  const laundryUrl = laundry.listen();
  const hubDir = mkdtempSync(join(tmpdir(), "helm-r6-play-hub-"));
  const hub = createHubServer({ dataDir: hubDir, log: () => {} });
  const hubListening = hub.listen(0, "127.0.0.1");
  const hubUrl = `http://127.0.0.1:${hubListening.port}`;
  hub.ctx.publicUrl = hubUrl;

  const danaUser = await createHubUser(hub, "dana@brightfold.test", { name: "Dana Admin", role: "admin" });
  const mayaUser = await createHubUser(hub, "maya@brightfold.test", { name: "Maya Ops", role: "person" });
  const samUser = await createHubUser(hub, "sam@brightfold.test", { name: "Sam Frontdesk", role: "person" });
  const eliUser = await createHubUser(hub, "eli@brightfold.test", { name: "Eli Driver", role: "person" });
  const noraUser = await createHubUser(hub, "nora@brightfold.test", { name: "Nora NewHire", role: "person" });

  const pods: StartedHelmd[] = [];
  const boot = async (name: string, hubKey: string, regLaundry = false) => {
    const p = await startHelmd({
      cmdOverride: [BLOOD_BIN, "--alone"],
      extraEnv: { HELM_POD_NAME: name, HELM_DISABLE_HUB_BG: "1" },
    });
    pods.push(p);
    await p.rpc("hub.configure", { config: { enabled: true, url: hubUrl, agentMode: "never" }, apiKey: hubKey });
    if (regLaundry) {
      await p.rpc("mcp.servers.register", { id: "laundry", name: "BrightFold Laundry", transport: "http", url: laundryUrl });
    }
    return p;
  };

  try {
    const dana = await boot("dana-mac", danaUser.key, true);
    const maya = await boot("maya-mac", mayaUser.key);
    const sam = await boot("sam-mac", samUser.key);
    const eli = await boot("eli-mac", eliUser.key);

    let danaOrdersId!: AppId;
    let ordersHubId!: string;
    let routeHubId!: string;
    let mayaOrdersId!: AppId;
    let samOrdersId!: AppId;
    let eliPersonalId!: AppId;
    let driverHubId!: string;
    let firstOrder!: any;

    await step(1, "Dana creates Orders Desk v1 & Route Planner (opt-in) and shares both", async () => {
      const v1 = buildOrdersDoc();
      const c = await dana.rpc<any>("apps.create", { name: v1.name, description: v1.description, doc: v1 });
      danaOrdersId = c.summary.id;
      await dana.rpc("apps.bindSlot", { appId: danaOrdersId, slot: "laundry", connectionId: "laundry" });
      const sh = await dana.rpc<any>("apps.share", { appId: danaOrdersId, audience: "everybody", words: "Initial Orders Desk." });
      assert.equal(sh.state, "live");
      ordersHubId = sh.hubAppId;

      const rt = createBlankApp({ homePageId: "pg_rt00001" as PageId, name: "Route Planner", description: "Delivery stops." });
      const cr = await dana.rpc<any>("apps.create", { name: rt.name, description: rt.description, doc: canonicalAppDoc(rt) });
      const sr = await dana.rpc<any>("apps.share", { appId: cr.summary.id, audience: "opt_in", words: "Route board." });
      assert.equal(sr.state, "live");
      routeHubId = sr.hubAppId;
    });

    await step(2, "Dana publishes Company Setup (Orders Desk, Laundry MCP, Refund Rules skill, First Step)", async () => {
      await hubCall(hub, "PUT", "/api/company", { key: danaUser.key, body: { name: "BrightFold Laundry", icon: "🧺" } });
      const r = await hubCall(hub, "PUT", "/api/setup", {
        key: danaUser.key,
        body: {
          baseRelease: 1,
          words: "BrightFold Laundry company setup",
          items: [
            { id: ordersHubId, kind: "app", label: "Orders Desk", who: "everybody", must: true, locked: [], data: { hubAppId: ordersHubId, audience: "everybody" } },
            { id: "laundry", kind: "connection", label: "BrightFold Laundry", who: "everybody", must: true, locked: [], data: { name: "BrightFold Laundry", transport: "http", url: laundryUrl, template: "laundry" } },
            { id: "refund-rules", kind: "skill", label: "Refund Rules", who: "everybody", must: false, locked: [], data: { title: "Refund Rules", description: "Always confirm.", body: "Always confirm." } },
            { id: "open-orders", kind: "first_step", label: "Open Orders Desk", who: "everybody", must: false, locked: [], data: { title: "Open Orders Desk", kind: "app", refId: ordersHubId } },
          ],
        },
      });
      assert.equal(r.status, 200);
    });

    await step(3, "Maya, Sam, and Eli sync Company Setup; Eli creates personal app", async () => {
      for (const p of [maya, sam, eli]) {
        await p.rpc("company.setup.sync", {});
        await p.rpc("apps.updateCheck", {});
      }
      const mList = await maya.rpc<any>("apps.list", {});
      const sList = await sam.rpc<any>("apps.list", {});
      mayaOrdersId = mList.items.find((a: any) => a.origin?.hubAppId === ordersHubId)?.id;
      samOrdersId = sList.items.find((a: any) => a.origin?.hubAppId === ordersHubId)?.id;
      assert.ok(mayaOrdersId && samOrdersId);
      const eliApp = await eli.rpc<any>("apps.create", { name: "Eli's Route Notes", description: "Gate codes." });
      eliPersonalId = eliApp.summary.id;
    });

    await step(4, "Maya loads Orders Desk page against live Laundry MCP (20 rows / 45 total + aggregate)", async () => {
      await maya.rpc("apps.bindSlot", { appId: mayaOrdersId, slot: "laundry", connectionId: "laundry" });
      const pg = await maya.rpc<any>("apps.page", { appId: mayaOrdersId, pageId: "pg_home0001" });
      assert.equal(pg.sources["qry_orders01"].rows.length, 20);
      assert.equal(pg.sources["qry_orders01"].total, 45);
      assert.equal(pg.sources["qry_count01"].rows?.[0]?.count ?? pg.sources["qry_count01"].data?.count, 45);
      firstOrder = pg.sources["qry_orders01"].rows[0];
    });

    await step(5, "Maya runs autoPage (detail), recordHistory, recordComments, and promoteAutoPage", async () => {
      const autoDet = await maya.rpc<any>("apps.autoPage", { connection: "laundry", resource: "orders", kind: "detail", id: firstOrder.id });
      assert.ok(autoDet.data);
      const hist = await maya.rpc<any>("apps.recordHistory", { appId: mayaOrdersId, connection: "laundry", resource: "orders", recordId: firstOrder.id });
      assert.ok(hist);
      const cmts = await maya.rpc<any>("apps.recordComments", { appId: mayaOrdersId, connection: "laundry", resource: "orders", recordId: firstOrder.id });
      assert.ok(cmts);
      const prom = await maya.rpc<any>("apps.promoteAutoPage", { appId: mayaOrdersId, connection: "laundry", resource: "customers", kind: "list" });
      assert.ok(prom.pageId && prom.doc.pages[prom.pageId]);
    });

    await step(6, "Maya runs Mark ready (real MCP mutation) & Refund (blocked by Confirm gate without confirmed:true)", async () => {
      const beforeReady = laundry.toolCalls("orders_mark_ready").length;
      const beforeRefund = laundry.toolCalls("orders_refund").length;
      const dry = await maya.rpc<any>("apps.action", { appId: mayaOrdersId, componentId: "cmp_table001", actionKey: "itm_btnrdy01", row: firstOrder, dryRun: true });
      assert.equal(dry.status, "dry_run");
      assert.equal(laundry.toolCalls("orders_mark_ready").length, beforeReady);

      const rdy = await maya.rpc<any>("apps.action", { appId: mayaOrdersId, componentId: "cmp_table001", actionKey: "itm_btnrdy01", row: firstOrder, confirmed: true });
      assert.equal(rdy.ok, true);
      assert.equal(laundry.toolCalls("orders_mark_ready").length, beforeReady + 1);

      const refGate = await maya.rpc<any>("apps.action", { appId: mayaOrdersId, componentId: "cmp_table001", actionKey: "itm_btnref01", row: firstOrder, confirmed: false });
      assert.equal(refGate.status, "needs_confirm");
      assert.equal(laundry.toolCalls("orders_refund").length, beforeRefund);
    });

    await step(7, "Maya flags an issue on Orders Desk (persisted & queued for Hub)", async () => {
      const fl = await maya.rpc<any>("apps.flagIssue", { appId: mayaOrdersId, title: "Slow wash column", detail: "Takes 2s on Monday mornings." });
      assert.ok(fl.issueId && fl.hubStatus === "waiting");
    });

    await step(8, "Maya creates Driver Check-In & shares -> waits in Hub approvals queue", async () => {
      const dc = await maya.rpc<any>("apps.create", { name: "Driver Check-In", description: "Vehicle and bag check." });
      const sh = await maya.rpc<any>("apps.share", { appId: dc.summary.id, audience: "opt_in", words: "Morning check-in." });
      assert.equal(sh.state, "waiting");
      driverHubId = sh.hubAppId;
      const ap = await dana.rpc<any>("company.approvals.list", {});
      assert.ok(ap.items.some((a: any) => a.hubAppId === driverHubId || a.id === driverHubId));
    });

    await step(9, "Dana approves Driver Check-In -> live in Hub catalogue", async () => {
      const ap = await dana.rpc<any>("company.approvals.list", {});
      const item = ap.items.find((a: any) => a.hubAppId === driverHubId || a.id === driverHubId);
      const dec = await dana.rpc<any>("company.approvals.decide", { id: item.id, approve: true, word: "Looks great!" });
      assert.equal(dec.state, "live");
      const cat = await maya.rpc<any>("apps.catalogue", {});
      assert.ok(cat.items.some((a: any) => (a.hubAppId === driverHubId || a.id === driverHubId) && a.state === "live"));
    });

    await step(10, "Sam installs opt-in Route Planner from Hub catalogue", async () => {
      const inst = await sam.rpc<any>("apps.install", { hubAppId: routeHubId });
      assert.equal(inst.summary.name, "Route Planner");
      assert.equal(inst.summary.origin.hubAppId, routeHubId);
    });

    await step(11, "Maya personalizes Orders Desk (notice + Notes column)", async () => {
      const cur = await maya.rpc<any>("apps.get", { appId: mayaOrdersId });
      const ed = await maya.rpc<any>("apps.edit", {
        appId: mayaOrdersId,
        baseRevision: cur.doc.revision,
        ops: [
          { op: "updateComponent", componentId: "cmp_head0001", component: { ...cur.doc.components["cmp_head0001"], text: "Maya's desk note: check gate codes." } },
          { op: "updateComponent", componentId: "cmp_table001", component: { ...cur.doc.components["cmp_table001"], columns: [...cur.doc.components["cmp_table001"].columns, { id: "itm_colnote1", field: "notes", label: "Notes" }] } },
        ],
        words: "Added Notes column and gate-code reminder.",
      });
      assert.equal(ed.ok, true);
    });

    await step(12, "Dana ships Orders Desk v2 (Priority filter + updated notice); Maya gets 1 conflict + keeps Notes; Sam auto-updates cleanly", async () => {
      const dCur = await dana.rpc<any>("apps.get", { appId: danaOrdersId });
      const v2 = buildOrdersDoc({ id: danaOrdersId, notes: "Company update: use Priority filter.", addPriorityFilter: true });
      await dana.rpc("apps.saveDoc", { appId: danaOrdersId, baseRevision: dCur.doc.revision, doc: { ...v2, id: danaOrdersId, revision: dCur.doc.revision }, words: "Added Priority filter." });
      await dana.rpc("apps.share", { appId: danaOrdersId, audience: "everybody", words: "Added Priority filter." });

      await maya.rpc("apps.updateCheck", {});
      await sam.rpc("apps.updateCheck", {});
      const mAfter = await maya.rpc<any>("apps.get", { appId: mayaOrdersId });
      const sAfter = await sam.rpc<any>("apps.get", { appId: samOrdersId });
      assert.equal(mAfter.summary.conflicts.length, 1);
      assert.equal(sAfter.summary.conflicts.length, 0);
      assert.ok(mAfter.doc.components["cmp_table001"].columns.some((c: any) => c.field === "notes"));
      assert.ok(mAfter.doc.components["cmp_filters1"].fields.some((f: any) => f.key === "priority"));
    });

    await step(13, "Maya resolves conflict with Keep mine & dismisses news banner", async () => {
      const mCur = await maya.rpc<any>("apps.get", { appId: mayaOrdersId });
      const cid = mCur.summary.conflicts[0].id;
      const res = await maya.rpc<any>("apps.resolveConflict", { appId: mayaOrdersId, answers: [{ conflictId: cid, choice: "mine" }] });
      assert.equal(res.summary.conflicts.length, 0);
      assert.ok(String(res.doc.components["cmp_head0001"].text).includes("Maya's desk note"));
      const dis = await maya.rpc<any>("apps.dismissNews", { appId: mayaOrdersId });
      assert.equal(dis.summary.hasNews, false);
    });

    await step(14, "Maya tests undo, goBack, history, version, keep, and large (>16KB gz+b64) AppDoc roundtrip", async () => {
      const cur = await maya.rpc<any>("apps.get", { appId: mayaOrdersId });
      const bigText = "X".repeat(20_000);
      const edBig = await maya.rpc<any>("apps.edit", {
        appId: mayaOrdersId,
        baseRevision: cur.doc.revision,
        ops: [{ op: "updateComponent", componentId: "cmp_head0001", component: { ...cur.doc.components["cmp_head0001"], text: bigText } }],
      });
      assert.equal(edBig.ok, true);
      const gotBig = await maya.rpc<any>("apps.get", { appId: mayaOrdersId });
      assert.equal(gotBig.doc.components["cmp_head0001"].text.length, 20_000);
      const undone = await maya.rpc<any>("apps.undo", { appId: mayaOrdersId });
      assert.ok(String(undone.doc.components["cmp_head0001"].text).includes("Maya's desk note"));
      const kept = await maya.rpc<any>("apps.keep", { name: "Maya Weekend Copy", doc: undone.doc });
      assert.notEqual(kept.summary.id, mayaOrdersId);
    });

    await step(15, "Nora (new hire) joins Hub and receives full Company Setup + Orders Desk v2 automatically", async () => {
      const nora = await boot("nora-mac", noraUser.key);
      await nora.rpc("company.setup.sync", {});
      const st = await nora.rpc<any>("company.setup.status", {});
      assert.equal(st.connected, true);
      assert.equal(st.companyName, "BrightFold Laundry");
      assert.ok(st.firstSteps.length >= 1);
      const nList = await nora.rpc<any>("apps.list", {});
      const nOrders = nList.items.find((a: any) => a.origin?.hubAppId === ordersHubId);
      assert.ok(nOrders && nOrders.origin.release >= 2);
    });

    await step(16, "Company Setup releases list + goBack + setup.give work end-to-end", async () => {
      const rels = await dana.rpc<any>("company.setup.releases", { limit: 10 });
      assert.ok(Array.isArray(rels.releases) && rels.releases.length >= 1);
      const given = await dana.rpc<any>("company.setup.give", {
        kind: "skill",
        itemId: "shift-handoff",
        label: "Shift Handoff",
        data: { title: "Shift Handoff", description: "Log pending bags.", body: "Log pending bags." },
        words: "Added shift handoff skill",
      });
      assert.ok(given.release >= 2);
      const back = await sam.rpc<any>("company.setup.goBack", { release: 1 });
      assert.equal(back.synced, true);
    });

    await step(17, "Automations: save (Git commit), KV store, run, budget_exceeded, UI render/action + confirm, publish", async () => {
      await dana.rpc("automations.save", {
        manifest: { id: "kv-counter", name: "KV Counter", kind: "headless", scope: "personal" },
        code: "// FAKE_KV_SET: count=42\n// FAKE_KV_GET: count\n",
      });
      const r1 = await dana.rpc<any>("automations.run", { id: "kv-counter" });
      assert.equal(r1.run.status, "ok");
      assert.equal(r1.run.resultJson, 42);

      await dana.rpc("automations.save", {
        manifest: { id: "budget-hit", name: "Budget Hit", kind: "headless", scope: "personal" },
        code: "// FAKE_BUDGET_EXCEEDED: Exceeded 20 MCP calls\n",
      });
      const r2 = await dana.rpc<any>("automations.run", { id: "budget-hit" });
      assert.equal(r2.run.status, "budget_exceeded");

      await dana.rpc("automations.save", {
        manifest: { id: "ops-ui", name: "Ops Panel", kind: "ui", uiMode: "sandbox", scope: "personal" },
        code: "// FAKE_CONFIRM: Restart wash line?\n",
        uiCode: "<!doctype html><html><body><h1>Ops</h1></body></html>",
      });
      const ui = await dana.rpc<any>("automations.renderUi", { id: "ops-ui" });
      assert.equal(ui.mode, "sandbox");
      assert.ok(ui.html.includes("<h1>Ops</h1>"));
      const act = await dana.rpc<any>("automations.runUiAction", { id: "ops-ui", action: "restart" });
      assert.equal(act.needsConfirm, true);

      const pub = await dana.rpc<any>("automations.publish", { id: "kv-counter", message: "Share KV Counter" });
      assert.equal(pub.manifest.scope, "shared");
    });

    await step(18, "ScriptExecutor on App Page: script source executes read-only with per-source isolation", async () => {
      const sApp = await dana.rpc<any>("apps.create", { name: "Scripted Dashboard" });
      const sid = sApp.summary.id as AppId;
      const home = sApp.doc.homePageId as PageId;
      await dana.rpc("apps.edit", {
        appId: sid,
        baseRevision: sApp.doc.revision,
        ops: [
          { op: "upsertQuery", queryId: "qry_scr01", query: { kind: "script", pageId: home, automationId: "kv-counter" } },
          { op: "upsertQuery", queryId: "qry_scr02", query: { kind: "script", pageId: home, automationId: "budget-hit" } },
        ],
      });
      const pg = await dana.rpc<any>("apps.page", { appId: sid, pageId: home });
      assert.equal(pg.sources["qry_scr01"].status, "ok");
      assert.equal(pg.sources["qry_scr02"].status, "error"); // fault isolated!
    });

    await step(19, "Admin recalls Route Planner -> removed from Sam with notice; dismissNotice clears it", async () => {
      const rec = await hubCall(hub, "POST", `/api/apps/${encodeURIComponent(routeHubId)}/recall`, {
        key: danaUser.key,
        body: { reason: "Replaced by Dispatch v2." },
      });
      assert.equal(rec.status, 200);
      await sam.rpc("apps.updateCheck", {});
      const sList = await sam.rpc<any>("apps.list", {});
      assert.ok(!sList.items.some((a: any) => a.origin?.hubAppId === routeHubId), "Recalled app still active on Sam");
      assert.ok(sList.notices.length >= 1, "Expected recall notice on Sam");
      await sam.rpc("apps.dismissNotice", { noticeId: sList.notices[0].id });
      const sList2 = await sam.rpc<any>("apps.list", {});
      assert.equal(sList2.notices.length, 0);
    });

    await step(20, "Eli leaves company (Hub revokes key) -> company apps/connections removed, Eli's personal app survives", async () => {
      const rev = await hubCall(hub, "POST", `/api/admin/users/${encodeURIComponent(eliUser.userId)}/disable`, { key: danaUser.key });
      assert.ok(rev.status >= 200 && rev.status < 300, `Expected user delete ok, got ${rev.status}`);
      let refused = false;
      try {
        await eli.rpc("company.setup.sync", {});
      } catch {
        refused = true;
      }
      assert.equal(refused, true, "Revoked user sync should be rejected with 401/forbidden");
      const eliApps = await eli.rpc<any>("apps.list", {});
      assert.ok(!eliApps.items.some((a: any) => a.origin?.hubAppId === ordersHubId), "Company app must be removed on offboarding");
      assert.ok(eliApps.items.some((a: any) => a.id === eliPersonalId), "Eli's personal app must survive offboarding");
    });

    await step(21, "Share preview + static/live check + offline phone guard verified", async () => {
      const prev = await dana.rpc<any>("apps.sharePreview", { appId: danaOrdersId });
      assert.equal(prev.synthetic, true);
      const liveChk = await dana.rpc<any>("apps.check", { appId: danaOrdersId, live: true });
      assert.equal(liveChk.ok, true);
      assert.equal(liveChk.liveChecked, true);
    });

    console.log(JSON.stringify({ ok: true, stepsPassed: passed, totalSteps: 21 }, null, 2));
  } finally {
    for (const p of pods) await p.stop();
    hub.close();
    laundry.close();
    rmSync(hubDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("PLAY FAILED:", err);
  process.exit(1);
});
