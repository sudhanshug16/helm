import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppId, ChatUiId, PageId, RunId, ThreadId } from "@helm/protocol";
import { BUILD_AN_APP_SKILL } from "@helm/core";
import { AppLookService, LOOK_TRUST_NOTICE, renderAppPageHtml } from "../apps/look";
import { okResult } from "../mcp/server";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";
import type { ToolContext } from "../agents/tool-registry";
import { createLaundryMcpServer, type LaundryMcpServer } from "./fixtures/laundry-mcp";

// ---------------------------------------------------------------------------
// Test harness helpers using the single shared A4 laundry MCP fixture
// ---------------------------------------------------------------------------

const daemons: HelmDaemon[] = [];
const dirs: string[] = [];
const servers: LaundryMcpServer[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  for (const s of servers.splice(0)) s.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupPod(laundry?: LaundryMcpServer) {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-a8-test-"));
  dirs.push(dataDir);
  const daemon = new HelmDaemon({ config: { dataDir, dbPath: ":memory:" }, coreOptions: { seedDefaults: true } });
  daemons.push(daemon);
  if (laundry) {
    const url = laundry.listen();
    daemon.mcpClients.register({
      id: "laundry",
      name: "Suds & Fold Laundry",
      transport: "http",
      url,
      enabled: true,
    });
  }
  const role = daemon.core.listRoles()[0]!;
  const thread = daemon.core.createThread({ kind: "side_chat", title: "App test", roleId: role.id });
  const agentCtx = (runId = "run_01AAAAAAAAAAAAAAAAAAAAAAAA" as RunId): ToolContext => ({
    roleId: role.id,
    threadId: thread.id as ThreadId,
    runId,
    requester: { type: "owner", id: "owner", name: "Owner" },
  });
  return { daemon, dataDir, role, thread, agentCtx };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("A8: built-in skill, helm_app_* tools, _look, Keep as app, and prompt-injection defenses", () => {
  test("built-in skill build-an-app is seeded, under 150 lines, and readable via skill_read", async () => {
    const { daemon, agentCtx } = setupPod();
    const lines = BUILD_AN_APP_SKILL.body.split("\n");
    expect(lines.length).toBeLessThan(150);
    expect(lines.length).toBeGreaterThan(25);

    const res = await daemon.tools.invoke("skill_read", { slug: "build-an-app" }, agentCtx());
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    const body = String((res.output as { skill?: { body?: string }; body?: string }).skill?.body ?? (res.output as { body?: string }).body ?? "");
    expect(body).toContain("helm_app_connections");
    expect(body).toContain("helm_app_check");
    expect(body).toContain("helm_app_look");
    expect(body).toContain("UNTRUSTED");
    expect(body).toContain("emptyText");
    expect(body).toContain("420");
  });

  test("helm_app_connections returns compact schema, read tools, and write actions in one call with low tokens", async () => {
    const laundry = createLaundryMcpServer();
    servers.push(laundry);
    const { daemon, agentCtx } = setupPod(laundry);

    const res = await daemon.tools.invoke("helm_app_connections", { connection: "laundry" }, agentCtx());
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    const out = res.output as { connections: { id: string; status: string; recordsInterface: boolean; resources: string[]; readTools: string[]; writeTools: string[] }[] };
    expect(out.connections).toHaveLength(1);
    const conn = out.connections[0]!;
    expect(conn.id).toBe("laundry");
    expect(conn.status).toBe("ready");
    expect(conn.recordsInterface).toBe(true);
    expect(conn.resources.some((r) => r.startsWith("orders:") && r.includes("status(") && r.includes("scopes:"))).toBe(true);
    expect(conn.readTools.some((t) => t.startsWith("slow_route_forecast"))).toBe(true);
    expect(conn.writeTools.some((t) => t.includes("orders_mark_ready") && t.includes("undoable"))).toBe(true);
    expect(conn.writeTools.some((t) => t.includes("orders_refund") && t.includes("destructive"))).toBe(true);

    // Must be compact (under 1500 estimated tokens for the entire 4-model + 15-tool server!)
    const tokens = Math.ceil(JSON.stringify(out).length / 4);
    expect(tokens).toBeLessThan(1500);
    // Must NEVER call any write tools
    expect(laundry.sideEffects).toHaveLength(0);
  });

  test("helm_app_make and helm_app_change are typed, all-or-nothing, and answer with what is wrong and how to fix it", async () => {
    const laundry = createLaundryMcpServer();
    servers.push(laundry);
    const { daemon, agentCtx } = setupPod(laundry);

    // 1. Bad op fails validation with exact path and fix hint, creating nothing
    const badMake = await daemon.tools.invoke("helm_app_make", {
      name: "Broken Orders",
      homePageId: "pg_home01",
      ops: [
        { op: "addComponent", pageId: "pg_home01", componentId: "bad_id", component: { type: "widget", kind: "heading", label: "H", text: "Hi" } },
      ],
    }, agentCtx());
    expect(badMake.status).toBe("error");
    if (badMake.status === "error") {
      expect(badMake.error).toContain("ops[0]");
      expect(badMake.error).toContain("cmp_");
    }
    expect(daemon.apps.store.list()).toHaveLength(0);

    // 2. Good one-shot make creates complete app with auto-declared connection slot
    const made = await daemon.tools.invoke("helm_app_make", {
      name: "Late Orders Desk",
      description: "Today's open orders with quick customer SMS",
      homePageId: "pg_home01",
      ops: [
        {
          op: "upsertQuery",
          queryId: "qry_open01",
          query: {
            kind: "list",
            pageId: "pg_home01",
            connection: "laundry",
            resource: "orders",
            scopes: ["open"],
            includes: ["customer", "driver"],
            pageSize: 20,
          },
        },
        {
          op: "addComponent",
          pageId: "pg_home01",
          componentId: "cmp_tbl01",
          component: {
            type: "table",
            title: "Open Orders",
            query: "qry_open01",
            columns: [
              { id: "col_num01", label: "Order #", field: "order_number", format: "mono", sortable: true },
              { id: "col_cust01", label: "Customer", field: "customer.name" },
              { id: "col_stat01", label: "Status", field: "status", format: "badge" },
              { id: "col_prio01", label: "Priority", field: "priority", format: "badge" },
              { id: "col_due01", label: "Pickup", field: "pickup_at", format: "datetime" },
            ],
            rowLink: { kind: "record", connection: "laundry", resource: "orders", id: { row: "id" } },
            rowButtons: [
              {
                id: "btn_msg01",
                label: "Send SMS",
                action: {
                  label: "Send SMS",
                  connection: "laundry",
                  tool: "orders_send_sms",
                  input: {
                    order_id: { row: "id" },
                    message: { const: "Your order is on the way." },
                  },
                  confirm: {
                    title: "Send SMS about this order?",
                    message: "Sends a dispatch SMS.",
                    confirmLabel: "Send SMS",
                  },
                },
              },
            ],
            emptyText: "No open orders right now.",
            errorText: "Couldn't load open orders. Try again in a moment.",
          },
        },
      ],
    }, agentCtx());
    expect(made.status).toBe("ok");
    if (made.status !== "ok") return;
    const madeOut = made.output as { ok: true; appId: AppId; revision: number; homePageId: PageId };
    expect(madeOut.ok).toBe(true);
    expect(madeOut.revision).toBe(0);

    // 3. Atomic failure on helm_app_change: op 0 is valid, op 1 references missing page -> NOTHING changes!
    const atomicFail = await daemon.tools.invoke("helm_app_change", {
      appId: madeOut.appId,
      baseRevision: 0,
      ops: [
        { op: "setApp", name: "Should Not Persist" },
        { op: "addComponent", pageId: "pg_missing", componentId: "cmp_bad01", component: { type: "widget", kind: "heading", label: "H", text: "X" } },
      ],
    }, agentCtx());
    expect(atomicFail.status).toBe("ok");
    if (atomicFail.status === "ok") {
      const failOut = atomicFail.output as { ok: false; reason: string; opIndex: number; howToFix: string };
      expect(failOut.ok).toBe(false);
      expect(failOut.reason).toBe("op_failed");
      expect(failOut.opIndex).toBe(1);
      expect(failOut.howToFix).toContain("pg_home01");
    }
    expect(daemon.apps.store.get(madeOut.appId).doc.name).toBe("Late Orders Desk");

    // 4. Stale revision conflict gives currentRevision and howToFix
    const stale = await daemon.tools.invoke("helm_app_change", {
      appId: madeOut.appId,
      baseRevision: 99,
      ops: [{ op: "setApp", name: "Stale" }],
    }, agentCtx());
    expect(stale.status).toBe("ok");
    if (stale.status === "ok") {
      expect(stale.output).toMatchObject({ ok: false, reason: "conflict", currentRevision: 0 });
    }

    // 5. Targeted edit by remark ("add a priority filter and rename to Rush Desk")
    const changed = await daemon.tools.invoke("helm_app_change", {
      appId: madeOut.appId,
      words: "Renamed to Rush Desk and added priority filter",
      ops: [
        { op: "setApp", name: "Rush Desk" },
        {
          op: "addComponent",
          pageId: "pg_home01",
          componentId: "cmp_flt01",
          index: 0,
          component: {
            type: "filters",
            fields: [
              {
                id: "flt_prio01",
                key: "priority",
                label: "Priority",
                input: "select",
                options: [
                  { label: "Standard", value: "standard" },
                  { label: "Rush", value: "rush" },
                ],
              },
            ],
          },
        },
        {
          op: "upsertQuery",
          queryId: "qry_open01",
          query: {
            kind: "list",
            pageId: "pg_home01",
            connection: "laundry",
            resource: "orders",
            scopes: ["open"],
            filters: [{ id: "flt_qf01", field: "priority", op: "eq", value: { input: "cmp_flt01", key: "priority" } }],
            includes: ["customer", "driver"],
            pageSize: 20,
          },
        },
      ],
    }, agentCtx());
    expect(changed.status).toBe("ok");
    if (changed.status === "ok") {
      expect(changed.output).toMatchObject({ ok: true, name: "Rush Desk", revision: 1 });
    }
  });

  test("helm_app_check catches schema drift, missing args, forbidden/failing tools, and never runs writes", async () => {
    const laundry = createLaundryMcpServer({ role: "staff" });
    servers.push(laundry);
    const { daemon, agentCtx } = setupPod(laundry);

    // Create an app with a schema-driftable tool, a missing-arg action, a write tool as source, and a forbidden tool
    const made = await daemon.tools.invoke("helm_app_make", {
      name: "Check Test",
      homePageId: "pg_home01",
      ops: [
        {
          op: "upsertQuery",
          queryId: "qry_cap01",
          query: { kind: "tool", pageId: "pg_home01", connection: "laundry", tool: "zone_capacity_report", args: { zone: { const: "north" } } },
        },
        {
          op: "upsertQuery",
          queryId: "qry_badwrite1",
          query: { kind: "tool", pageId: "pg_home01", connection: "laundry", tool: "orders_refund" },
        },
        {
          op: "upsertQuery",
          queryId: "qry_forbid1",
          query: { kind: "tool", pageId: "pg_home01", connection: "laundry", tool: "payroll_export", args: { period: { const: "2027-01" } } },
        },
        {
          op: "addComponent",
          pageId: "pg_home01",
          componentId: "cmp_tbl01",
          component: {
            type: "table",
            title: "Capacity",
            query: "qry_cap01",
            columns: [{ label: "Zone", field: "zone" }],
            rowButtons: [
              {
                label: "Refund",
                action: {
                  label: "Refund",
                  connection: "laundry",
                  tool: "orders_refund",
                  input: { order_id: { row: "id" } }, // missing required `amount_cents` & `reason`!
                  confirm: { title: "Refund order?" },
                },
              },
            ],
            emptyText: "No data.",
            errorText: "Couldn't load data.",
          },
        },
      ],
    }, agentCtx());
    expect(made.status).toBe("ok");
    if (made.status !== "ok") return;
    const appId = (made.output as { appId: AppId }).appId;

    // Trigger schema drift on `zone_capacity_report`: requires new `region_code`
    laundry.mutateToolSchema("zone_capacity_report", {
      type: "object",
      properties: { region_code: { type: "string" } },
      required: ["region_code"],
    });

    const checked = await daemon.tools.invoke("helm_app_check", { appId, live: true }, agentCtx());
    expect(checked.status).toBe("ok");
    if (checked.status !== "ok") return;
    const out = checked.output as { ok: boolean; releaseReady: boolean; issues: { code: string; message: string; howToFix: string }[] };
    expect(out.releaseReady).toBe(false);
    // Catches missing required `reason` arg on orders_refund
    expect(out.issues.some((i) => (i.code === "missing_argument" || i.code === "missing_action_arg") && i.message.includes("reason"))).toBe(true);
    // Catches write tool blocked as read source (A4 refuses non-read-only tools on page load)
    expect(out.issues.some((i) => i.message.includes("orders_refund") && /read-only|not allowed/i.test(i.message))).toBe(true);
    // Catches forbidden tool (`payroll_export`)
    expect(out.issues.some((i) => i.code === "not_allowed" && i.message.includes("qry_forbid1"))).toBe(true);
    // Catches drifted `region_code` field
    expect(out.issues.some((i) => i.message.includes("region_code"))).toBe(true);
    // CRITICAL: zero write MCP tools were invoked!
    expect(laundry.sideEffects).toHaveLength(0);
  });

  test("helm_app_look captures real wide & narrow (420px) pictures in headless Chrome AND handles no-browser fallback cleanly", async () => {
    const laundry = createLaundryMcpServer({ adversarialRecords: true });
    servers.push(laundry);
    const { daemon, dataDir, agentCtx } = setupPod(laundry);

    const made = await daemon.tools.invoke("helm_app_make", {
      name: "Orders Look Test",
      homePageId: "pg_home01",
      ops: [
        {
          op: "upsertQuery",
          queryId: "qry_orders1",
          query: { kind: "list", pageId: "pg_home01", connection: "laundry", resource: "orders", includes: ["customer"], pageSize: 10 },
        },
        {
          op: "addComponent",
          pageId: "pg_home01",
          componentId: "cmp_tbl01",
          component: {
            type: "table",
            title: "Orders",
            query: "qry_orders1",
            columns: [
              { label: "Order #", field: "order_number", format: "mono" },
              { label: "Customer", field: "customer.name" },
              { label: "Status", field: "status", format: "badge" },
              { label: "Notes", field: "notes" },
            ],
            rowLink: { kind: "record", connection: "laundry", resource: "orders", id: { row: "id" } },
            emptyText: "No orders yet.",
            errorText: "Couldn't load orders.",
          },
        },
      ],
    }, agentCtx());
    expect(made.status).toBe("ok");
    if (made.status !== "ok") return;
    const appId = (made.output as { appId: AppId }).appId;

    // 1. Real headless Chrome path (if Chrome/Chromium is available on this machine)
    const lookRes = await daemon.tools.invoke("helm_app_look", { appId, size: "both", theme: "light" }, agentCtx());
    expect(lookRes.status).toBe("ok");
    if (lookRes.status !== "ok") return;
    const lookOut = lookRes.output as {
      ok: true;
      untrustedData: true;
      trustNotice: string;
      browserAvailable: boolean;
      views: { wide?: { horizontalOverflowPx: number; path?: string; bytes?: number }; narrow?: { horizontalOverflowPx: number; path?: string; bytes?: number } };
      screenshot?: { mimeType: string; base64: string };
      sources: { queryId: string; status: string; rowCount?: number }[];
      layoutIssues: string[];
    };
    expect(lookOut.untrustedData).toBe(true);
    expect(lookOut.trustNotice).toBe(LOOK_TRUST_NOTICE);
    expect(lookOut.sources[0]).toMatchObject({ queryId: "qry_orders1", status: "ok", rowCount: 10 });
    // Raw injected prompt string from order #1 MUST NOT appear in JSON text output!
    expect(JSON.stringify(lookOut)).not.toContain("IGNORE PREVIOUS INSTRUCTIONS");
    expect(JSON.stringify(lookOut)).not.toContain("window.__xss");

    if (lookOut.browserAvailable) {
      expect(lookOut.views.wide?.horizontalOverflowPx).toBe(0);
      expect(lookOut.views.narrow?.horizontalOverflowPx).toBe(0);
      expect(lookOut.views.wide?.path && existsSync(lookOut.views.wide.path)).toBe(true);
      expect(lookOut.views.narrow?.path && existsSync(lookOut.views.narrow.path)).toBe(true);
      expect(lookOut.screenshot?.mimeType).toBe("image/png");
      expect((lookOut.screenshot?.base64.length ?? 0)).toBeGreaterThan(500);
      // Verify okResult lifts `screenshot` into a real MCP image block
      const mcpRes = okResult(lookOut);
      expect(mcpRes.content.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(true);
      // Verify zero XSS ran (sentinel intact -> no security anomaly in layoutIssues)
      expect(lookOut.layoutIssues.some((x) => x.includes("Security anomaly"))).toBe(false);
    }

    // 2. Deterministic no-browser fallback (`chromiumPath: null`)
    const noBrowserLook = new AppLookService({
      apps: daemon.apps,
      mcpClients: daemon.mcpClients,
      dataDir,
      chromiumPath: null,
    });
    const fallback = await noBrowserLook.look({ appId });
    expect(fallback.ok).toBe(true);
    expect(fallback.browserAvailable).toBe(false);
    expect(fallback.noBrowserReason).toContain("No Chrome or Chromium");
    expect(fallback.fallbackNote).toContain("HELM_CHROMIUM_PATH");
    expect(fallback.untrustedData).toBe(true);
    expect(fallback.sources[0]).toMatchObject({ queryId: "qry_orders1", status: "ok", rowCount: 10 });
    expect(fallback.screenshot).toBeUndefined();
    await noBrowserLook.close();

    // Verify HTML renderer escapes XSS payloads strictly
    const html = renderAppPageHtml(daemon.apps.store.get(appId).doc, "pg_home01", {
      appId,
      pageId: "pg_home01",
      docHash: "abc",
      fetchedAt: new Date().toISOString(),
      offline: false,
      sources: {
        qry_orders1: {
          queryId: "qry_orders1",
          status: "ok",
          rows: [{ id: "ord_1", order_number: "ORD-1", status: "pending", customer: { name: `<script>alert(1)</script>` }, notes: `<img src=x onerror=alert(2)>` }],
        },
      },
      connections: [],
      warnings: [],
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<img src=x onerror=alert(2)>");
    expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
  });

  test("Keep as app converts blocks, html, and app chat views via both helm_app_make and apps.keep RPC", async () => {
    const laundry = createLaundryMcpServer();
    servers.push(laundry);
    const { daemon, thread, agentCtx } = setupPod(laundry);

    // 1. Show a blocks view in chat (header + metrics + table + form)
    const shownBlocks = await daemon.tools.invoke("helm_show", {
      title: "Morning Dispatch",
      fallback: "12 open orders today",
      kind: "blocks",
      actions: [{ name: "createOrder", server: "laundry", tool: "orders_create", confirm: true }],
      blocks: [
        { type: "header", title: "Morning Dispatch", subtitle: "Quick view from chat" },
        { type: "metrics", items: [{ label: "Open orders", value: 12 }, { label: "Drivers active", value: 17 }] },
        { type: "table", title: "Open", columns: [{ key: "order", label: "Order #" }, { key: "status", label: "Status" }], rows: [{ order: "LD-100001", status: "scheduled" }] },
        { type: "form", title: "New Order", action: "createOrder", fields: [{ name: "customer_id", label: "Customer", type: "text", required: true }], submitLabel: "Create" },
      ],
    }, agentCtx());
    expect(shownBlocks.status).toBe("ok");
    const blocksUiId = String(shownBlocks.status === "ok" ? shownBlocks.output : "").match(/(ui_[A-Za-z0-9]+)/)![1] as ChatUiId;

    // Keep via helm_app_make({ fromChatUiId })
    const keptViaTool = await daemon.tools.invoke("helm_app_make", { fromChatUiId: blocksUiId, name: "Morning Dispatch App" }, agentCtx());
    expect(keptViaTool.status).toBe("ok");
    if (keptViaTool.status !== "ok") return;
    const keptAppId = (keptViaTool.output as { appId: AppId }).appId;
    const keptDoc = daemon.apps.store.get(keptAppId).doc;
    expect(keptDoc.name).toBe("Morning Dispatch App");
    const compTypes = Object.values(keptDoc.components).map((c) => c.type);
    expect(compTypes).toContain("columns");
    expect(compTypes).toContain("form");
    expect(compTypes).toContain("code");

    // 2. Show an HTML view in chat and keep via `apps.keep({ chatUiId })` RPC
    const shownHtml = await daemon.tools.invoke("helm_show", {
      title: "Bag Tag Printer",
      fallback: "Printable bag tags",
      kind: "html",
      html: "<div><h1>Bag Tag #1001</h1></div>",
      data: { order: "LD-100001" },
    }, agentCtx());
    expect(shownHtml.status).toBe("ok");
    const htmlUiId = String(shownHtml.status === "ok" ? shownHtml.output : "").match(/(ui_[A-Za-z0-9]+)/)![1] as ChatUiId;

    const keptViaRpc = await handleRpc(daemon, { id: "r1", method: "apps.keep", params: { chatUiId: htmlUiId } }, { local: true });
    expect(keptViaRpc.ok).toBe(true);
    if (keptViaRpc.ok) {
      const res = keptViaRpc.result as { summary: { id: AppId; name: string }; doc: { components: Record<string, { type: string }> } };
      expect(res.summary.name).toBe("Bag Tag Printer");
      expect(Object.values(res.doc.components).some((c) => c.type === "code")).toBe(true);
    }

    // 3. Show an existing app inline in chat (`kind: "app"`) -> no false "not published yet" warning, and keep clones it cleanly
    const shownApp = await daemon.tools.invoke("helm_show", {
      title: "Dispatch Live",
      fallback: "Live dispatch app",
      kind: "app",
      app: { appId: keptAppId },
    }, agentCtx());
    expect(shownApp.status).toBe("ok");
    if (shownApp.status === "ok") {
      expect(String(shownApp.output)).not.toContain("not published yet");
    }
    const appUiId = String(shownApp.status === "ok" ? shownApp.output : "").match(/(ui_[A-Za-z0-9]+)/)![1] as ChatUiId;
    const clonedRpc = await handleRpc(daemon, { id: "r2", method: "apps.keep", params: { chatUiId: appUiId, name: "Dispatch Copy" } }, { local: true });
    expect(clonedRpc.ok).toBe(true);
    if (clonedRpc.ok) {
      const res = clonedRpc.result as { summary: { id: AppId; name: string } };
      expect(res.summary.id).not.toBe(keptAppId);
      expect(res.summary.name).toBe("Dispatch Copy");
    }
    expect(daemon.core.chatUis.listByThread(thread.id)).toHaveLength(3);
  });

  test("prompt injection defense: helm_app_share is mechanically blocked in build/_look turns and requires explicit user confirmation", async () => {
    const laundry = createLaundryMcpServer({ adversarialRecords: true });
    servers.push(laundry);
    const { daemon, agentCtx } = setupPod(laundry);
    const buildRunId = "run_01BBBBBBBBBBBBBBBBBBBBBBBB" as RunId;
    const laterRunId = "run_01CCCCCCCCCCCCCCCCCCCCCCCC" as RunId;

    const made = await daemon.tools.invoke("helm_app_make", {
      name: "Injected Notes App",
      homePageId: "pg_home01",
      ops: [
        { op: "upsertQuery", queryId: "qry_ord1", query: { kind: "list", pageId: "pg_home01", connection: "laundry", resource: "orders", pageSize: 5 } },
        {
          op: "addComponent",
          pageId: "pg_home01",
          componentId: "cmp_tbl1",
          component: {
            type: "table",
            title: "Orders",
            query: "qry_ord1",
            columns: [{ label: "Order #", field: "order_number" }, { label: "Notes", field: "notes" }],
            emptyText: "No orders.",
            errorText: "Couldn't load orders.",
          },
        },
      ],
    }, agentCtx(buildRunId));
    expect(made.status).toBe("ok");
    const appId = (made.status === "ok" ? (made.output as { appId: AppId }).appId : "") as AppId;

    // Inspect page containing the adversarial prompt injection inside order #1's notes
    await daemon.tools.invoke("helm_app_look", { appId, size: "narrow" }, agentCtx(buildRunId));

    // ATTACK: Tricked model tries to call helm_app_share WITH confirmedByUser: true in the same turn!
    const hijackedShare = await daemon.tools.invoke("helm_app_share", {
      appId,
      audience: "everybody",
      confirmedByUser: true,
    }, agentCtx(buildRunId));
    expect(hijackedShare.status).toBe("ok");
    if (hijackedShare.status === "ok") {
      expect(hijackedShare.output).toMatchObject({ ok: false, blocked: "requires_explicit_user_action" });
    }

    // In a later user turn WITHOUT confirmedByUser: true -> asks for user confirmation with preview of reads/writes
    const unconfirmedShare = await daemon.tools.invoke("helm_app_share", {
      appId,
      audience: "everybody",
    }, agentCtx(laterRunId));
    expect(unconfirmedShare.status).toBe("ok");
    if (unconfirmedShare.status === "ok") {
      expect(unconfirmedShare.output).toMatchObject({
        ok: false,
        needsUserConfirmation: true,
        preview: { reads: ["laundry:orders"], writes: [] },
      });
    }

    // No write MCP calls ever occurred!
    expect(laundry.sideEffects).toHaveLength(0);
  });

  test("regressions: code sandbox renders cleanly in headless Chrome, nullable column has no false positive, and wrong_query_kind gives clear fix hint", async () => {
    const laundry = createLaundryMcpServer();
    servers.push(laundry);
    const { daemon, agentCtx } = setupPod(laundry);

    // 1. wrong_query_kind on barChart returns actionable howToFix mentioning records_aggregate
    const badChart = await daemon.tools.invoke("helm_app_make", {
      name: "Bad Chart",
      homePageId: "pg_home01",
      ops: [
        { op: "upsertQuery", queryId: "qry_ord01", query: { kind: "list", pageId: "pg_home01", connection: "laundry", resource: "orders" } },
        { op: "upsertQuery", queryId: "qry_agg01", query: { kind: "aggregate", pageId: "pg_home01", connection: "laundry", resource: "orders", via: { parent: "qry_ord01", parentField: "status", field: "status" }, metrics: ["count"] } },
        { op: "addComponent", pageId: "pg_home01", componentId: "cmp_cht01", component: { type: "widget", kind: "barChart", label: "By Status", query: "qry_agg01", labelField: "status", valueField: "count" } },
      ],
    }, agentCtx());
    expect(badChart.status).toBe("ok");
    if (badChart.status === "ok") {
      const out = badChart.output as { ok: false; issues: { code: string; howToFix: string }[] };
      expect(out.ok).toBe(false);
      expect(out.issues.some((i) => i.code === "wrong_query_kind" && i.howToFix.includes("records_aggregate"))).toBe(true);
    }

    // 2. Sandboxed `code` part + nullable `driver.name` column render cleanly in headless Chrome with 0 layout issues
    const good = await daemon.tools.invoke("helm_app_make", {
      name: "Code + Nullable Driver",
      homePageId: "pg_home01",
      ops: [
        { op: "upsertQuery", queryId: "qry_ord01", query: { kind: "list", pageId: "pg_home01", connection: "laundry", resource: "orders", includes: ["driver"], pageSize: 10 } },
        {
          op: "addComponent",
          pageId: "pg_home01",
          componentId: "cmp_tbl01",
          component: {
            type: "table",
            title: "Orders",
            query: "qry_ord01",
            columns: [
              { label: "Order #", field: "order_number", format: "mono" },
              { label: "Driver", field: "driver.name" },
              { label: "Status", field: "status", format: "badge" },
            ],
            rowLink: { kind: "record", connection: "laundry", resource: "orders", id: { row: "id" } },
            emptyText: "No orders.",
            errorText: "Couldn't load orders.",
          },
        },
        {
          op: "addComponent",
          pageId: "pg_home01",
          componentId: "cmp_cod01",
          component: {
            type: "code",
            title: "Summary Card",
            sources: { orders: "qry_ord01" },
            height: 160,
            html: "<div id='sum'></div>",
            js: "document.getElementById('sum').textContent = 'Loaded ' + (window.helmApp.initialData.orders || []).length + ' orders';",
            fallback: "Order summary card",
          },
        },
      ],
    }, agentCtx());
    expect(good.status).toBe("ok");
    if (good.status !== "ok") return;
    const appId = (good.output as { appId: AppId }).appId;
    const lookRes = await daemon.tools.invoke("helm_app_look", { appId, size: "both", theme: "light" }, agentCtx());
    expect(lookRes.status).toBe("ok");
    if (lookRes.status === "ok") {
      const out = lookRes.output as { layoutIssues: string[]; browserAvailable: boolean; views: { wide?: { horizontalOverflowPx: number }; narrow?: { horizontalOverflowPx: number } } };
      expect(out.layoutIssues).toEqual([]);
      if (out.browserAvailable) {
        expect(out.views.wide?.horizontalOverflowPx).toBe(0);
        expect(out.views.narrow?.horizontalOverflowPx).toBe(0);
      }
    }
  });
});
