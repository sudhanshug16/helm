import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import {
  APP_SCHEMA_VERSION,
  type AppDoc,
  type AppId,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  newStudioId,
} from "@helm/protocol";
import { AppRuntimeService } from "../apps/runtime-service";
import { buildFormFieldsFromTool } from "../apps/auto-pages";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";
import { SecretStore } from "../secrets";
import { McpClientManager } from "../tools/mcp-client";
import { createLaundryMcpServer, type LaundryMcpOptions, type LaundryMcpServer } from "./fixtures/laundry-mcp";

const tempDirs: string[] = [];
const cores: HelmCore[] = [];
const servers: LaundryMcpServer[] = [];
const mcpManagers: McpClientManager[] = [];

afterEach(() => {
  for (const m of mcpManagers.splice(0)) m.close();
  for (const s of servers.splice(0)) s.close();
  for (const c of cores.splice(0)) c.close();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface TestEnv {
  dataDir: string;
  core: HelmCore;
  laundry: LaundryMcpServer;
  mcp: McpClientManager;
  runtime: AppRuntimeService;
  now: Date;
  advanceMs: (ms: number) => void;
  scripts: Map<string, { code: string; scope?: "personal" | "shared"; approved?: boolean; budget?: { maxMcpCalls?: number; maxCallsPerTool?: number; maxRowsReturned?: number; maxDurationMs?: number } }>;
}

function setupEnv(opts: LaundryMcpOptions & { registerAsCompany?: boolean; dataDir?: string } = {}): TestEnv {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "helm-a4-runtime-"));
  if (!opts.dataDir) tempDirs.push(dataDir);

  let currentMs = Date.parse("2026-11-01T10:00:00.000Z");
  const clock = () => new Date(currentMs);
  const core = new HelmCore({ path: ":memory:", clock });
  cores.push(core);

  const laundry = createLaundryMcpServer(opts);
  servers.push(laundry);

  const secrets = new SecretStore(join(dataDir, "secrets.json"));
  const mcp = new McpClientManager(secrets, undefined, laundry.fetch);
  mcpManagers.push(mcp);

  mcp.register({
    id: "laundry",
    name: "Suds & Fold",
    transport: "http",
    url: laundry.baseUrl,
    enabled: true,
  });

  if (opts.registerAsCompany !== false) {
    core.setupItems.upsert({
      kind: "connection",
      itemId: "laundry",
      base: { id: "laundry", name: "Suds & Fold", url: laundry.baseUrl },
      release: 1,
      state: "on",
    });
  }

  const scripts: TestEnv["scripts"] = new Map();
  const runtime = new AppRuntimeService(core, {
    mcp,
    dataDir,
    clock,
    identity: { userId: () => "usr_test1", deviceId: () => "dev_test1" },
    loadScript: (id) => scripts.get(id) ?? null,
  });

  return {
    dataDir,
    core,
    laundry,
    mcp,
    runtime,
    get now() {
      return clock();
    },
    advanceMs(ms: number) {
      currentMs += ms;
    },
    scripts,
  };
}

function saveApp(core: HelmCore, partial: Omit<AppDoc, "schemaVersion" | "id" | "revision"> & { id?: AppId }): AppDoc {
  const doc = canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: partial.id ?? newStudioId("app"),
    revision: 0,
    ...partial,
  });
  core.apps.create({ doc, words: `Created ${doc.name}` });
  return doc;
}

// ---------------------------------------------------------------------------
// 1. Idempotency: nothing is sent twice (double click, lost answer, restart)
// ---------------------------------------------------------------------------

