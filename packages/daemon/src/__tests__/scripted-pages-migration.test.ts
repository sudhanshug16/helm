import { describe, expect, test } from "bun:test";
import { getLocalMeta, HelmCore, setLocalMeta } from "@helm/core";
import {
  canonicalAppDoc,
  createBlankApp,
  HUB_SETTING_KEY,
  type ActionId,
  type AppId,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../../../hub/src/server";
import { commitFilesFastImport, ensureHookedBareRepo } from "../../../hub/src/apps-git";
import { registerAppTools } from "../agents/app-tools";
import { ToolRegistry } from "../agents/tool-registry";
import {
  AppsService,
  reconcileLocalSharedScriptedPages,
  SCRIPTED_MIGRATED_META,
} from "../apps";
import { renderAppPageHtml } from "../apps/look";
import { mapDoorErrorCode, slotProblemForMatch } from "../apps/mcp-door";
import { AutomationRunner } from "../automations/runner";
import { AutomationStore } from "../automations/store";
import type { McpCallResult, McpServerConfig, McpToolInfo } from "../tools/mcp-client";

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Made-up ~200-line twin of a v0.2.25 structured scripted UI page:
 * - Filters: text search (`q`) + select of days (`days`: 7 / 30 / 90)
 * - Metrics computed from TWO read-only MCP tool calls (`list_work_orders`, `list_crews`) + `ctx.kv.get`
 * - Table of 7 columns (`id` mono, `title` text, `site` text, `crew` text, `hours` number, `due` date, `status` badge)
 *   with `detailAction` ("open_order") and `rowActions` ("assign_crew")
 * - Chart, alert, and markdown blocks
 * - `onAction(action, payload, ctx)` handling read-only detail view (`open_order` with a `form` block)
 *   and write action (`assign_crew` calling a non-read-only MCP tool `assign_work_order`)
 */
const TWIN_STRUCTURED_SCRIPT = `
interface WorkOrder {
  id: string;
  title: string;
  site: string;
  crew: string;
  hours: number;
  due: string;
  status: "open" | "in_progress" | "blocked" | "done";
  daysAgo: number;
  notes: string;
}

interface CrewInfo {
  id: string;
  name: string;
  available: boolean;
  region: string;
}

function normalizeDays(raw: unknown): number {
  const n = Number(raw);
  if (n === 7 || n === 30 || n === 90) return n;
  return 30;
}

function statusOrder(status: string): number {
  if (status === "blocked") return 0;
  if (status === "open") return 1;
  if (status === "in_progress") return 2;
  return 3;
}

function formatHourLabel(hours: number): string {
  return hours.toFixed(1) + "h";
}

function summarizeSites(orders: WorkOrder[]): { site: string; hours: number }[] {
  const counts = new Map<string, number>();
  for (const order of orders) {
    counts.set(order.site, (counts.get(order.site) ?? 0) + order.hours);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([site, hours]) => ({ site, hours }));
}

function buildOrderDetailSpec(order: WorkOrder, crews: CrewInfo[], slaHours: number) {
  const crewOptions = crews.map((c) => ({
    label: c.available ? c.name + " (available)" : c.name + " (busy)",
    value: c.name,
  }));
  const overSla = order.hours > slaHours;
  return {
    version: 1,
    title: order.id + " · " + order.title,
    subtitle: order.site + " · SLA target " + slaHours + "h",
    blocks: [
      {
        type: "header",
        title: order.id + " · " + order.title,
        subtitle: "Site: " + order.site,
        badges: [
          { label: order.status, tone: order.status === "blocked" ? "danger" : order.status === "done" ? "ok" : "accent" },
        ],
      },
      {
        type: "detail",
        title: "Work order details",
        subtitle: "Due " + order.due,
        fields: [
          { label: "Order ID", value: order.id, mono: true },
          { label: "Site", value: order.site },
          { label: "Assigned crew", value: order.crew },
          { label: "Estimated hours", value: formatHourLabel(order.hours) },
          { label: "Status", value: order.status },
          { label: "Due date", value: order.due },
        ],
      },
      ...(overSla
        ? [
            {
              type: "alert",
              tone: "warn",
              title: "Exceeds SLA target",
              message: "Estimated " + order.hours + "h exceeds target of " + slaHours + "h.",
            },
          ]
        : []),
      {
        type: "markdown",
        content: "### Dispatch notes\\n\\n" + order.notes,
      },
      {
        type: "form",
        title: "Assign crew",
        submitLabel: "Save assignment",
        action: "assign_crew",
        fields: [
          { name: "orderId", label: "Order ID", type: "text", required: true, defaultValue: order.id },
          { name: "crew", label: "Crew", type: "select", required: true, defaultValue: order.crew, options: crewOptions },
          { name: "note", label: "Dispatch note", type: "textarea", placeholder: "Optional handoff note" },
        ],
      },
    ],
  };
}

export async function render(ctx: any) {
  const days = normalizeDays(ctx.input?.days);
  const query = typeof ctx.input?.q === "string" ? ctx.input.q.trim().toLowerCase() : "";

  const slaHours = Number(await ctx.kv.get("sla_target_hours", 12));
  const ordersRes = await ctx.mcp.call("ops_hub", "list_work_orders", { days });
  const crewsRes = await ctx.mcp.call("ops_hub", "list_crews", {});

  const allOrders: WorkOrder[] = Array.isArray(ordersRes?.items) ? ordersRes.items : [];
  const crews: CrewInfo[] = Array.isArray(crewsRes?.items) ? crewsRes.items : [];

  const filtered = allOrders
    .filter((order) => {
      if (!query) return true;
      return (
        order.id.toLowerCase().includes(query) ||
        order.title.toLowerCase().includes(query) ||
        order.site.toLowerCase().includes(query) ||
        order.crew.toLowerCase().includes(query) ||
        order.status.toLowerCase().includes(query)
      );
    })
    .sort((a, b) => statusOrder(a.status) - statusOrder(b.status) || a.id.localeCompare(b.id));

  const openCount = filtered.filter((o) => o.status !== "done").length;
  const blockedCount = filtered.filter((o) => o.status === "blocked").length;
  const totalHours = filtered.reduce((acc, o) => acc + o.hours, 0);
  const readyCrews = crews.filter((c) => c.available).length;
  const avgHours = filtered.length > 0 ? Math.round((totalHours / filtered.length) * 10) / 10 : 0;

  const rows = filtered.map((o) => ({
    id: o.id,
    title: o.title,
    site: o.site,
    crew: o.crew,
    hours: o.hours,
    due: o.due,
    status: o.status,
  }));

  const sitePoints = summarizeSites(filtered);

  return {
    version: 1,
    title: "Facilities Dispatch Board",
    subtitle: "Window: last " + days + " days · SLA " + slaHours + "h",
    blocks: [
      {
        type: "header",
        title: "Facilities Dispatch Board",
        subtitle: "Last " + days + " days · " + filtered.length + " matching orders",
        badges: [
          { label: readyCrews + " crews ready", tone: readyCrews > 0 ? "ok" : "warn" },
          ...(blockedCount > 0 ? [{ label: blockedCount + " blocked", tone: "danger" }] : []),
        ],
      },
      {
        type: "filters",
        fields: [
          { name: "q", label: "Search", type: "text", placeholder: "Order, site, or crew…" },
          {
            name: "days",
            label: "Window",
            type: "select",
            defaultValue: "30",
            options: [
              { label: "Last 7 days", value: "7" },
              { label: "Last 30 days", value: "30" },
              { label: "Last 90 days", value: "90" },
            ],
          },
        ],
        values: {
          q: query,
          days: String(days),
        },
      },
      {
        type: "metrics",
        items: [
          { label: "Open orders", value: openCount, tone: openCount > 0 ? "accent" : "ok" },
          { label: "Blocked", value: blockedCount, tone: blockedCount > 0 ? "danger" : "ok" },
          { label: "Available crews", value: readyCrews, delta: "of " + crews.length + " total", tone: "ok" },
          { label: "Avg hours", value: avgHours, delta: "SLA " + slaHours + "h", tone: avgHours > slaHours ? "warn" : "neutral" },
        ],
      },
      ...(blockedCount > 0
        ? [
            {
              type: "alert",
              tone: "warn",
              title: "Blocked work orders need attention",
              message: blockedCount + " order(s) are blocked and waiting on parts or crew reassignment.",
            },
          ]
        : []),
      {
        type: "table",
        title: "Work Orders",
        searchable: true,
        columns: [
          { key: "id", label: "Order", kind: "mono" },
          { key: "title", label: "Task", kind: "text" },
          { key: "site", label: "Site", kind: "text" },
          { key: "crew", label: "Crew", kind: "text" },
          { key: "hours", label: "Hours", kind: "number" },
          { key: "due", label: "Due", kind: "date" },
          { key: "status", label: "Status", kind: "badge" },
        ],
        rows,
        rowIdKey: "id",
        detailAction: "open_order",
        rowActions: [
          { id: "act_assign_north", label: "Assign North", action: "assign_crew", tone: "accent", payload: { crew: "North Team" } },
        ],
        emptyText: "No work orders match the current filters.",
      },
      ...(sitePoints.length > 0
        ? [
            {
              type: "chart",
              chartType: "bar",
              title: "Planned hours by site",
              unit: "h",
              xKey: "site",
              yKey: "hours",
              data: sitePoints,
            },
          ]
        : []),
      {
        type: "markdown",
        content: "Showing **" + rows.length + "** work order(s) across **" + sitePoints.length + "** site(s).",
      },
    ],
  };
}

export async function onAction(action: string, payload: Record<string, unknown>, ctx: any) {
  if (action === "open_order") {
    const orderId = String(payload.id ?? payload.orderId ?? "");
    const slaHours = Number(await ctx.kv.get("sla_target_hours", 12));
    const detailRes = await ctx.mcp.call("ops_hub", "get_work_order", { id: orderId });
    const crewsRes = await ctx.mcp.call("ops_hub", "list_crews", {});
    return {
      spec: buildOrderDetailSpec(detailRes.order, crewsRes.items ?? [], slaHours),
    };
  }
  if (action === "assign_crew") {
    const orderId = String(payload.orderId ?? payload.id ?? "");
    const crew = String(payload.crew ?? "North Team");
    const note = typeof payload.note === "string" ? payload.note : undefined;
    await ctx.mcp.call("ops_hub", "assign_work_order", { id: orderId, crew, ...(note ? { note } : {}) });
    return { toast: "Assigned " + orderId + " to " + crew + "." };
  }
  throw new Error("Unknown action: " + action);
}
`;

function createOpsHubMcpHarness() {
  const orders = [
    {
      id: "WO-101",
      title: "Boiler valve inspection",
      site: "North Plant",
      crew: "East Team",
      hours: 16,
      due: "2026-04-12",
      status: "blocked",
      daysAgo: 4,
      notes: "Pressure gauge replacement pending approval.",
    },
    {
      id: "WO-102",
      title: "Air handler belt swap",
      site: "South Depot",
      crew: "South Team",
      hours: 6,
      due: "2026-04-15",
      status: "open",
      daysAgo: 10,
      notes: "Spare belt already stocked in bay 2.",
    },
    {
      id: "WO-103",
      title: "Generator quarterly load test",
      site: "North Plant",
      crew: "North Team",
      hours: 8,
      due: "2026-04-18",
      status: "in_progress",
      daysAgo: 25,
      notes: "Coordinate shutdown window with warehouse lead.",
    },
    {
      id: "WO-104",
      title: "Roof drain winter flush",
      site: "West Annex",
      crew: "West Team",
      hours: 4,
      due: "2026-02-20",
      status: "done",
      daysAgo: 65,
      notes: "Completed ahead of schedule.",
    },
  ];
  const crews = [
    { id: "c1", name: "North Team", available: true, region: "North" },
    { id: "c2", name: "South Team", available: true, region: "South" },
    { id: "c3", name: "East Team", available: false, region: "East" },
  ];

  const writeCalls: { tool: string; args: Record<string, unknown> }[] = [];

  const serverConfig: McpServerConfig = {
    id: "ops_hub",
    name: "Ops Hub",
    transport: "http",
    url: "https://ops.example.test/mcp",
    args: [],
    env: {},
    headers: {},
    enabled: true,
    registeredBy: "owner",
  };

  const tools: McpToolInfo[] = [
    {
      name: "list_work_orders",
      description: "List work orders in a day window",
      inputSchema: { type: "object", properties: { days: { type: "number" } } },
      annotations: { readOnlyHint: true },
    },
    {
      name: "list_crews",
      description: "List dispatch crews",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_work_order",
      description: "Get one work order by id",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { readOnlyHint: true },
    },
    {
      name: "assign_work_order",
      description: "Assign a crew to a work order",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, crew: { type: "string" }, note: { type: "string" } },
        required: ["id", "crew"],
      },
      annotations: { readOnlyHint: false },
    },
  ];

  const mcp = {
    get: (id: string) => (id === "ops_hub" ? serverConfig : undefined),
    list: () => [serverConfig],
    discoverTools: async (id: string) => (id === "ops_hub" ? tools : []),
    cachedTools: (id: string) => (id === "ops_hub" ? tools : undefined),
    callTool: async (serverId: string, tool: string, args: Record<string, unknown> = {}): Promise<McpCallResult> => {
      if (serverId !== "ops_hub") throw new Error(`Unknown server ${serverId}`);
      if (tool === "list_work_orders") {
        const days = typeof args.days === "number" ? args.days : 30;
        const items = orders.filter((o) => o.daysAgo <= days);
        return { content: [], structuredContent: { items } };
      }
      if (tool === "list_crews") {
        return { content: [], structuredContent: { items: crews } };
      }
      if (tool === "get_work_order") {
        const found = orders.find((o) => o.id === String(args.id));
        if (!found) return { content: [{ type: "text", text: "Order not found" }], isError: true };
        return { content: [], structuredContent: { order: found } };
      }
      if (tool === "assign_work_order") {
        writeCalls.push({ tool, args });
        const found = orders.find((o) => o.id === String(args.id));
        if (!found) return { content: [{ type: "text", text: "Order not found" }], isError: true };
        found.crew = String(args.crew);
        if (found.status === "blocked") found.status = "in_progress";
        return { content: [], structuredContent: { ok: true, order: found } };
      }
      throw new Error(`Unknown tool ${tool}`);
    },
  };

  return { mcp, orders, writeCalls };
}