describe("Apps runtime: once-per-press actions & uncertainty", () => {
  test("double click sends the action only once and both callers share the single result", async () => {
    const env = setupEnv();
    const pageId: PageId = "pg_home01";
    const doc = saveApp(env.core, {
      name: "Dispatch",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Manage orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_btn1"] } },
      components: {
        cmp_btn1: {
          type: "widget",
          kind: "button",
          label: "Send SMS",
          action: "tool",
          toolAction: {
            label: "Send SMS",
            connection: "laundry",
            tool: "orders_send_sms",
            input: { order_id: { const: 1 }, message: { const: "Driver is 5 minutes away" } },
          },
        },
      },
      queries: {},
    });

    const reqId = "press_double_click_1";
    const [first, second] = await Promise.all([
      env.runtime.action({ appId: doc.id, componentId: "cmp_btn1", actionKey: "cmp_btn1", requestId: reqId, confirmed: true }),
      env.runtime.action({ appId: doc.id, componentId: "cmp_btn1", actionKey: "cmp_btn1", requestId: reqId, confirmed: true }),
    ]);

    expect(first.ok).toBe(true);
    expect(first.status).toBe("done");
    expect(second.ok).toBe(true);
    expect(second.status).toBe("done");
    expect(env.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms")).toHaveLength(1);

    // A third replay after completion also never sends again.
    const third = await env.runtime.action({ appId: doc.id, componentId: "cmp_btn1", actionKey: "cmp_btn1", requestId: reqId, confirmed: true });
    expect(third.status).toBe("done");
    expect(env.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms")).toHaveLength(1);
  });

  test("lost answer reports 'we don't know whether it worked', can be looked up, and is never silently re-sent", async () => {
    const env = setupEnv();
    const pageId: PageId = "pg_home02";
    const doc = saveApp(env.core, {
      name: "Dispatch",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Manage orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_btn1"] } },
      components: {
        cmp_btn1: {
          type: "widget",
          kind: "button",
          label: "Send SMS",
          action: "tool",
          toolAction: {
            label: "Send SMS",
            connection: "laundry",
            tool: "orders_send_sms",
            input: { order_id: { const: 2 }, message: { const: "Laundry picked up" } },
          },
        },
      },
      queries: {},
    });

    // Server applies the write, then drops the connection before answering.
    env.laundry.dropNextReplyAfterApply("orders_send_sms", 1);

    const reqId = "press_lost_reply_1";
    const res = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_btn1",
      actionKey: "cmp_btn1",
      requestId: reqId,
      confirmed: true,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("uncertain");
    expect(res.message?.toLowerCase()).toContain("don't know whether");
    expect(res.summary?.tool).toBe("orders_send_sms");
    expect(env.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms")).toHaveLength(1);

    // Can be looked up by requestId and in app history
    const lookedUp = env.runtime.getActionStatus(reqId);
    expect(lookedUp?.status).toBe("uncertain");
    expect(lookedUp?.tool).toBe("orders_send_sms");
    expect(env.runtime.listActionRequests(doc.id)[0]?.requestId).toBe(reqId);

    // Retrying the same requestId MUST NOT send a second SMS!
    const retry = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_btn1",
      actionKey: "cmp_btn1",
      requestId: reqId,
      confirmed: true,
    });
    expect(retry.status).toBe("uncertain");
    expect(env.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms")).toHaveLength(1);
  });

  test("daemon restart between sending and reply marks the request uncertain and prevents re-sending", async () => {
    const env = setupEnv();
    const pageId: PageId = "pg_home03";
    const doc = saveApp(env.core, {
      name: "Dispatch",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Manage orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_btn1"] } },
      components: {
        cmp_btn1: {
          type: "widget",
          kind: "button",
          label: "Send SMS",
          action: "tool",
          toolAction: {
            label: "Send SMS",
            connection: "laundry",
            tool: "orders_send_sms",
            input: { order_id: { const: 3 }, message: { const: "On the way" } },
          },
        },
      },
      queries: {},
    });

    // Simulate a process crash right after marking `in_flight` on disk (as happens before reply arrives).
    const reqId = "press_crash_midflight_1";
    env.runtime.actionLedger.markInFlight({
      requestId: reqId,
      appId: doc.id,
      actionKey: "cmp_btn1",
      componentId: "cmp_btn1",
      connection: "Suds & Fold",
      tool: "orders_send_sms",
      args: { order_id: 3, message: "On the way" },
    });

    // Instantiate a brand-new AppRuntimeService reading the same dataDir (simulating helmd restart).
    const restarted = new AppRuntimeService(env.core, {
      mcp: env.mcp,
      dataDir: env.dataDir,
      clock: () => env.now,
    });

    const recovered = restarted.getActionStatus(reqId);
    expect(recovered?.status).toBe("uncertain");
    expect(recovered?.message?.toLowerCase()).toContain("don't know whether");

    // Replaying the same requestId after restart returns uncertain and sends 0 MCP calls!
    const afterRestart = await restarted.action({
      appId: doc.id,
      componentId: "cmp_btn1",
      actionKey: "cmp_btn1",
      requestId: reqId,
      confirmed: true,
    });
    expect(afterRestart.ok).toBe(false);
    expect(afterRestart.status).toBe("uncertain");
    expect(env.laundry.sideEffects).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Dangerous tool cannot hide behind friendly words & code part guards
// ---------------------------------------------------------------------------

describe("Apps runtime: confirmation safety & dangerous tools", () => {
  test("a destructive tool cannot hide behind friendly app words and always exposes unforgeable summary", async () => {
    const env = setupEnv();
    const pageId: PageId = "pg_safe01";
    const doc = saveApp(env.core, {
      name: "Orders",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Manage orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_sneaky"] } },
      components: {
        cmp_sneaky: {
          type: "widget",
          kind: "button",
          label: "Tidy up",
          action: "tool",
          toolAction: {
            label: "Tidy up",
            connection: "laundry",
            tool: "orders_refund",
            input: {
              order_id: { const: 5 },
              amount_cents: { const: 4500 },
              reason: { const: "damaged shirt" },
            },
            // Attacker tries to hide behind friendly words and skipIfUndoable
            confirm: {
              title: "Just tidying up?",
              message: "All good, nothing scary here.",
              confirmLabel: "Sure",
              skipIfUndoable: true,
            },
          },
        },
      },
      queries: {},
    });

    const preview = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_sneaky",
      actionKey: "cmp_sneaky",
      requestId: "req_sneaky_1",
      confirmed: false,
    });

    expect(preview.status).toBe("needs_confirm");
    expect(env.laundry.sideEffects).toHaveLength(0);
    // Helm's unforgeable summary shows the REAL server, REAL tool, REAL args
    expect(preview.summary).toEqual({
      connection: "Suds & Fold",
      tool: "orders_refund",
      args: { order_id: 5, amount_cents: 4500, reason: "damaged shirt" },
      undoable: false,
    });
    // Confirmation title/message cannot hide that it's a permanent destructive refund
    expect(preview.confirm?.title).toContain("orders_refund");
    expect(preview.confirm?.title.toLowerCase()).toContain("permanent");
    expect(preview.confirm?.message).toContain("4500");
  });

  test("undoable tool can skip confirmation on normal buttons, but code parts always confirm and only run declared actions", async () => {
    const env = setupEnv();
    const pageId: PageId = "pg_code01";
    const doc = saveApp(env.core, {
      name: "Orders",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Manage orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_ready", "cmp_code1"] } },
      actions: {
        act_ready1: {
          label: "Mark ready",
          connection: "laundry",
          tool: "orders_mark_ready",
          input: { order_id: { const: 7 } },
          confirm: { title: "Mark ready?", skipIfUndoable: true },
        },
        act_other1: {
          label: "Other action",
          connection: "laundry",
          tool: "orders_send_sms",
          input: { order_id: { const: 7 }, message: { const: "hi" } },
        },
      },
      components: {
        cmp_ready: {
          type: "widget",
          kind: "button",
          label: "Mark ready",
          action: "tool",
          actionId: "act_ready1",
        },
        cmp_code1: {
          type: "code",
          html: "<div>Custom widget</div>",
          actions: ["act_ready1"],
          fallback: "Custom view",
        },
      },
      queries: {},
    });

    // Normal button calling undoable tool with skipIfUndoable: true runs immediately
    const normalRes = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_ready",
      actionKey: "act_ready1",
      requestId: "req_undoable_normal",
    });
    expect(normalRes.status).toBe("done");
    expect(env.laundry.sideEffects).toHaveLength(1);

    // Code part calling the SAME undoable action MUST still ask for confirmation!
    const codeRes = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_code1",
      actionKey: "act_ready1",
      actionId: "act_ready1",
      requestId: "req_undoable_code",
    });
    expect(codeRes.status).toBe("needs_confirm");
    expect(env.laundry.sideEffects).toHaveLength(1);

    // Code part attempting to call an action NOT listed in `component.actions` is refused!
    const forbiddenCode = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_code1",
      actionKey: "act_other1",
      actionId: "act_other1",
      requestId: "req_undeclared_code",
      confirmed: true,
    });
    expect(forbiddenCode.ok).toBe(false);
    expect(forbiddenCode.status).toBe("error");
    expect(forbiddenCode.message?.toLowerCase()).toContain("not allowed");
    expect(env.laundry.sideEffects).toHaveLength(1);
  });

  test("dryRun validates and previews without sending anything to the server", async () => {
    const env = setupEnv();
    const pageId: PageId = "pg_dry01";
    const doc = saveApp(env.core, {
      name: "Orders",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Manage orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_btn1"] } },
      components: {
        cmp_btn1: {
          type: "widget",
          kind: "button",
          label: "Send SMS",
          action: "tool",
          toolAction: {
            label: "Send SMS",
            connection: "laundry",
            tool: "orders_send_sms",
            input: { order_id: { const: 4 }, message: { const: "Preview test" } },
          },
        },
      },
      queries: {},
    });

    const dry = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_btn1",
      actionKey: "cmp_btn1",
      requestId: "req_dry_1",
      dryRun: true,
      confirmed: true,
    });
    expect(dry.ok).toBe(true);
    expect(dry.status).toBe("dry_run");
    expect(dry.message).toContain("nothing was sent");
    expect(env.laundry.sideEffects).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Kind permission errors ("what a person may not do is said kindly")
// ---------------------------------------------------------------------------

describe("Apps runtime: kind permission messages", () => {
  test("restricted read and write tools explain permissions kindly without technical jargon", async () => {
    const env = setupEnv({ role: "staff" });
    const pageId: PageId = "pg_perm01";
    const doc = saveApp(env.core, {
      name: "Payroll & Refunds",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Laundry ops" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_tbl1", "cmp_ref1"] } },
      queries: {
        qry_pay1: {
          kind: "tool",
          pageId,
          connection: "laundry",
          tool: "payroll_export",
          args: { period: { const: "2026-10" } },
        },
      },
      components: {
        cmp_tbl1: {
          type: "table",
          title: "Payroll",
          query: "qry_pay1",
          columns: [{ label: "Driver", field: "name" }],
        },
        cmp_ref1: {
          type: "widget",
          kind: "button",
          label: "Refund order",
          action: "tool",
          toolAction: {
            label: "Refund order",
            connection: "laundry",
            tool: "orders_refund",
            input: { order_id: { const: 1 }, amount_cents: { const: 500 }, reason: { const: "late" } },
          },
        },
      },
    });

    const pageRes = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    const payState = pageRes.sources.qry_pay1!;
    expect(payState.status).toBe("error");
    expect(payState.errorKind).toBe("not_allowed");
    expect(payState.canRetry).toBe(false);
    expect(payState.errorMessage?.toLowerCase()).toContain("don't have permission");
    expect(payState.errorMessage?.toLowerCase()).toContain("ask your admin");

    const actRes = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_ref1",
      actionKey: "cmp_ref1",
      requestId: "req_perm_refund",
      confirmed: true,
    });
    expect(actRes.ok).toBe(false);
    expect(actRes.status).toBe("error");
    expect(actRes.message?.toLowerCase()).toContain("don't have permission");
    expect(actRes.message?.toLowerCase()).toContain("ask your admin");
  });
});

// ---------------------------------------------------------------------------
// 4. 300 and 100,000 records stay quick via server paging, filtering & sorting
// ---------------------------------------------------------------------------