describe("Scripted structured pages migration, marker recovery, and shared deduplication", () => {
  test("1. ~200-line structured scripted page twin matches v0.2.25 output identically, runs without consent for owner, supports filters/refresh/detail/confirmed writes/talking edits", async () => {
    const dir = tmpDir("helm-twin-mig-");
    const core = new HelmCore({ path: join(dir, "core.db"), podId: "pod_twin" });
    core.ensureDefaultMainAgent();

    try {
      expect(TWIN_STRUCTURED_SCRIPT.trim().split("\n").length).toBeGreaterThanOrEqual(180);

      // Seed v0.2.25 structured scripted page under workspace/automations/personal
      const autoDir = join(dir, "workspace", "automations", "personal", "facilities-board");
      mkdirSync(autoDir, { recursive: true });
      writeFileSync(
        join(autoDir, "automation.json"),
        JSON.stringify({
          id: "facilities-board",
          name: "Facilities Dispatch Board",
          description: "Live dispatch queue and crew readiness",
          kind: "ui",
          uiMode: "structured",
          scope: "personal",
          entryFile: "index.ts",
          requiredMcps: ["ops_hub"],
        }),
      );
      writeFileSync(join(autoDir, "index.ts"), TWIN_STRUCTURED_SCRIPT);

      // Seed KV value used by render(ctx)
      core.automationKv.set("facilities-board", "sla_target_hours", 10);

      const { mcp, writeCalls } = createOpsHubMcpHarness();

      // A. Run directly via v0.2.25 AutomationRunner.renderUi as the ground truth baseline!
      const v25Store = new AutomationStore({ dataDir: dir });
      const v25Runner = new AutomationRunner({ store: v25Store, core, mcp });
      const v25Default = await v25Runner.renderUi("facilities-board", {});
      expect(v25Default.error).toBeNull();
      expect(v25Default.spec).toBeDefined();

      const v25Filtered = await v25Runner.renderUi("facilities-board", { q: "boiler", days: "90" });
      expect(v25Filtered.error).toBeNull();
      expect(v25Filtered.spec).toBeDefined();

      // B. Boot AppsService -> migrates personal page into a `blocks` App with embedded code & pre-bound `ops_hub`!
      const apps = new AppsService(core, {
        dataDir: dir,
        runtime: { dataDir: dir, mcp, automationStore: v25Store },
      });
      const migrated = apps.store.list().find((a) => a.name === "Facilities Dispatch Board");
      expect(migrated).toBeDefined();
      const { doc } = apps.store.get(migrated!.id);
      const blocksEntry = Object.entries(doc.components).find(([, c]) => c.type === "blocks");
      expect(blocksEntry).toBeDefined();
      const [blocksCid] = blocksEntry as [ComponentId, Extract<(typeof doc.components)[ComponentId], { type: "blocks" }>];
      expect(doc.connections?.ops_hub).toBeDefined();
      expect(migrated!.slotBindings.ops_hub).toBe("ops_hub");

      // C. Open migrated App via apps.page -> ZERO consent prompt & EXACT same blocks as v0.2.25!
      const pageDefault = await apps.runtime.page({
        appId: migrated!.id,
        pageId: doc.homePageId,
      });
      expect(pageDefault.connections).toHaveLength(1);
      expect(pageDefault.connections[0]!.state).toBe("matched");
      const qid = Object.keys(doc.queries)[0]!;
      expect(pageDefault.sources[qid]!.status).toBe("ok");
      expect(pageDefault.sources[qid]!.data).toEqual(v25Default.spec);

      // D. Apply filters (`q: "boiler", days: "90"`) -> re-runs script with ctx.input and matches v0.2.25 identically!
      const pageFiltered = await apps.runtime.page({
        appId: migrated!.id,
        pageId: doc.homePageId,
        filters: { [blocksCid]: { q: "boiler", days: "90" } },
      });
      expect(pageFiltered.sources[qid]!.status).toBe("ok");
      expect(pageFiltered.sources[qid]!.data).toEqual(v25Filtered.spec);

      // E. Legacy onAction calls (`open_order`, `assign_crew`) are NOT executed by page scripts anymore (read-only scripts only),
      //    and the original files on disk remain completely intact.
      expect(existsSync(join(autoDir, "index.ts"))).toBe(true);
      expect(existsSync(join(autoDir, "automation.json"))).toBe(true);
      const legacyOpen = await apps.runtime.action({
        appId: migrated!.id,
        componentId: blocksCid,
        actionKey: "open_order",
        requestId: "req_open_wo101",
      });
      expect(legacyOpen.ok).toBe(false);
      const legacyAssign = await apps.runtime.action({
        appId: migrated!.id,
        componentId: blocksCid,
        actionKey: "assign_crew",
        requestId: "req_assign_legacy",
        confirmed: true,
      });
      expect(legacyAssign.ok).toBe(false);
      expect(writeCalls).toHaveLength(0);

      // F. Changing it by talking works ("Ask Helm to do it"): agent reads the script via `helm_app_get`,
      //    declares `act_assign_crew` in `doc.actions`, and edits the script via `helm_app_change`.
      const registry = new ToolRegistry(core);
      registerAppTools(registry, {
        core,
        apps,
        look: {} as any,
        mcpClients: mcp as any,
      });
      const toolCtx = { threadId: "thr_1" as any, runId: "run_1" as any, roleId: core.getDefaultRoleId()!, requester: { type: "owner" as const, id: "owner", name: "Owner" } };
      const readRes = await registry.invoke("helm_app_get", { appId: migrated!.id, full: true }, toolCtx);
      expect(readRes.status).toBe("ok");
      const readDoc = (readRes.status === "ok" ? (readRes.output as { doc: typeof doc }).doc : null)!;
      const scriptQuery = readDoc.queries[qid as QueryId];
      expect(scriptQuery?.kind).toBe("script");
      expect(scriptQuery?.kind === "script" && scriptQuery.code).toContain("Facilities Dispatch Board");

      const assignActionId = "act_assigncrew1" as ActionId;
      const editedCode = (scriptQuery as { code: string }).code.replace(
        'title: "Facilities Dispatch Board"',
        'title: "Facilities Dispatch HQ"',
      );
      const changeRes = await registry.invoke(
        "helm_app_change",
        {
          appId: migrated!.id,
          baseRevision: readDoc.revision,
          words: "Declare Assign North action and rename header",
          ops: [
            {
              op: "upsertAction",
              actionId: assignActionId,
              action: {
                label: "Assign North",
                connection: "ops_hub",
                tool: "assign_work_order",
                input: {
                  id: { row: "id" },
                  crew: { const: "North Team" },
                },
                confirm: { title: "Assign North Team?" },
              },
            },
            {
              op: "upsertQuery",
              queryId: qid,
              query: {
                ...(scriptQuery as any),
                code: editedCode,
              },
            },
          ],
        },
        toolCtx,
      );
      expect(changeRes.status).toBe("ok");
      expect((changeRes.status === "ok" ? (changeRes.output as { ok: boolean }).ok : false)).toBe(true);

      // G. Declared action (`act_assign_crew`) runs through the ONE normal path:
      //    WITHOUT confirm -> `needs_confirm` with real tool + args; WITH confirm -> MCP door + ledger + updated row!
      const unconfirmed = await apps.runtime.action({
        appId: migrated!.id,
        componentId: blocksCid,
        actionKey: assignActionId,
        actionId: assignActionId,
        requestId: "req_assign_wo101_unconf",
        row: { id: "WO-101" },
      });
      expect(unconfirmed.ok).toBe(true);
      expect(unconfirmed.status).toBe("needs_confirm");
      expect(unconfirmed.summary?.tool).toBe("assign_work_order");
      expect(unconfirmed.summary?.connection).toBe("Ops Hub");
      expect(writeCalls).toHaveLength(0);

      const confirmed = await apps.runtime.action({
        appId: migrated!.id,
        componentId: blocksCid,
        actionKey: assignActionId,
        actionId: assignActionId,
        requestId: "req_assign_wo101_conf",
        confirmed: true,
        row: { id: "WO-101" },
      });
      expect(confirmed.ok).toBe(true);
      expect(confirmed.status).toBe("done");
      expect(writeCalls).toHaveLength(1);
      expect(apps.runtime.getActionStatus("req_assign_wo101_conf")?.status).toBe("done");

      const pageEdited = await apps.runtime.page({ appId: migrated!.id, pageId: doc.homePageId, fresh: true });
      const editedSpec = pageEdited.sources[qid]!.data as { title?: string; blocks: { type: string; rows?: { id: string; crew: string; status: string }[] }[] };
      expect(editedSpec.title).toBe("Facilities Dispatch HQ");
      const wo101 = editedSpec.blocks.find((b) => b.type === "table")?.rows?.find((r) => r.id === "WO-101");
      expect(wo101?.crew).toBe("North Team");
      expect(wo101?.status).toBe("in_progress");

      // Undo restores the original script cleanly!
      apps.store.undo(migrated!.id);
      const pageUndone = await apps.runtime.page({ appId: migrated!.id, pageId: doc.homePageId, fresh: true });
      expect((pageUndone.sources[qid]!.data as { title?: string }).title).toBe("Facilities Dispatch Board");
    } finally {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2. Marker v1 set with empty list still migrates workspace/automations/personal; existing and deleted apps are never duplicated or recreated; broken v1 table is upgraded", () => {
    const dir = tmpDir("helm-marker-v1-");
    const core = new HelmCore({ path: join(dir, "core.db"), podId: "pod_marker" });
    core.ensureDefaultMainAgent();

    try {
      // Simulate an early unreleased build that wrote v1 marker with an empty list after looking in the wrong folder.
      setLocalMeta({ db: core.db }, "apps_scripted_migrated_v1", JSON.stringify({ at: "2026-11-01T00:00:00.000Z", migratedScriptedAppIds: [] }));

      const personalDir = join(dir, "workspace", "automations", "personal", "ops-check");
      mkdirSync(personalDir, { recursive: true });
      writeFileSync(
        join(personalDir, "automation.json"),
        JSON.stringify({
          id: "ops-check",
          name: "Ops Check",
          kind: "ui",
          uiMode: "structured",
          entryFile: "index.ts",
          requiredMcps: ["ops_hub"],
        }),
      );
      writeFileSync(
        join(personalDir, "index.ts"),
        `export async function render() { return { version: 1, title: "Ops Check", blocks: [{ type: "markdown", content: "All green" }] }; }\n`,
      );

      // First boot with new code: ignores blind v1 empty marker and moves the page!
      const apps1 = new AppsService(core, { dataDir: dir });
      const moved = apps1.store.list().filter((a) => a.name === "Ops Check");
      expect(moved).toHaveLength(1);
      const movedId = moved[0]!.id;
      const movedDoc = apps1.store.get(movedId).doc;
      expect(Object.values(movedDoc.components)[0]?.type).toBe("blocks");
      expect(getLocalMeta({ db: core.db }, SCRIPTED_MIGRATED_META)).not.toBeNull();

      // Second boot: existing app is NOT duplicated!
      const apps2 = new AppsService(core, { dataDir: dir });
      expect(apps2.store.list().filter((a) => a.name === "Ops Check")).toHaveLength(1);

      // User deletes the app -> third boot MUST NOT recreate it!
      apps2.store.delete(movedId);
      expect(apps2.store.list().filter((a) => a.name === "Ops Check")).toHaveLength(0);
      const apps3 = new AppsService(core, { dataDir: dir });
      expect(apps3.store.list().filter((a) => a.name === "Ops Check")).toHaveLength(0);

      // Also verify an unmodified broken v1 migration (`table` with no inline code) is upgraded in place!
      const brokenDir = join(dir, "workspace", "automations", "personal", "v1-table-page");
      mkdirSync(brokenDir, { recursive: true });
      writeFileSync(
        join(brokenDir, "automation.json"),
        JSON.stringify({ id: "v1-table-page", name: "Legacy Table Page", kind: "ui", uiMode: "structured", entryFile: "index.ts", requiredMcps: ["ops_hub"] }),
      );
      writeFileSync(
        join(brokenDir, "index.ts"),
        `export async function render() { return { version: 1, title: "Upgraded", blocks: [{ type: "markdown", content: "Upgraded!" }] }; }\n`,
      );
      // Seed the exact broken v1 shape in SQLite before booting
      const { sha256Hex } = require("@helm/protocol") as typeof import("@helm/protocol");
      const v1Id = `app_scr${sha256Hex("scripted-page:v1-table-page").slice(0, 12)}` as AppId;
      const v1Pg = `pg_scr${sha256Hex("scripted-page-home:v1-table-page").slice(0, 12)}` as PageId;
      const v1Q = `qry_scr${sha256Hex("scripted-query:v1-table-page").slice(0, 12)}` as QueryId;
      const v1C = `cmp_scr${sha256Hex("scripted-cmp:table:v1-table-page").slice(0, 12)}` as ComponentId;
      const v1Doc = createBlankApp({ id: v1Id, homePageId: v1Pg, name: "Legacy Table Page" });
      v1Doc.queries[v1Q] = { kind: "script", pageId: v1Pg, automationId: "v1-table-page" };
      v1Doc.components[v1C] = { type: "table", title: "Legacy Table Page", query: v1Q, columns: [{ field: "title", label: "Item" }, { field: "value", label: "Value" }] };
      v1Doc.pages[v1Pg]!.components.push(v1C);
      core.apps.create({ doc: canonicalAppDoc(v1Doc), by: "me", words: "old v1 migration" });

      const apps4 = new AppsService(core, { dataDir: dir });
      const upgraded = apps4.store.get(v1Id);
      expect(Object.values(upgraded.doc.components)[0]?.type).toBe("blocks");
      expect((Object.values(upgraded.doc.queries)[0] as { code?: string }).code).toContain("Upgraded!");
      expect(upgraded.summary.slotBindings.ops_hub).toBe("ops_hub");
    } finally {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3. Shared pages (org/shared.git): Hub creates the REAL blocks page; computer gets ONE company app when Hub has it, and local own app only when no Hub has it", async () => {
    const hubDir = tmpDir("helm-shared-hub-");
    const podWithHubDir = tmpDir("helm-shared-pod-hub-");
    const podNoHubDir = tmpDir("helm-shared-pod-solo-");
    const sharedScript = `
      export async function render(ctx: any) {
        const res = await ctx.mcp.call("ops_hub", "list_work_orders", { days: 30 });
        return {
          version: 1,
          title: "Shared Team Screen",
          blocks: [
            { type: "header", title: "Shared Team Screen", subtitle: "Live from company Hub" },
            { type: "metrics", items: [{ label: "Orders", value: (res?.items ?? []).length }] },
          ],
        };
      }
    `;
    const sharedManifest = {
      id: "shared-team-screen",
      name: "Shared Team Screen",
      description: "Team-wide dispatch screen",
      kind: "ui",
      uiMode: "structured",
      entryFile: "index.ts",
      requiredMcps: ["ops_hub"],
    };

    try {
      // A. Hub migrates org/shared.git -> REAL `blocks` app (NOT a markdown stub!) with inline code + connections!
      const orgRepo = join(hubDir, "repos", "org", "shared.git");
      ensureHookedBareRepo(orgRepo);
      commitFilesFastImport(orgRepo, {
        ref: "refs/heads/main",
        files: new Map(
          Object.entries({
            "shared-team-screen/automation.json": JSON.stringify(sharedManifest),
            "shared-team-screen/index.ts": sharedScript,
          }),
        ),
        authorName: "Admin",
        authorEmail: "admin@example.test",
        message: "Publish shared team screen",
      });

      const hub = createHubServer({ dataDir: hubDir, publicUrl: "http://127.0.0.1" });
      try {
        const hubApp = hub.ctx.store.getHubApp("shared-team-screen");
        expect(hubApp).toBeDefined();
        const rel1 = hub.ctx.store.getHubAppReleaseWithDoc("shared-team-screen", 1);
        expect(rel1).toBeDefined();
        const hubDoc = JSON.parse(rel1!.docJson);
        // Must be a REAL `blocks` page with inline script code and declared `ops_hub` connection — never a markdown stub!
        expect(Object.values(hubDoc.components).some((c: any) => c.type === "blocks")).toBe(true);
        expect(Object.values(hubDoc.components).some((c: any) => c.type === "widget" && c.kind === "markdown")).toBe(false);
        expect(Object.values(hubDoc.queries).some((q: any) => q.kind === "script" && typeof q.code === "string" && q.code.includes("Live from company Hub"))).toBe(true);
        expect(hubDoc.connections?.ops_hub).toBeDefined();
      } finally {
        hub.close();
      }

      const { mcp } = createOpsHubMcpHarness();

      // B. Computer WITH Hub configured + local workspace/automations/shared/shared-team-screen:
      //    does NOT create a duplicate local app at startup; when Hub has it, ONLY the company app exists;
      //    if Hub does NOT have a different local shared page (`orphan-shared`), reconciliation adopts THAT one locally!
      const coreHub = new HelmCore({ path: join(podWithHubDir, "core.db"), podId: "pod_with_hub" });
      coreHub.ensureDefaultMainAgent();
      coreHub.settings.set(HUB_SETTING_KEY, { url: "http://127.0.0.1:49999", enabled: true });

      const sharedDir1 = join(podWithHubDir, "workspace", "automations", "shared", "shared-team-screen");
      mkdirSync(sharedDir1, { recursive: true });
      writeFileSync(join(sharedDir1, "automation.json"), JSON.stringify(sharedManifest));
      writeFileSync(join(sharedDir1, "index.ts"), sharedScript);

      const orphanDir = join(podWithHubDir, "workspace", "automations", "shared", "orphan-shared");
      mkdirSync(orphanDir, { recursive: true });
      writeFileSync(
        join(orphanDir, "automation.json"),
        JSON.stringify({ ...sharedManifest, id: "orphan-shared", name: "Orphan Shared Screen" }),
      );
      writeFileSync(join(orphanDir, "index.ts"), sharedScript);

      try {
        const appsHub = new AppsService(coreHub, { dataDir: podWithHubDir, runtime: { dataDir: podWithHubDir, mcp } });
        // Neither shared page was blindly duplicated locally before talking to the Hub
        expect(appsHub.store.list().filter((a) => a.name === "Shared Team Screen")).toHaveLength(0);
        expect(appsHub.store.list().filter((a) => a.name === "Orphan Shared Screen")).toHaveLength(0);

        // Now Hub sync reports `hubAppIds = Set(["shared-team-screen"])`:
        // - `shared-team-screen` is owned by the Hub -> stays out of local `app_scr*` (ZERO duplicates!)
        // - `orphan-shared` is NOT on the Hub -> adopted locally as the person's OWN personal app and runs cleanly!
        const rec = reconcileLocalSharedScriptedPages({
          core: coreHub,
          dataDir: podWithHubDir,
          hubAppIds: new Set(["shared-team-screen"]),
        });
        expect(rec.migratedPersonal).toHaveLength(1);
        expect(appsHub.store.list().filter((a) => a.name === "Shared Team Screen")).toHaveLength(0);
        const orphan = appsHub.store.list().find((a) => a.name === "Orphan Shared Screen");
        expect(orphan).toBeDefined();
        // Shared pages ask for connections like any company app (never silently auto-prebound).
        expect(orphan!.slotBindings.ops_hub).toBeUndefined();
        const orphanDoc = appsHub.store.get(orphan!.id).doc;
        const orphanBeforeConsent = await appsHub.runtime.page({ appId: orphan!.id, pageId: orphanDoc.homePageId });
        expect(orphanBeforeConsent.connections[0]?.state).toBe("needs_consent");
        coreHub.apps.setSlotBinding(orphan!.id, "ops_hub", "ops_hub");
        const orphanPage = await appsHub.runtime.page({ appId: orphan!.id, pageId: orphanDoc.homePageId, fresh: true });
        const orphanQid = Object.keys(orphanDoc.queries)[0]!;
        expect(orphanPage.sources[orphanQid]!.status).toBe("ok");
      } finally {
        coreHub.close();
      }

      // C. Computer WITHOUT a Hub: local `shared/` page is migrated at startup, asks for connection consent first, then runs cleanly!
      const coreSolo = new HelmCore({ path: join(podNoHubDir, "core.db"), podId: "pod_solo" });
      coreSolo.ensureDefaultMainAgent();
      const soloSharedDir = join(podNoHubDir, "workspace", "automations", "shared", "shared-team-screen");
      mkdirSync(soloSharedDir, { recursive: true });
      writeFileSync(join(soloSharedDir, "automation.json"), JSON.stringify(sharedManifest));
      writeFileSync(join(soloSharedDir, "index.ts"), sharedScript);
      try {
        const appsSolo = new AppsService(coreSolo, { dataDir: podNoHubDir, runtime: { dataDir: podNoHubDir, mcp } });
        const localShared = appsSolo.store.list().filter((a) => a.name === "Shared Team Screen");
        expect(localShared).toHaveLength(1);
        expect(localShared[0]!.slotBindings.ops_hub).toBeUndefined();
        const soloDoc = appsSolo.store.get(localShared[0]!.id).doc;
        const soloBeforeConsent = await appsSolo.runtime.page({ appId: localShared[0]!.id, pageId: soloDoc.homePageId });
        expect(soloBeforeConsent.connections[0]?.state).toBe("needs_consent");
        coreSolo.apps.setSlotBinding(localShared[0]!.id, "ops_hub", "ops_hub");
        const soloPage = await appsSolo.runtime.page({ appId: localShared[0]!.id, pageId: soloDoc.homePageId, fresh: true });
        const soloQid = Object.keys(soloDoc.queries)[0]!;
        expect(soloPage.sources[soloQid]!.status).toBe("ok");
        expect((soloPage.sources[soloQid]!.data as { title?: string }).title).toBe("Shared Team Screen");
      } finally {
        coreSolo.close();
      }
    } finally {
      rmSync(hubDir, { recursive: true, force: true });
      rmSync(podWithHubDir, { recursive: true, force: true });
      rmSync(podNoHubDir, { recursive: true, force: true });
    }
  });

  test("4. Unconnected, signed-out, and unconsented slots on scripted pages map to not_signed_in identically to other apps (sources, actions, history/comments, pictures)", async () => {
    const dir = tmpDir("helm-slot-map-");
    const core = new HelmCore({ path: join(dir, "core.db"), podId: "pod_slot_map" });
    core.ensureDefaultMainAgent();

    try {
      // Direct canonical mapping invariants across all door codes
      expect(mapDoorErrorCode("missing")).toMatchObject({ errorKind: "not_signed_in", canRetry: true, canFixWithHelm: false });
      expect(mapDoorErrorCode("needs_signin")).toMatchObject({ errorKind: "not_signed_in", canRetry: true, canFixWithHelm: false });
      expect(mapDoorErrorCode("needs_consent")).toMatchObject({ errorKind: "not_signed_in", canRetry: true, canFixWithHelm: false });
      expect(mapDoorErrorCode("not_declared")).toMatchObject({ errorKind: "not_allowed", canRetry: false });
      expect(slotProblemForMatch({ slot: "erp", name: "ERP", why: "x", state: "missing", candidates: [] }, "erp", "load"))
        .toMatchObject({ code: "missing", errorKind: "not_signed_in", message: 'Connect "ERP" to load this.' });

      const appId = "app_scrslot0001" as AppId;
      const pageId = "pg_scrslot0001" as PageId;
      const qid = "qry_scrslot0001" as QueryId;
      const cid = "cmp_scrslot0001" as ComponentId;
      const doc = createBlankApp({ id: appId, homePageId: pageId, name: "Unconnected Script Page" });
      doc.connections = { ops_hub: { name: "Ops Hub", template: "ops_hub", why: "Reads work orders." } };
      doc.queries[qid] = {
        kind: "script",
        pageId,
        automationId: "unconnected-script",
        code: `
          export async function render(ctx: any) {
            await ctx.mcp.call("ops_hub", "list_work_orders", {});
            return { title: "Unconnected Script Page", blocks: [] };
          }
          export async function onAction(_action: string, _payload: any, ctx: any) {
            await ctx.mcp.call("ops_hub", "assign_work_order", { id: "WO-1", crew: "North" });
          }
        `,
        entryFile: "index.ts",
      };
      const assignId = "act_assign01" as ActionId;
      doc.actions = {
        [assignId]: {
          label: "Assign",
          connection: "ops_hub",
          tool: "assign_work_order",
          input: { id: { const: "WO-1" }, crew: { const: "North" } },
          confirm: { title: "Assign WO-1?" },
        },
      };
      doc.components[cid] = { type: "blocks", title: "Unconnected Script Page", query: qid };
      doc.pages[pageId]!.components.push(cid);
      const canon = canonicalAppDoc(doc);
      core.apps.create({ doc: canon, by: "me", words: "create" });

      // A. Missing server (not connected on this computer)
      const emptyMcp = {
        get: () => undefined,
        list: () => [],
        discoverTools: async () => [],
        callTool: async () => { throw new Error("should not call"); },
      };
      const appsMissing = new AppsService(core, { dataDir: dir, runtime: { dataDir: dir, mcp: emptyMcp } });
      const resMissing = await appsMissing.runtime.page({ appId, pageId });
      expect(resMissing.connections[0]).toMatchObject({ slot: "ops_hub", state: "missing" });
      expect(resMissing.sources[qid]).toMatchObject({
        status: "error",
        errorKind: "not_signed_in",
        errorMessage: 'Connect "Ops Hub" to load this.',
        canRetry: true,
        canFixWithHelm: false,
      });
      // Pictures (_look fallback HTML) render the top connection notice and calm empty-part box
      const htmlMissing = renderAppPageHtml(canon, pageId, resMissing);
      expect(htmlMissing).toContain("Ops Hub");
      expect(htmlMissing).toContain('data-part-type="blocks"');
      expect(htmlMissing).toContain("empty-part");
      // Declared action on missing slot gives the same Connect wording
      const actMissing = await appsMissing.runtime.action({
        appId,
        componentId: cid,
        actionKey: assignId,
        actionId: assignId,
        requestId: "req_missing_slot",
      });
      expect(actMissing.ok).toBe(false);
      expect(actMissing.message).toBe('Connect "Ops Hub" before running this.');

      // B. Personal server present but NOT consented (`needs_consent`) -> errorKind is STILL `not_signed_in` with top question!
      const { mcp } = createOpsHubMcpHarness();
      const appsConsent = new AppsService(core, { dataDir: dir, runtime: { dataDir: dir, mcp } });
      const resConsent = await appsConsent.runtime.page({ appId, pageId });
      expect(resConsent.connections[0]).toMatchObject({ slot: "ops_hub", state: "needs_consent" });
      expect(resConsent.sources[qid]).toMatchObject({
        status: "error",
        errorKind: "not_signed_in",
        errorMessage: 'Choose which "Ops Hub" connection this app may read from.',
        canRetry: true,
        canFixWithHelm: false,
      });
      // History & comments also map `needs_consent` to `unauthorized` (not `forbidden`)
      await expect(
        appsConsent.runtime.recordHistory({ appId, connection: "ops_hub", resource: "orders", recordId: "1" }),
      ).rejects.toMatchObject({ code: "unauthorized" });
      await expect(
        appsConsent.runtime.recordComments({ appId, connection: "ops_hub", resource: "orders", recordId: "1" }),
      ).rejects.toMatchObject({ code: "unauthorized" });

      // C. OAuth server bound but signed out (`needs_signin`) -> `not_signed_in` with Sign in wording!
      core.apps.setSlotBinding(appId, "ops_hub", "ops_hub");
      const oauthMcp = {
        ...mcp,
        get: (id: string) => (id === "ops_hub" ? { ...mcp.get(id)!, oauth: { enabled: true, scopes: [], clientName: "Helm" } } : undefined),
        list: () => [{ ...mcp.list()[0]!, oauth: { enabled: true, scopes: [], clientName: "Helm" } }],
      };
      const appsSignin = new AppsService(core, {
        dataDir: dir,
        runtime: {
          dataDir: dir,
          mcp: oauthMcp,
          mcpOAuth: { status: () => ({ state: "disconnected" } as any), hasTokens: () => false },
        },
      });
      const resSignin = await appsSignin.runtime.page({ appId, pageId });
      expect(resSignin.connections[0]).toMatchObject({ slot: "ops_hub", state: "needs_signin" });
      expect(resSignin.sources[qid]).toMatchObject({
        status: "error",
        errorKind: "not_signed_in",
        errorMessage: "Sign in to Ops Hub to see this.",
        canRetry: true,
        canFixWithHelm: false,
      });
    } finally {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