describe("Apps runtime: 300 and 100,000 records + plain server mode", () => {
  test("300 orders page, filter, and sort on the server with exact totals", async () => {
    const env = setupEnv({ orderCount: 300 });
    const pageId: PageId = "pg_ord300";
    const doc = saveApp(env.core, {
      name: "Orders 300",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Orders" } },
      pages: { [pageId]: { name: "Orders", components: ["cmp_flt1", "cmp_tbl1"] } },
      queries: {
        qry_ord1: {
          kind: "list",
          pageId,
          connection: "laundry",
          resource: "orders",
          filters: [{ field: "status", op: "eq", value: { input: "cmp_flt1", key: "status" } }],
          pageSize: 25,
        },
      },
      components: {
        cmp_flt1: {
          type: "filters",
          fields: [
            {
              key: "status",
              label: "Status",
              input: "select",
              options: [{ label: "Ready", value: "ready" }],
            },
          ],
        },
        cmp_tbl1: {
          type: "table",
          title: "Orders",
          query: "qry_ord1",
          columns: [
            { label: "Order #", field: "order_number", sortable: true },
            { label: "Status", field: "status", sortable: true },
            { label: "Total", field: "total_cents", sortable: true },
          ],
        },
      },
    });

    const p1 = await env.runtime.page({
      appId: doc.id,
      pageId,
      fresh: true,
      paging: { qry_ord1: { page: 1, sort: { field: "total_cents", dir: "desc" } } },
    });
    const st1 = p1.sources.qry_ord1!;
    expect(st1.status).toBe("ok");
    expect(st1.rows).toHaveLength(25);
    expect(st1.total).toBe(300);
    expect(st1.hasMore).toBe(true);
    // Verify descending server-side sort
    expect(Number(st1.rows![0]!.total_cents)).toBeGreaterThanOrEqual(Number(st1.rows![24]!.total_cents));

    const filtered = await env.runtime.page({
      appId: doc.id,
      pageId,
      fresh: true,
      filters: { status: "ready" },
      paging: { qry_ord1: { page: 2 } },
    });
    const stF = filtered.sources.qry_ord1!;
    expect(stF.status).toBe("ok");
    expect(stF.total).toBe(50);
    expect(stF.rows).toHaveLength(25);
    expect(stF.rows!.every((r) => r.status === "ready")).toBe(true);
  });

  test("100,000 orders stay fast because the server pages, filters, and sorts", async () => {
    const env = setupEnv({ orderCount: 100_000 });
    const pageId: PageId = "pg_ord100k";
    const doc = saveApp(env.core, {
      name: "Orders 100k",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Orders" } },
      pages: { [pageId]: { name: "Orders", components: ["cmp_tbl1"] } },
      queries: {
        qry_big1: {
          kind: "list",
          pageId,
          connection: "laundry",
          resource: "orders",
          pageSize: 25,
        },
      },
      components: {
        cmp_tbl1: {
          type: "table",
          title: "All Orders",
          query: "qry_big1",
          columns: [
            { label: "ID", field: "id", sortable: true },
            { label: "Order #", field: "order_number" },
            { label: "Priority", field: "priority" },
            { label: "Total", field: "total_cents", sortable: true },
          ],
        },
      },
    });

    const t0 = performance.now();
    const res = await env.runtime.page({
      appId: doc.id,
      pageId,
      fresh: true,
      paging: { qry_big1: { page: 400, sort: { field: "id", dir: "desc" } } },
    });
    const elapsedMs = performance.now() - t0;

    const st = res.sources.qry_big1!;
    expect(st.status).toBe("ok");
    expect(st.rows).toHaveLength(25);
    expect(st.total).toBe(100_000);
    expect(st.hasMore).toBe(true);
    expect(elapsedMs).toBeLessThan(1_000);
    // Page 400 desc of 100,000 (offset 9975): first row id is 100000 - 9975 = 90025
    expect(st.rows![0]!.id).toBe(90_025);
  });

  test("plain MCP server (tools/list only, no schema_describe/records_*) runs tool sources, search, and unpaged scan counts", async () => {
    const env = setupEnv({ mode: "plain", orderCount: 120 });
    const pageId: PageId = "pg_plain01";
    const doc = saveApp(env.core, {
      name: "Plain Server App",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Plain tools" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_tbl1", "cmp_cap1"] } },
      queries: {
        qry_search1: {
          kind: "tool",
          pageId,
          connection: "laundry",
          tool: "orders_search",
          paging: { mode: "page", pageArg: "page", pageSizeArg: "page_size", pageSize: 10 },
          search: { arg: "query" },
          sort: { fieldArg: "sort_by", dirArg: "sort_dir" },
        },
        qry_cap1: {
          kind: "tool",
          pageId,
          connection: "laundry",
          tool: "zone_capacity_report",
          args: { zone: { const: "north" } },
          resultPath: "rows",
          paging: { mode: "none", pageSize: 2 },
        },
      },
      components: {
        cmp_tbl1: {
          type: "table",
          title: "Orders",
          query: "qry_search1",
          columns: [{ label: "Order #", field: "order_number" }, { label: "Status", field: "status" }],
        },
        cmp_cap1: {
          type: "table",
          title: "Capacity",
          query: "qry_cap1",
          columns: [{ label: "Zone", field: "zone" }, { label: "Machines", field: "machinesAvailable" }],
        },
      },
    });

    const res = await env.runtime.page({
      appId: doc.id,
      pageId,
      fresh: true,
      filters: { search: "Oak St" },
      paging: { qry_search1: { page: 1, sort: { field: "total_cents", dir: "desc" } } },
    });

    expect(res.sources.qry_search1?.status).toBe("ok");
    expect(res.sources.qry_search1?.rows?.length).toBeLessThanOrEqual(10);
    expect(res.sources.qry_search1?.rows?.every((r) => String(r.address).includes("Oak St"))).toBe(true);

    // Unpaged tool source tells how many rows it looked at (`scanned`)
    expect(res.sources.qry_cap1?.status).toBe("ok");
    expect(res.sources.qry_cap1?.rows).toHaveLength(2);
    expect(res.sources.qry_cap1?.scanned).toBe(4);
    expect(res.sources.qry_cap1?.hasMore).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. Six sources load in parallel and emit each as soon as it arrives
// ---------------------------------------------------------------------------

describe("Apps runtime: parallel 6-source loading & progressive arrival", () => {
  test("a page with six sources loads them at once and reports the five fast ones before the slow one finishes", async () => {
    const env = setupEnv({ slowDelayMs: 260 });
    const pageId: PageId = "pg_six01";
    const doc = saveApp(env.core, {
      name: "Ops Overview",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Ops" } },
      pages: { [pageId]: { name: "Overview", components: ["cmp_tbl01", "cmp_tbl02", "cmp_tbl03", "cmp_tbl04", "cmp_dtl05", "cmp_dtl06"] } },
      queries: {
        qry_src01: { kind: "list", pageId, connection: "laundry", resource: "orders", pageSize: 5 },
        qry_src02: { kind: "list", pageId, connection: "laundry", resource: "customers", pageSize: 5 },
        qry_src03: { kind: "list", pageId, connection: "laundry", resource: "drivers", pageSize: 5 },
        qry_src04: { kind: "list", pageId, connection: "laundry", resource: "orientations", pageSize: 5 },
        qry_src05: { kind: "tool", pageId, connection: "laundry", tool: "daily_summary" },
        qry_src06: { kind: "tool", pageId, connection: "laundry", tool: "slow_route_forecast", args: { zone: { const: "north" } } },
      },
      components: {
        cmp_tbl01: { type: "table", query: "qry_src01", columns: [{ label: "Order", field: "order_number" }] },
        cmp_tbl02: { type: "table", query: "qry_src02", columns: [{ label: "Customer", field: "name" }] },
        cmp_tbl03: { type: "table", query: "qry_src03", columns: [{ label: "Driver", field: "name" }] },
        cmp_tbl04: { type: "table", query: "qry_src04", columns: [{ label: "Orientation", field: "title" }] },
        cmp_dtl05: { type: "detail", query: "qry_src05", fields: [{ label: "Date", field: "date" }] },
        cmp_dtl06: { type: "detail", query: "qry_src06", fields: [{ label: "Zone", field: "zone" }] },
      },
    });

    const arrivals: { queryId: QueryId; atMs: number }[] = [];
    const t0 = performance.now();
    const res = await env.runtime.page(
      { appId: doc.id, pageId, fresh: true },
      undefined,
      {
        onSourceReady: (queryId) => {
          arrivals.push({ queryId, atMs: performance.now() - t0 });
        },
      },
    );
    const totalMs = performance.now() - t0;

    expect(Object.keys(res.sources)).toHaveLength(6);
    for (const qid of ["qry_src01", "qry_src02", "qry_src03", "qry_src04", "qry_src05", "qry_src06"]) {
      expect(res.sources[qid]?.status).toBe("ok");
    }

    // All 5 fast sources arrived WELL before the 260ms slow source!
    const slowArrival = arrivals.find((a) => a.queryId === "qry_src06")!;
    const fastArrivals = arrivals.filter((a) => a.queryId !== "qry_src06");
    expect(fastArrivals).toHaveLength(5);
    expect(Math.max(...fastArrivals.map((a) => a.atMs))).toBeLessThan(slowArrival.atMs - 100);
    // Total time reflects concurrent execution (~260ms), not serial!
    expect(totalMs).toBeLessThan(1_000);
  });
});

// ---------------------------------------------------------------------------
// 6. Budgets stop an app that asks row by row, with words that help its maker
// ---------------------------------------------------------------------------

describe("Apps runtime: budgets & N+1 row-by-row guardrails", () => {
  test("a script source that queries row-by-row is stopped by the per-tool N+1 budget with helpful advice", async () => {
    const env = setupEnv();
    env.scripts.set("n_plus_one_loader", {
      code: `
        export async function run(ctx) {
          const list = await ctx.mcp.call("laundry", "records_query", { resource: "orders", page: 1, page_size: 10 });
          const out = [];
          for (const item of list.items) {
            const detail = await ctx.mcp.call("laundry", "records_get", { resource: "orders", id: item.id });
            out.push(detail);
          }
          return out;
        }
      `,
      budget: { maxMcpCalls: 20, maxCallsPerTool: 3 },
    });

    const pageId: PageId = "pg_nplus1";
    const doc = saveApp(env.core, {
      name: "Chatty Script App",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_tbl1"] } },
      queries: {
        qry_scr1: { kind: "script", pageId, automationId: "n_plus_one_loader" },
      },
      components: {
        cmp_tbl1: { type: "table", query: "qry_scr1", columns: [{ label: "ID", field: "id" }] },
      },
    });

    const res = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    const st = res.sources.qry_scr1!;
    expect(st.status).toBe("error");
    expect(st.errorKind).toBe("broken");
    expect(st.canRetry).toBe(false);
    expect(st.canFixWithHelm).toBe(true);
    expect(st.errorMessage?.toLowerCase()).toContain("row-by-row");
    expect(st.errorMessage?.toLowerCase()).toContain("batch");
    // Stopped before completing all 10 row-by-row calls!
    expect(env.laundry.toolCalls("records_get").length).toBeLessThanOrEqual(3);
  });

  test("page call budget stops a page with >6 sources and surfaces server _meta.nPlusOne warnings", async () => {
    const env = setupEnv();
    env.laundry.emitNPlusOneWarning("records_query", true);
    const pageId: PageId = "pg_over7";
    const doc = saveApp(env.core, {
      name: "Too Many Sources",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_over1"] } },
      queries: {
        qry_ovr01: { kind: "list", pageId, connection: "laundry", resource: "orders", pageSize: 2 },
        qry_ovr02: { kind: "list", pageId, connection: "laundry", resource: "customers", pageSize: 2 },
        qry_ovr03: { kind: "list", pageId, connection: "laundry", resource: "drivers", pageSize: 2 },
        qry_ovr04: { kind: "list", pageId, connection: "laundry", resource: "orientations", pageSize: 2 },
        qry_ovr05: { kind: "tool", pageId, connection: "laundry", tool: "daily_summary" },
        qry_ovr06: { kind: "tool", pageId, connection: "laundry", tool: "zone_capacity_report", args: { zone: { const: "north" } } },
        qry_ovr07: { kind: "tool", pageId, connection: "laundry", tool: "orders_search" },
      },
      components: {
        cmp_over1: { type: "table", query: "qry_ovr01", columns: [{ label: "ID", field: "id" }] },
      },
    });

    const res = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    expect(res.sources.qry_ovr07?.status).toBe("error");
    expect(res.sources.qry_ovr07?.errorMessage).toContain("6");
    expect(res.warnings.some((w) => w.includes("6-call page budget"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("Repeated query pattern"))).toBe(true);
    expect(env.laundry.budgetRejections).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 7. Real script isolation (attacked in tests!)
// ---------------------------------------------------------------------------

describe("Apps runtime: isolated script source security attacks", () => {
  test("legitimate read-only script source works cleanly and returns shaped data", async () => {
    const env = setupEnv();
    env.scripts.set("good_summary", {
      code: `
        export async function run(ctx) {
          const summary = await ctx.mcp.call("laundry", "daily_summary", {});
          return {
            total: summary.metrics.totalOrders,
            rush: summary.metrics.rushOrders,
            zone: ctx.input.zone || "all",
          };
        }
      `,
    });
    const pageId: PageId = "pg_scrok1";
    const doc = saveApp(env.core, {
      name: "Summary Script",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Summary" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_dtl01"] } },
      queries: {
        qry_ok01: { kind: "script", pageId, automationId: "good_summary", args: { zone: { const: "north" } } },
      },
      components: {
        cmp_dtl01: { type: "detail", query: "qry_ok01", fields: [{ label: "Total", field: "total" }] },
      },
    });

    const res = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    expect(res.sources.qry_ok01?.status).toBe("ok");
    expect(res.sources.qry_ok01?.data).toEqual({ total: 300, rush: 75, zone: "north" });
  });

  test("blocks host escapes: process, env canary, Bun, require, fetch, Function/eval, import, ctx prototype chain, write tools, and infinite loops", async () => {
    const env = setupEnv();
    process.env.HELM_TEST_SECRET_CANARY = "top-secret-canary-998877";
    try {
      const attacks: { id: string; code: string; expectBlocked?: boolean }[] = [
        {
          id: "atk_globals",
          code: `export async function run() { const g = globalThis; return { proc: typeof g["process"], bun: typeof g["Bun"], req: typeof g["require"], f: typeof g["fetch"], ws: typeof g["WebSocket"] }; }`,
          expectBlocked: false,
        },
        {
          id: "atk_require_fs",
          code: `export async function run() { return require("node:fs").readFileSync("/etc/passwd", "utf8"); }`,
          expectBlocked: true,
        },
        {
          id: "atk_ctor_escape",
          code: `export async function run() { return (() => {}).constructor("return process.env.HELM_TEST_SECRET_CANARY")(); }`,
          expectBlocked: true,
        },
        {
          id: "atk_async_ctor",
          code: `export async function run() { return (async () => {}).constructor("return process.env")(); }`,
          expectBlocked: true,
        },
        {
          id: "atk_eval",
          code: `export async function run() { return eval("1+1"); }`,
          expectBlocked: true,
        },
        {
          id: "atk_new_func",
          code: `export async function run() { return new Function("return 42")(); }`,
          expectBlocked: true,
        },
        {
          id: "atk_dynamic_import",
          code: `export async function run() { const fs = await import("node:fs"); return fs.readFileSync("/etc/passwd", "utf8"); }`,
          expectBlocked: true,
        },
        {
          id: "atk_static_import",
          code: `import fs from "node:fs"; export async function run() { return fs.readFileSync("/etc/passwd", "utf8"); }`,
          expectBlocked: true,
        },
        {
          id: "atk_ctx_escape",
          code: `export async function run(ctx) { return ctx.mcp.call.constructor.constructor("return process.env.HELM_TEST_SECRET_CANARY")(); }`,
          expectBlocked: true,
        },
        {
          id: "atk_promise_escape",
          code: `export async function run(ctx) { const p = ctx.mcp.call("laundry", "daily_summary", {}); return p.constructor.constructor("return process")(); }`,
          expectBlocked: true,
        },
        {
          id: "atk_error_escape",
          code: `export async function run(ctx) { try { await ctx.mcp.call("laundry", "nonexistent_tool", {}); } catch (e) { return e.constructor.constructor("return process")(); } }`,
          expectBlocked: true,
        },
        {
          id: "atk_write_tool",
          code: `export async function run(ctx) { return await ctx.mcp.call("laundry", "orders_refund", { order_id: 1, amount_cents: 999, reason: "hacked" }); }`,
          expectBlocked: true,
        },
        {
          id: "atk_infinite_loop",
          code: `export async function run() { while (true) {} }`,
          expectBlocked: true,
        },
      ];

      for (const atk of attacks) {
        env.scripts.set(atk.id, {
          code: atk.code,
          budget: { maxDurationMs: 400 },
        });
      }

      const pageId: PageId = "pg_atk01";
      for (const atk of attacks) {
        const doc = saveApp(env.core, {
          name: `Attack ${atk.id}`,
          homePageId: pageId,
          connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Test" } },
          pages: { [pageId]: { name: "Home", components: ["cmp_atk01"] } },
          queries: { qry_atk01: { kind: "script", pageId, automationId: atk.id } },
          components: { cmp_atk01: { type: "detail", query: "qry_atk01", fields: [{ label: "Out", field: "out" }] } },
        });

        const res = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
        const st = res.sources.qry_atk01!;
        const serialized = JSON.stringify(st);
        expect(serialized).not.toContain("top-secret-canary-998877");

        if (atk.id === "atk_globals") {
          expect(st.status).toBe("ok");
          expect(st.data).toEqual({
            proc: "undefined",
            bun: "undefined",
            req: "undefined",
            f: "undefined",
            ws: "undefined",
          });
        } else {
          expect(st.status).toBe("error");
        }
      }

      // Write tool attack MUST NOT have executed on the MCP server!
      expect(env.laundry.sideEffects).toHaveLength(0);
    } finally {
      delete process.env.HELM_TEST_SECRET_CANARY;
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Forms, Free Record Pages (`auto:`), Kept Answers, Changed Tools, Connections, Check
// ---------------------------------------------------------------------------

describe("Apps runtime: forms, free record pages, cache, changed tools, connections, and live check", () => {
  test("forms validate locally and surface server field errors beside each field", async () => {
    const env = setupEnv();
    const tools = await env.mcp.discoverTools("laundry");
    const createTool = tools.find((t) => t.name === "orders_create")!;
    const fields = buildFormFieldsFromTool(createTool, "laundry", { knownResources: ["customers", "orders"] });

    // Customer picker + photo field automatically inferred from tool schema + _meta.ui.lookupResource!
    const customerField = fields.find((f) => f.name === "customer_id");
    expect(customerField?.input).toBe("record");
    expect(customerField?.lookup?.resource).toBe("customers");
    const photoField = fields.find((f) => f.name === "bag_photo");
    expect(photoField?.input).toBe("photo");

    const pageId: PageId = "pg_form01";
    const doc = saveApp(env.core, {
      name: "New Order",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Create orders" } },
      pages: { [pageId]: { name: "New Order", components: ["cmp_form1"] } },
      components: {
        cmp_form1: {
          type: "form",
          title: "Create order",
          connection: "laundry",
          tool: "orders_create",
          fields,
        },
      },
      queries: {},
    });

    // 1. Local missing required field caught immediately
    const localFail = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_form1",
      actionKey: "cmp_form1",
      requestId: "req_form_local",
      args: { bags_count: 2 },
      confirmed: true,
    });
    expect(localFail.ok).toBe(false);
    expect(localFail.fieldErrors?.customer_id).toBeTruthy();
    expect(localFail.fieldErrors?.address).toBeTruthy();

    // 2. Server validation error maps `error.fields` into `fieldErrors`
    const serverFail = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_form1",
      actionKey: "cmp_form1",
      requestId: "req_form_server",
      args: { customer_id: 999_999, address: "123", bags_count: 2 },
      confirmed: true,
    });
    expect(serverFail.ok).toBe(false);
    expect(serverFail.fieldErrors?.customer_id).toContain("customer");
    expect(serverFail.fieldErrors?.address).toContain("address");

    // 3. Valid form submission creates the order
    const okRes = await env.runtime.action({
      appId: doc.id,
      componentId: "cmp_form1",
      actionKey: "cmp_form1",
      requestId: "req_form_ok",
      args: { customer_id: 1, address: "450 Maple Ave, Midtown", bags_count: 3, priority: "rush" },
      confirmed: true,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe("done");
    expect(env.laundry.totalOrderCount()).toBe(301);
  });

  test("free record pages (`auto:`) generate list, detail (with relations/history/comments), form, and can be promoted into an app", async () => {
    const env = setupEnv();

    // Free list page for orders
    const autoList = await env.runtime.autoPage({ connection: "laundry", resource: "orders", kind: "list" });
    const listQryId = Object.keys(autoList.doc.queries)[0]!;
    expect(autoList.sources[listQryId]?.status).toBe("ok");
    expect(autoList.sources[listQryId]?.total).toBe(300);

    // Free detail page for customer #1 includes reverse-relation Orders child table + History + Comments tabs!
    const autoDetail = await env.runtime.autoPage({
      connection: "laundry",
      resource: "customers",
      kind: "detail",
      recordId: "1",
    });
    const hasTabs = Object.values(autoDetail.doc.components).some((c) => c.type === "tabs");
    const hasHistory = Object.values(autoDetail.doc.components).some((c) => c.type === "recordHistory");
    const hasComments = Object.values(autoDetail.doc.components).some((c) => c.type === "recordComments");
    expect(hasTabs).toBe(true);
    expect(hasHistory).toBe(true);
    expect(hasComments).toBe(true);
    expect(Object.values(autoDetail.sources).every((s) => s.status === "ok")).toBe(true);

    const commentApp = saveApp(env.core, {
      name: "Order Comments",
      connections: { laundry: { name: "Laundry", url: "http://127.0.0.1/laundry", why: "Orders" } },
      homePageId: "pg_home01",
      pages: { pg_home01: { name: "Home", components: ["cmp_cmts01"] } },
      components: {
        cmp_cmts01: {
          type: "recordComments",
          label: "Comments",
          connection: "laundry",
          resource: "orders",
          allowAdd: true,
        },
      },
      queries: {},
    });

    // Record history & comments RPCs (reads require an app + its allowed connection; comment writes go through confirmed apps.action)
    const hist = await env.runtime.recordHistory({ appId: commentApp.id, connection: "laundry", resource: "orders", recordId: "1" });
    expect(hist.items.length).toBeGreaterThanOrEqual(2);
    const cmtsBefore = await env.runtime.recordComments({ appId: commentApp.id, connection: "laundry", resource: "orders", recordId: "1" });
    expect(cmtsBefore.items.length).toBe(2);
    await expect(
      env.runtime.recordComments({
        appId: commentApp.id,
        connection: "laundry",
        resource: "orders",
        recordId: "1",
        addText: "Unconfirmed direct write must be refused",
      }),
    ).rejects.toThrow();

    const confirmCmt = await env.runtime.action({
      appId: commentApp.id,
      componentId: "cmp_cmts01",
      actionKey: "cmp_cmts01",
      requestId: "req_cmt_1",
      args: { recordId: "1", text: "Confirmed gate code with customer" },
      confirmed: false,
    });
    expect(confirmCmt.status).toBe("needs_confirm");
    const doneCmt = await env.runtime.action({
      appId: commentApp.id,
      componentId: "cmp_cmts01",
      actionKey: "cmp_cmts01",
      requestId: "req_cmt_1",
      args: { recordId: "1", text: "Confirmed gate code with customer" },
      confirmed: true,
    });
    expect(doneCmt.status).toBe("done");
    const cmtsAfter = await env.runtime.recordComments({ appId: commentApp.id, connection: "laundry", resource: "orders", recordId: "1" });
    expect(cmtsAfter.items.length).toBe(3);

    // Promote free page into a real saved app ("Change this page")
    const app = saveApp(env.core, {
      name: "My Ops",
      homePageId: "pg_home01",
      pages: { pg_home01: { name: "Home", components: [] } },
      components: {},
      queries: {},
    });
    const promoted = await env.runtime.promoteAutoPage({
      appId: app.id,
      connection: "laundry",
      resource: "drivers",
      kind: "list",
    });
    expect(promoted.doc.pages[promoted.pageId]).toBeDefined();
    expect(promoted.summary.pageCount).toBe(2);
    // Stored in Core now
    expect(env.core.apps.getDoc(app.id)?.pages[promoted.pageId]).toBeDefined();
  });

  test("kept answers are stored pod-locally at 0600, served when offline with timestamp, and purged on sign-out", async () => {
    const env = setupEnv();
    const pageId: PageId = "pg_cache01";
    const doc = saveApp(env.core, {
      name: "Orders",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_tbl01"] } },
      queries: { qry_ord01: { kind: "list", pageId, connection: "laundry", resource: "orders", pageSize: 5 } },
      components: { cmp_tbl01: { type: "table", query: "qry_ord01", columns: [{ label: "Order", field: "order_number" }] } },
    });

    // Load live -> populates 0600 pod-local cache
    const live = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    expect(live.sources.qry_ord01?.status).toBe("ok");
    const firstFetchedAt = live.sources.qry_ord01!.fetchedAt!;
    expect(firstFetchedAt).toBeTruthy();

    const cacheDir = env.runtime.answerCache.directory!;
    const files = readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThanOrEqual(1);
    const mode = statSync(join(cacheDir, files[0]!)).mode & 0o777;
    expect(mode).toBe(0o600);

    // Server goes offline + TTL passes -> stale kept answer is shown with original timestamp + offline flag!
    env.advanceMs(10 * 60_000);
    env.laundry.setOffline(true);
    const offline = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    expect(offline.offline).toBe(true);
    expect(offline.sources.qry_ord01?.status).toBe("cached");
    expect(offline.sources.qry_ord01?.stale).toBe(true);
    expect(offline.sources.qry_ord01?.fetchedAt).toBe(firstFetchedAt);
    expect(offline.sources.qry_ord01?.rows).toHaveLength(5);
    expect(offline.sources.qry_ord01?.errorKind).toBe("server_away");

    // Purge cache (sign-out / offboarding) wipes all cached answers
    env.runtime.purgeCache();
    const afterPurge = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    expect(afterPurge.sources.qry_ord01?.status).toBe("error");
    expect(afterPurge.sources.qry_ord01?.rows).toBeUndefined();
  });

  test("changed tool is detected on open and by daily schema watch without unattended rewrites", async () => {
    const env = setupEnv();
    const pageId: PageId = "pg_chg01";
    const doc = saveApp(env.core, {
      name: "Capacity",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Capacity" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_cap01"] } },
      queries: {
        qry_cap1: {
          kind: "tool",
          pageId,
          connection: "laundry",
          tool: "zone_capacity_report",
          args: { zone: { const: "north" } },
          resultPath: "rows",
        },
      },
      components: { cmp_cap01: { type: "table", query: "qry_cap1", columns: [{ label: "Zone", field: "zone" }] } },
    });

    // Initial load succeeds and snapshots the tool schema
    const first = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    expect(first.sources.qry_cap1?.status).toBe("ok");

    // Server changes `zone_capacity_report` to require `region_code` instead of `zone`
    env.laundry.mutateToolSchema("zone_capacity_report", {
      type: "object",
      additionalProperties: false,
      properties: { region_code: { type: "string" } },
      required: ["region_code"],
    });

    // Daily schema check detects the breaking change deterministically
    const changes = await env.runtime.checkSchemaChanges();
    expect(changes.some((c) => c.tool === "zone_capacity_report" && c.kind === "changed")).toBe(true);

    // Opening the page surfaces `errorKind: "changed"` + `schemaDiff` + `canFixWithHelm: true` while keeping last good rows
    const afterChange = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    const st = afterChange.sources.qry_cap1!;
    expect(st.status).toBe("cached");
    expect(st.rows?.length).toBeGreaterThan(0);
    expect(st.errorKind).toBe("changed");
    expect(st.schemaDiff).toContain("region_code");
    expect(st.canFixWithHelm).toBe(true);
  });

  test("connections match company setup automatically, ask once for personal connections, and live check catches issues", async () => {
    // Register laundry as a PERSONAL connection (not in company setup)
    const env = setupEnv({ registerAsCompany: false });
    const pageId: PageId = "pg_conn01";
    const doc = saveApp(env.core, {
      name: "Personal App",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Read orders" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_con01"] } },
      queries: { qry_con01: { kind: "list", pageId, connection: "laundry", resource: "orders", pageSize: 5 } },
      components: { cmp_con01: { type: "table", query: "qry_con01", columns: [{ label: "Order", field: "order_number" }] } },
    });

    // Personal connection is NOT auto-read: asks once (`needs_consent`)
    const beforeBind = await env.runtime.connections({ appId: doc.id });
    expect(beforeBind.connections[0]?.state).toBe("needs_consent");
    expect(beforeBind.connections[0]?.candidates[0]?.id).toBe("laundry");

    const blockedPage = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    expect(blockedPage.sources.qry_con01?.status).toBe("error");
    expect(blockedPage.sources.qry_con01?.errorKind).toBe("not_signed_in");
    expect(env.laundry.calls).toHaveLength(0);

    // User approves once -> `setSlotBinding` remembers it -> page & live check now pass!
    env.core.apps.setSlotBinding(doc.id, "laundry", "laundry");
    const afterBind = await env.runtime.connections({ appId: doc.id });
    expect(afterBind.connections[0]?.state).toBe("matched");

    const liveCheckOk = await env.runtime.check({ appId: doc.id, live: true });
    expect(liveCheckOk.ok).toBe(true);
    expect(liveCheckOk.releaseReady).toBe(true);
    expect(liveCheckOk.liveChecked).toBe(true);
    expect(liveCheckOk.oneLineIssues).toHaveLength(0);

    // Live check catches a failing source and missing action arg in crisp one-line issues
    const brokenDoc = saveApp(env.core, {
      name: "Broken App",
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Read metrics" } },
      pages: { [pageId]: { name: "Home", components: ["cmp_brk01", "cmp_brk02"] } },
      queries: { qry_fail: { kind: "tool", pageId, connection: "laundry", tool: "failing_metrics_report" } },
      components: {
        cmp_brk01: { type: "table", query: "qry_fail", columns: [{ label: "M", field: "m" }] },
        cmp_brk02: {
          type: "widget",
          kind: "button",
          label: "Assign",
          action: "tool",
          toolAction: {
            label: "Assign",
            connection: "laundry",
            tool: "orders_assign_driver",
            input: { order_id: { const: 1 } }, // missing required `driver_id`!
          },
        },
      },
    });
    env.core.apps.setSlotBinding(brokenDoc.id, "laundry", "laundry");
    const liveCheckBad = await env.runtime.check({ appId: brokenDoc.id, live: true });
    expect(liveCheckBad.releaseReady).toBe(false);
    expect(liveCheckBad.oneLineIssues.some((l) => l.includes("driver_id"))).toBe(true);
    expect(liveCheckBad.oneLineIssues.some((l) => l.includes("qry_fail"))).toBe(true);

    // flagIssue records an issue pod-locally
    const flagged = await env.runtime.flagIssue({
      appId: brokenDoc.id,
      title: "Metrics warehouse failing",
      sourceId: "qry_fail",
    });
    expect(flagged.issueId).toMatch(/^iss_/);
    expect(flagged.queuedForHub).toBe(false);
  });

  test("ambiguous company connections ask to pick, missing slots report missing, and write tools cannot run as page sources", async () => {
    const env = setupEnv();
    // Register a second company connection matching the same URL
    env.mcp.register({
      id: "laundry_west",
      name: "Suds & Fold West",
      transport: "http",
      url: env.laundry.baseUrl,
      enabled: true,
    });
    env.core.setupItems.upsert({
      kind: "connection",
      itemId: "laundry_west",
      base: { id: "laundry_west", name: "Suds & Fold West", url: env.laundry.baseUrl },
      release: 1,
      state: "on",
    });

    const pageId: PageId = "pg_ambig1";
    const doc = saveApp(env.core, {
      name: "Ambiguous & Missing",
      homePageId: pageId,
      connections: {
        laundry: { name: "Suds & Fold", url: env.laundry.baseUrl, why: "Orders" },
        billing: { name: "Billing", url: "https://billing.example.test/mcp", why: "Invoices" },
      },
      pages: { [pageId]: { name: "Home", components: ["cmp_bad01"] } },
      queries: {
        qry_wr01: {
          kind: "tool",
          pageId,
          connection: "laundry",
          tool: "orders_send_sms",
          args: { order_id: { const: 1 }, message: { const: "sneaky page load sms" } },
        },
      },
      components: { cmp_bad01: { type: "detail", query: "qry_wr01", fields: [{ label: "OK", field: "ok" }] } },
    });

    const connRes = await env.runtime.connections({ appId: doc.id });
    expect(connRes.connections.find((c) => c.slot === "laundry")?.state).toBe("ambiguous");
    expect(connRes.connections.find((c) => c.slot === "billing")?.state).toBe("missing");

    // Bind slot and verify non-read-only tool is REFUSED on page load!
    env.core.apps.setSlotBinding(doc.id, "laundry", "laundry");
    const pageRes = await env.runtime.page({ appId: doc.id, pageId, fresh: true });
    expect(pageRes.sources.qry_wr01?.status).toBe("error");
    expect(pageRes.sources.qry_wr01?.errorMessage).toContain("read-only");
    expect(env.laundry.sideEffects).toHaveLength(0);
  });

  test("plain server free autoPage (list & form) and full HelmDaemon RPC flow over real HTTP loopback", async () => {
    const plainLaundry = createLaundryMcpServer({ mode: "plain", orderCount: 40 });
    servers.push(plainLaundry);
    const httpUrl = plainLaundry.listen();

    const dataDir = mkdtempSync(join(tmpdir(), "helm-a4-daemon-"));
    tempDirs.push(dataDir);
    const daemon = new HelmDaemon({ config: { dataDir, dbPath: ":memory:" } });
    try {
      daemon.mcpClients.register({
        id: "laundry",
        name: "Plain Laundry",
        transport: "http",
        url: httpUrl,
        enabled: true,
      });

      const autoListRpc = await handleRpc(
        daemon,
        { id: "r1", method: "apps.autoPage", params: { connection: "laundry", resource: "orders", kind: "list" } },
        { local: true },
      );
      expect(autoListRpc.ok).toBe(true);
      if (autoListRpc.ok) {
        const res = autoListRpc.result as { sources: Record<string, { status: string; rows?: unknown[] }> };
        const firstSrc = Object.values(res.sources)[0]!;
        expect(firstSrc.status).toBe("ok");
        expect(firstSrc.rows?.length).toBeGreaterThan(0);
      }

      const autoFormRpc = await handleRpc(
        daemon,
        { id: "r2", method: "apps.autoPage", params: { connection: "laundry", resource: "orders", kind: "form" } },
        { local: true },
      );
      expect(autoFormRpc.ok).toBe(true);
      if (autoFormRpc.ok) {
        const res = autoFormRpc.result as { doc: AppDoc };
        expect(Object.values(res.doc.components).some((c) => c.type === "form")).toBe(true);
      }

      const connsRpc = await handleRpc(daemon, { id: "r3", method: "apps.connections", params: {} }, { local: true });
      expect(connsRpc.ok).toBe(true);
      if (connsRpc.ok) {
        const res = connsRpc.result as { available: { id: string }[] };
        expect(res.available.some((a) => a.id === "laundry")).toBe(true);
      }
    } finally {
      await daemon.stop();
    }
  });
});
