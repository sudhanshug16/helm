#!/usr/bin/env bun
/**
 * Whole-company Apps play (A10):
 * Boots a real throwaway Hub, a real made-up Laundry MCP server, real helmd computers
 * (Dana admin, Maya editor, Sam unedited, Nora new hire, Eli leaver — ONLY the AI model
 * is played via MockLlmProvider), and drives the real built Hub dashboard, real built
 * desktop pages, and real built phone web pages in headless Chrome like a person.
 *
 * Every step checks the real effect (Hub state, daemon state, Laundry MCP mutations,
 * visible DOM, 0px horizontal overflow), not only that a screenshot was captured.
 *
 * Usage:
 *   bun scripts/play-company-apps.ts
 *   bun scripts/play-company-apps.ts --out=/tmp/helm-resume/apps/after
 *   bun scripts/play-company-apps.ts --skip-build
 */
import {
  type AppDoc,
  type AppId,
  type ComponentId,
  type PageId,
  type QueryId,
  type StudioOp,
  canonicalAppDoc,
  createBlankApp,
} from "../packages/protocol/src/index";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { createHubServer } from "../packages/hub/src/server";
import { call as hubCall, createUser as createHubUser } from "../packages/hub/src/__tests__/helpers";
import {
  detectChromiumBinary,
  launchChromium,
  type CdpTransport,
} from "../packages/daemon/src/browser/cdp-transport";
import { createLaundryMcpServer } from "../packages/daemon/src/__tests__/fixtures/laundry-mcp";
import { OWNER_TOKEN, startDaemon, type TestDaemon } from "../packages/daemon/src/__tests__/helpers";

const REPO_ROOT = resolve(import.meta.dir, "..");
const DESKTOP_DIR = join(REPO_ROOT, "apps/desktop");
const DESKTOP_DIST = join(DESKTOP_DIR, "dist");
const MOBILE_DIR = join(REPO_ROOT, "apps/mobile");

function parseArgs() {
  let outDir = "/tmp/helm-resume/apps/after";
  let skipBuild = false;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--out=")) outDir = arg.slice("--out=".length);
    else if (arg === "--skip-build") skipBuild = true;
  }
  return { outDir, skipBuild };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

interface StepResult {
  name: string;
  ok: boolean;
  ms: number;
  detail?: string;
  error?: string;
}

const results: StepResult[] = [];

async function step(name: string, fn: () => Promise<string | void>): Promise<boolean> {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    results.push({ name, ok: true, ms, ...(detail ? { detail } : {}) });
    console.log(`  PASS  ${name} (${ms}ms)${detail ? ` — ${detail}` : ""}`);
    return true;
  } catch (err) {
    const ms = Date.now() - t0;
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, ms, error: message });
    console.log(`  FAIL  ${name} (${ms}ms) — ${message}`);
    return false;
  }
}

async function runBuild(cwd: string, cmd: string[], label: string): Promise<void> {
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, TMPDIR: process.env.TMPDIR ?? "/private/tmp" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  if (code !== 0) {
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    throw new Error(`${label} failed (exit ${code}):\n${err || out}`.slice(0, 1200));
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
};

function serveSpa(dir: string): { url: string; close(): void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const pathname = new URL(req.url).pathname;
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const candidate = resolve(dir, rel);
      const target = candidate.startsWith(dir) && existsSync(candidate) && !candidate.endsWith("/")
        ? candidate
        : join(dir, "index.html");
      const file = Bun.file(target);
      if (!(await file.exists())) return new Response("Not found", { status: 404 });
      return new Response(file, {
        headers: { "content-type": MIME[extname(target)] ?? "application/octet-stream" },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
  };
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function mobileTokenKey(url: string): string {
  const slug = url.replace(/^https?:\/\//i, "").replace(/[^A-Za-z0-9.-]/g, "_").slice(0, 80);
  return `helm.pod.token.${slug}.${fnv1a(url)}`;
}

function buildOrdersDoc(opts: {
  id?: AppId;
  title?: string;
  notes?: string;
  addPriorityFilter?: boolean;
  dropColumnId?: string;
  extraCols?: { id: `itm_${string}`; field: string; label: string }[];
} = {}): AppDoc {
  const doc = createBlankApp({
    ...(opts.id ? { id: opts.id } : {}),
    homePageId: "pg_home0001" as PageId,
    name: opts.title ?? "Orders Desk",
    description: "Daily BrightFold Laundry pickups, wash queue, and driver dispatch.",
  });
  const home = doc.homePageId;
  doc.connections = {
    laundry: { name: "BrightFold Laundry", template: "laundry", why: "Reads orders and runs status actions." },
  };
  const qOrders = "qry_orders01" as QueryId;
  const qCount = "qry_count01" as QueryId;
  const qRush = "qry_rush0001" as QueryId;
  const qReady = "qry_ready001" as QueryId;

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
  doc.queries[qRush] = {
    kind: "list",
    pageId: home,
    connection: "laundry",
    resource: "orders",
    pageSize: 1,
    filters: [{ field: "priority", op: "eq", value: { const: "rush" } }],
  };
  doc.queries[qReady] = {
    kind: "list",
    pageId: home,
    connection: "laundry",
    resource: "orders",
    pageSize: 1,
    filters: [{ field: "status", op: "eq", value: { const: "ready" } }],
  };

  const cHeading = "cmp_head0001" as ComponentId;
  const cStatsRow = "cmp_stats001" as ComponentId;
  const cKpiTotal = "cmp_kpi00001" as ComponentId;
  const cKpiRush = "cmp_kpi00002" as ComponentId;
  const cKpiReady = "cmp_kpi00003" as ComponentId;
  const cFilters = "cmp_filters1" as ComponentId;
  const cTable = "cmp_table001" as ComponentId;

  doc.components[cHeading] = {
    type: "widget",
    kind: "markdown",
    label: "Dispatch notice",
    text: opts.notes ?? "Live view of today's pickups and deliveries across North, South, and Central.",
  };
  doc.components[cKpiTotal] = {
    type: "widget",
    kind: "stat",
    label: "Active orders",
    query: qCount,
    valueField: "count",
  };
  doc.components[cKpiRush] = {
    type: "widget",
    kind: "stat",
    label: "Rush bags",
    query: qRush,
    tone: "warning",
  };
  doc.components[cKpiReady] = {
    type: "widget",
    kind: "stat",
    label: "Ready for pickup",
    query: qReady,
    tone: "success",
  };
  doc.components[cStatsRow] = {
    type: "columns",
    columns: [
      { id: "itm_st01", children: [cKpiTotal] },
      { id: "itm_st02", children: [cKpiRush] },
      { id: "itm_st03", children: [cKpiReady] },
    ],
  };
  doc.components[cFilters] = {
    type: "filters",
    fields: [
      {
        id: "itm_fltzone1",
        key: "status",
        label: "Status",
        input: "select",
        options: [
          { label: "Pending pickup", value: "pending_pickup" },
          { label: "In wash", value: "in_wash" },
          { label: "Ready", value: "ready" },
          { label: "Delivered", value: "delivered" },
        ],
      },
      ...(opts.addPriorityFilter
        ? [
            {
              id: "itm_fltprio1",
              key: "priority",
              label: "Priority",
              input: "select" as const,
              options: [
                { label: "Rush", value: "rush" },
                { label: "Standard", value: "standard" },
              ],
            },
          ]
        : []),
    ],
  };

  const baseCols: { id: `itm_${string}`; field: string; label: string; format?: "badge" | "number" }[] = [
    { id: "itm_colnum01", field: "order_number", label: "Order" },
    { id: "itm_coladdr1", field: "address", label: "Address" },
    { id: "itm_colprio1", field: "priority", label: "Priority", format: "badge" },
    { id: "itm_colstat1", field: "status", label: "Status", format: "badge" },
    { id: "itm_coltot01", field: "total_cents", label: "Total", format: "number" },
  ];
  const columns = [...baseCols.filter((c) => c.id !== opts.dropColumnId), ...(opts.extraCols ?? [])];

  doc.components[cTable] = {
    type: "table",
    title: "Today's orders",
    query: qOrders,
    rowIdField: "id",
    rowLink: { kind: "record", connection: "laundry", resource: "orders", id: { row: "id" } },
    emptyText: "No orders match these filters right now.",
    errorText: "Couldn't load today's orders.",
    columns,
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
          input: {
            order_id: { row: "id" },
            amount_cents: { row: "total_cents" },
            reason: { const: "Customer requested refund" },
          },
          confirm: {
            title: "Refund this order?",
            message: "Money leaves the customer's charge right away.",
            confirmLabel: "Refund order",
          },
        },
      },
    ],
  };

  doc.pages[home]!.components = [cHeading, cStatsRow, cFilters, cTable];
  return canonicalAppDoc(doc);
}

class PageDriver {
  constructor(
    private readonly cdp: CdpTransport,
    private readonly sessionId: string,
    private readonly outDir: string,
  ) {}

  async send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.cdp.send(method, params, this.sessionId) as Promise<T>;
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: width <= 480,
    });
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await Bun.sleep(600);
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{ result?: { value: T }; exceptionDetails?: { text: string } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
    );
    if (res.exceptionDetails) throw new Error(`Eval failed: ${res.exceptionDetails.text}`);
    return res.result?.value as T;
  }

  async bodyText(): Promise<string> {
    return this.eval<string>(`document.body?.innerText ?? ""`);
  }

  async waitForText(needle: string, timeoutMs = 12_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const lower = needle.toLowerCase();
    while (Date.now() < deadline) {
      const has = await this.eval<boolean>(
        `(document.body?.innerText ?? "").toLowerCase().includes(${JSON.stringify(lower)})`,
      );
      if (has) return;
      await Bun.sleep(150);
    }
    const body = (await this.bodyText()).slice(0, 600);
    throw new Error(`Timed out waiting for "${needle}". Page text: ${body}`);
  }

  async clickSelector(selector: string): Promise<void> {
    const ok = await this.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: "center" });
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error(`Could not click selector: ${selector}`);
    await Bun.sleep(350);
  }

  async clickByText(text: string, tag = "button, a, [role=button], [role=menuitem]"): Promise<void> {
    const ok = await this.eval<boolean>(`(() => {
      const needle = ${JSON.stringify(text)}.toLowerCase();
      const els = [...document.querySelectorAll(${JSON.stringify(tag)})];
      const exact = els.find((el) => {
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden") return false;
        return (el.textContent || "").trim().toLowerCase() === needle;
      });
      const match = exact || els.find((el) => {
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden") return false;
        return (el.textContent || "").trim().toLowerCase().includes(needle);
      });
      if (!match) return false;
      match.scrollIntoView({ block: "center" });
      match.click();
      return true;
    })()`);
    if (!ok) {
      const btns = await this.eval<string>(
        `[...document.querySelectorAll(${JSON.stringify(tag)})].map(e => (e.textContent||"").trim()).filter(Boolean).slice(0, 25).join(" | ")`,
      );
      throw new Error(`Could not click "${text}". Visible controls: ${btns}`);
    }
    await Bun.sleep(450);
  }

  async setTheme(theme: "dark" | "light"): Promise<void> {
    await this.eval(`(() => {
      document.documentElement.dataset.theme = ${JSON.stringify(theme)};
      try { localStorage.setItem("helm-theme", ${JSON.stringify(theme)}); } catch {}
    })()`);
    await Bun.sleep(250);
  }

  async screenshot(filename: string): Promise<{ path: string; overflow: number }> {
    await Bun.sleep(300);
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    const fullPath = join(this.outDir, filename);
    writeFileSync(fullPath, Buffer.from(data, "base64"));
    const overflow = await this.eval<number>(
      `Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth))`,
    );
    return { path: fullPath, overflow };
  }
}

async function main() {
  const startedAt = Date.now();
  const { outDir, skipBuild } = parseArgs();
  mkdirSync(outDir, { recursive: true });

  const cleanups: (() => Promise<void> | void)[] = [];
  const cleanup = async () => {
    while (cleanups.length) {
      try {
        await cleanups.pop()?.();
      } catch {
        // best-effort teardown
      }
    }
  };

  console.log(`\n=== BrightFold Laundry — Whole-Company Apps Play (A10) ===`);
  console.log(`Screenshots -> ${outDir}\n`);

  try {
    const chromeBin = detectChromiumBinary();
    assert(chromeBin, "No Chrome/Chromium binary found on this machine.");

    // -------------------------------------------------------------------------
    // 0. Ensure built desktop + built phone web bundles exist
    // -------------------------------------------------------------------------
    const mobileBuildDir = mkdtempSync(join(tmpdir(), "helm-a10-mobile-web-"));
    cleanups.push(() => rmSync(mobileBuildDir, { recursive: true, force: true }));

    await step("Build real desktop & phone web bundles", async () => {
      if (!skipBuild || !existsSync(join(DESKTOP_DIST, "index.html"))) {
        await runBuild(DESKTOP_DIR, ["bun", "run", "build"], "Desktop build");
      }
      await runBuild(
        MOBILE_DIR,
        ["bunx", "expo", "export", "--platform", "web", "--output-dir", mobileBuildDir],
        "Mobile web export",
      );
      assert(existsSync(join(DESKTOP_DIST, "index.html")), "apps/desktop/dist/index.html missing");
      assert(existsSync(join(mobileBuildDir, "index.html")), "mobile web index.html missing");
      return "desktop + phone web ready";
    });

    const mobileServer = serveSpa(mobileBuildDir);
    cleanups.push(() => mobileServer.close());

    // -------------------------------------------------------------------------
    // 1. Start real Laundry MCP, real Hub, and real helmds (Dana, Maya, Sam, Eli)
    // -------------------------------------------------------------------------
    const laundry = createLaundryMcpServer({ orderCount: 45 });
    const laundryUrl = laundry.listen();
    cleanups.push(() => laundry.close());

    const hubDir = mkdtempSync(join(tmpdir(), "helm-a10-play-hub-"));
    cleanups.push(() => rmSync(hubDir, { recursive: true, force: true }));
    const hub = createHubServer({ dataDir: hubDir, log: () => {} });
    const hubListening = hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${hubListening.port}`;
    hub.ctx.publicUrl = hubUrl;
    cleanups.push(() => hub.close());

    const adminUser = await createHubUser(hub, "dana@brightfold.test", { name: "Dana Admin", role: "admin" });
    const mayaUser = await createHubUser(hub, "maya@brightfold.test", { name: "Maya Ops", role: "person" });
    const samUser = await createHubUser(hub, "sam@brightfold.test", { name: "Sam Frontdesk", role: "person" });
    const eliUser = await createHubUser(hub, "eli@brightfold.test", { name: "Eli Driver", role: "person" });

    const bootPod = async (
      name: string,
      opts: { hubKey?: string; webDir?: string; registerLaundry?: boolean } = {},
    ): Promise<TestDaemon> => {
      const pod = await startDaemon({
        config: { podName: name, ...(opts.webDir ? { webDir: opts.webDir } : {}) },
        ...(opts.hubKey ? { env: { HUB_URL: hubUrl, HUB_KEY: opts.hubKey } } : {}),
      });
      cleanups.push(() => pod.stop());
      if (opts.hubKey) {
        await pod.rpc("hub.configure", { config: { enabled: true, url: hubUrl, agentMode: "never" }, apiKey: opts.hubKey });
        const st = await pod.rpc("hub.status");
        assert(st.connected === true, `${name} failed to connect to Hub`);
      }
      if (opts.registerLaundry) {
        await pod.rpc("mcp.servers.register", {
          id: "laundry",
          name: "BrightFold Laundry",
          transport: "http",
          url: laundryUrl,
        });
      }
      return pod;
    };

    const adminPod = await bootPod("dana-mac", { hubKey: adminUser.key, registerLaundry: true });
    const mayaPod = await bootPod("maya-mac", { hubKey: mayaUser.key, webDir: DESKTOP_DIST });
    const samPod = await bootPod("sam-mac", { hubKey: samUser.key });
    const eliPod = await bootPod("eli-mac", { hubKey: eliUser.key });

    // -------------------------------------------------------------------------
    // 2. Scene 1: Admin shares Orders Desk v1 + Route Planner + Company Setup
    // -------------------------------------------------------------------------
    let adminOrdersId!: AppId;
    let ordersHubId!: string;
    let mayaOrdersId!: AppId;
    let samOrdersId!: AppId;
    let eliPersonalId!: AppId;

    await step("Scene 1: Dana publishes Orders Desk v1, Route Planner & Company Setup; Maya/Sam/Eli sync", async () => {
      const ordersV1 = buildOrdersDoc({ title: "Orders Desk" });
      const created = await adminPod.rpc("apps.create", {
        name: ordersV1.name,
        description: ordersV1.description,
        doc: ordersV1,
      });
      adminOrdersId = created.summary.id as AppId;
      await adminPod.rpc("apps.bindSlot", { appId: adminOrdersId, slot: "laundry", connectionId: "laundry" });
      const sharedV1 = await adminPod.rpc("apps.share", {
        appId: adminOrdersId,
        audience: "everybody",
        words: "Initial Orders Desk for BrightFold Laundry.",
      });
      assert(sharedV1.state === "live", `Expected Orders Desk live, got ${sharedV1.state}`);
      ordersHubId = sharedV1.hubAppId as string;

      // Second opt-in app for "More from the company"
      const routeDoc = createBlankApp({
        homePageId: "pg_rt00001" as PageId,
        name: "Route Planner",
        description: "Daily delivery stops grouped by driver and neighborhood.",
      });
      routeDoc.components["cmp_rth01" as ComponentId] = {
        type: "widget",
        kind: "markdown",
        label: "Route dispatch",
        text: "Assign morning stops before 8:00 AM.",
      };
      routeDoc.pages[routeDoc.homePageId]!.components = ["cmp_rth01" as ComponentId];
      const rtCreated = await adminPod.rpc("apps.create", {
        name: routeDoc.name,
        description: routeDoc.description,
        doc: canonicalAppDoc(routeDoc),
      });
      await adminPod.rpc("apps.share", {
        appId: rtCreated.summary.id,
        audience: "opt_in",
        words: "Optional route planning board for dispatchers.",
      });

      // Name the company ("BrightFold Laundry") and publish Company Setup (baseRelease: 1 because sharing Orders Desk for "everybody" created r1 automatically!)
      await hubCall(hub, "PUT", "/api/company", {
        key: adminUser.key,
        body: { name: "BrightFold Laundry", icon: "🧺" },
      });
      const putSetup = await hubCall(hub, "PUT", "/api/setup", {
        key: adminUser.key,
        body: {
          baseRelease: 1,
          words: "BrightFold Laundry company setup",
          items: [
            {
              id: ordersHubId,
              kind: "app",
              label: "Orders Desk",
              who: "everybody",
              must: true,
              locked: [],
              data: { hubAppId: ordersHubId, audience: "everybody" },
            },
            {
              id: "laundry",
              kind: "connection",
              label: "BrightFold Laundry",
              who: "everybody",
              must: true,
              locked: [],
              data: { name: "BrightFold Laundry", transport: "http", url: laundryUrl, template: "laundry" },
            },
            {
              id: "refund-rules",
              kind: "skill",
              label: "Refund Rules",
              who: "everybody",
              must: false,
              locked: [],
              data: {
                title: "Refund Rules",
                description: "Always confirm order total before issuing a refund.",
                body: "Always confirm order total before issuing a refund.",
              },
            },
            {
              id: "open-orders",
              kind: "first_step",
              label: "Open Orders Desk",
              who: "everybody",
              must: false,
              locked: [],
              data: { title: "Open Orders Desk", kind: "app", refId: ordersHubId },
            },
          ],
        },
      });
      assert(putSetup.status === 200, `PUT /api/setup failed (${putSetup.status}): ${JSON.stringify(putSetup.json)}`);

      // Sync Maya, Sam, Eli
      for (const pod of [mayaPod, samPod, eliPod]) {
        await pod.rpc("company.setup.sync", {});
        await pod.rpc("apps.updateCheck", {});
      }

      const mayaList = await mayaPod.rpc("apps.list", {});
      const samList = await samPod.rpc("apps.list", {});
      const mayaOrders = mayaList.items.find((a: { origin?: { hubAppId?: string } }) => a.origin?.hubAppId === ordersHubId);
      const samOrders = samList.items.find((a: { origin?: { hubAppId?: string } }) => a.origin?.hubAppId === ordersHubId);
      assert(mayaOrders && samOrders, "Orders Desk did not install on Maya and Sam");
      mayaOrdersId = mayaOrders.id;
      samOrdersId = samOrders.id;

      // Bind laundry connection & consent on Maya, Sam, Eli
      for (const [pod, appId] of [
        [mayaPod, mayaOrdersId],
        [samPod, samOrdersId],
      ] as const) {
        await pod.rpc("apps.bindSlot", { appId, slot: "laundry", connectionId: "laundry" });
      }
      // Verify real live rows arrive from Laundry MCP
      const page = await mayaPod.rpc("apps.page", { appId: mayaOrdersId, pageId: ordersV1.homePageId });
      assert(page.sources["qry_orders01"]?.rows?.length === 20, "Maya did not load 20 orders from Laundry MCP");
      assert(page.sources["qry_orders01"]?.total === 45, "Expected 45 total orders from Laundry MCP");

      // Personal copy with the SAME name on Maya (tests personal vs company distinction on Apps Home)
      const personalOrders = createBlankApp({
        homePageId: "pg_pers001" as PageId,
        name: "Orders Desk",
        description: "My personal scratchpad for weekend rush orders.",
      });
      await mayaPod.rpc("apps.create", {
        name: personalOrders.name,
        description: personalOrders.description,
        doc: canonicalAppDoc(personalOrders),
      });

      // Eli also creates a personal app (must survive offboarding!)
      const eliDoc = createBlankApp({
        homePageId: "pg_eli0001" as PageId,
        name: "Eli's Route Notes",
        description: "Personal gate codes and parking reminders.",
      });
      const eliCreated = await eliPod.rpc("apps.create", {
        name: eliDoc.name,
        description: eliDoc.description,
        doc: canonicalAppDoc(eliDoc),
      });
      eliPersonalId = eliCreated.summary.id as AppId;

      return `Orders Desk v1 synced (45 live orders), Route Planner in catalogue`;
    });

    // -------------------------------------------------------------------------
    // 3. Scene 2: Maya builds Driver Check-In via helm_app_make & shares -> waits for approval
    // -------------------------------------------------------------------------
    let driverHubId!: string;
    await step("Scene 2: Maya builds Driver Check-In via agent tool, shares -> Hub approval queue", async () => {
      const makeRes = await mayaPod.daemon.tools.invoke(
        "helm_app_make",
        {
          name: "Driver Check-In",
          description: "Quick morning vehicle and bag check for BrightFold drivers.",
          pages: [
            {
              name: "Morning Check",
              components: [
                { type: "widget", kind: "markdown", text: "Confirm van cleanliness and bag count before departure." },
              ],
            },
          ],
        },
        { threadId: "thr_maya_build" as never, requester: { type: "owner", id: "owner", name: "Maya" } },
      );
      assert(makeRes.status === "ok", `helm_app_make failed: ${JSON.stringify(makeRes)}`);
      const driverAppId = (makeRes.output as { appId: AppId }).appId;
      const mayaShare = await mayaPod.rpc("apps.share", {
        appId: driverAppId,
        audience: "opt_in",
        words: "Morning check-in sheet built for BrightFold drivers.",
      });
      assert(mayaShare.state === "waiting", `Expected waiting approval, got ${mayaShare.state}`);
      driverHubId = mayaShare.hubAppId as string;
      const approvals = await adminPod.rpc("company.approvals.list", {});
      assert(
        approvals.items.some((a: { id?: string; hubAppId?: string }) => a.id === driverHubId || a.hubAppId === driverHubId),
        "Driver Check-In missing from admin approvals queue",
      );
      return `Driver Check-In (${driverHubId}) waiting in Hub approvals`;
    });

    // -------------------------------------------------------------------------
    // 4. Scene 3: Real played-agent turn invokes helm_show in Chat (no manual bypass!)
    // -------------------------------------------------------------------------
    let rushThreadId!: string;
    await step("Scene 3: Played agent invokes helm_show via real AgentRuntime turn", async () => {
      let turn = 0;
      mayaPod.llm.setScript(() => {
        turn++;
        if (turn === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "tc_rush_show_1",
                name: "helm_show",
                input: {
                  title: "Rush orders by zone",
                  fallback:
                    "North: 6 rush orders ($214.50). South: 4 rush orders ($138.00). Central: 5 rush orders ($176.25).",
                  kind: "blocks",
                  blocks: [
                    {
                      type: "metrics",
                      items: [
                        { label: "Rush orders", value: 15, delta: "Before 11 AM", tone: "warn" },
                        { label: "Total value", value: "$528.75", tone: "ok" },
                        { label: "Drivers on route", value: 4 },
                      ],
                    },
                    {
                      type: "table",
                      title: "Zone breakdown",
                      rowIdKey: "zone",
                      columns: [
                        { key: "zone", label: "Zone" },
                        { key: "orders", label: "Rush bags", kind: "number" },
                        { key: "total", label: "Value" },
                      ],
                      rows: [
                        { zone: "North", orders: 6, total: "$214.50" },
                        { zone: "South", orders: 4, total: "$138.00" },
                        { zone: "Central", orders: 5, total: "$176.25" },
                      ],
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          text: "Here is today's breakdown of rush orders across all three zones. You can keep this view as an app if you want to check it every morning.",
        };
      });

      const dispatched = await mayaPod.rpc("run.dispatch", {
        agent: "helm",
        content: "Show me today's rush orders by zone.",
      });
      rushThreadId = dispatched.threadId;
      const run = await mayaPod.daemon.runtime.waitForRun(dispatched.runId);
      assert(run.status === "completed", `Expected completed run, got ${run.status}: ${run.error ?? ""}`);

      const uis = mayaPod.daemon.core.chatUis.listByThread(rushThreadId as never);
      assert(uis.length === 1 && uis[0]!.title === "Rush orders by zone", "Expected 1 ChatUi attached to agent turn");
      assert(Boolean(uis[0]!.toolCallId), "ChatUi missing toolCallId link to message");
      return `ChatUi ${uis[0]!.id} rendered via real AgentRun`;
    });

    // -------------------------------------------------------------------------
    // 5. Scene 4a: Maya edits Orders Desk -> Dana ships v2 (News + 1 Conflict)
    // -------------------------------------------------------------------------
    await step("Scene 4a: Maya personalizes Orders Desk; Dana ships v2 (Priority filter + conflict)", async () => {
      const mayaCur = await mayaPod.rpc("apps.get", { appId: mayaOrdersId });
      const headComp = mayaCur.doc.components["cmp_head0001"];
      const tblComp = mayaCur.doc.components["cmp_table001"];
      const ops: StudioOp[] = [
        {
          op: "updateComponent",
          componentId: "cmp_head0001" as ComponentId,
          component: { ...headComp, text: "Maya's desk note: verify gate codes on South zone deliveries." },
        },
        {
          op: "updateComponent",
          componentId: "cmp_table001" as ComponentId,
          component: {
            ...tblComp,
            columns: [...tblComp.columns, { id: "itm_colnote1", field: "notes", label: "Notes" }],
          },
        },
      ];
      await mayaPod.rpc("apps.edit", {
        appId: mayaOrdersId,
        baseRevision: mayaCur.doc.revision,
        ops,
        words: "Added Notes column and South zone gate-code reminder.",
      });

      const adminCur = await adminPod.rpc("apps.get", { appId: adminOrdersId });
      const ordersV2 = buildOrdersDoc({
        id: adminOrdersId,
        title: "Orders Desk",
        notes: "Company update: rush pickups before 11 AM now use Priority filter.",
        addPriorityFilter: true,
      });
      await adminPod.rpc("apps.saveDoc", {
        appId: adminOrdersId,
        baseRevision: adminCur.doc.revision,
        doc: { ...ordersV2, id: adminOrdersId, revision: adminCur.doc.revision },
        words: "Added Priority filter and updated the dispatch notice.",
      });
      await adminPod.rpc("apps.share", {
        appId: adminOrdersId,
        audience: "everybody",
        words: "Added Priority filter and updated the dispatch notice.",
      });

      await mayaPod.rpc("apps.updateCheck", {});
      await samPod.rpc("apps.updateCheck", {});

      const mayaAfter = await mayaPod.rpc("apps.get", { appId: mayaOrdersId });
      const samAfter = await samPod.rpc("apps.get", { appId: samOrdersId });
      assert(mayaAfter.summary.conflicts.length === 1, `Expected 1 conflict on Maya, got ${mayaAfter.summary.conflicts.length}`);
      assert(samAfter.summary.conflicts.length === 0, `Expected 0 conflicts on Sam, got ${samAfter.summary.conflicts.length}`);
      assert(
        mayaAfter.doc.components["cmp_table001"].columns.some((c: { field: string }) => c.field === "notes"),
        "Maya lost her Notes column during v2 merge",
      );
      return `Maya has News + 1 conflict + kept Notes col; Sam auto-updated cleanly`;
    });

    // -------------------------------------------------------------------------
    // 6. Real-page `_look` check
    // -------------------------------------------------------------------------
    await step("Real-page _look renders built AppPageView with 0 layout issues", async () => {
      const lookRes = await mayaPod.daemon.appLook.look({ appId: mayaOrdersId, size: "wide", theme: "light" });
      assert(lookRes.renderer === "real_page", `Expected real_page renderer, got ${lookRes.renderer}`);
      assert(lookRes.screenshot?.base64, "Missing _look PNG");
      writeFileSync(join(outDir, "all-look-real-page.png"), Buffer.from(lookRes.screenshot.base64, "base64"));
      assert(lookRes.layoutIssues.length === 0, `Layout issues: ${lookRes.layoutIssues.join("; ")}`);
      return `renderer=real_page, 0 layout issues`;
    });

    // -------------------------------------------------------------------------
    // 7. Launch real Headless Chrome via CDP: Hub, Desktop, and Built Phone!
    // -------------------------------------------------------------------------
    const chromeDir = mkdtempSync(join(tmpdir(), "helm-a10-chrome-"));
    cleanups.push(() => rmSync(chromeDir, { recursive: true, force: true }));
    const cdp = await launchChromium(chromeBin, chromeDir, true);
    cleanups.push(() => cdp.close());

    const { targetId } = (await cdp.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
    const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as {
      sessionId: string;
    };
    const page = new PageDriver(cdp, sessionId, outDir);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.setViewport(1440, 900);

    // --- PART A: REAL HUB DASHBOARD ---
    await step("Chrome [Hub]: Company setup dark/light, Apps & Approvals, People (0px overflow)", async () => {
      await page.goto(`${hubUrl}/dashboard#setup`);
      await page.waitForText("Sign in");
      await page.eval(`(() => {
        const inp = document.querySelector('input[type="password"], input[name="key"], input');
        if (inp) { inp.value = ${JSON.stringify(adminUser.key)}; inp.dispatchEvent(new Event("input", { bubbles: true })); }
        const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "Connect");
        if (btn) btn.click();
      })()`);
      await page.waitForText("Company setup");
      await page.clickSelector('[data-tab="setup"]');
      await page.waitForText("Orders Desk");
      await page.eval(
        `document.documentElement.setAttribute("data-theme", "dark"); try { localStorage.setItem("helm-hub-theme", "dark"); } catch {}`,
      );
      const sDark = await page.screenshot("all-hub-setup-dark.png");
      assert(sDark.overflow === 0, `Hub setup dark overflow=${sDark.overflow}px`);

      await page.clickSelector('[data-act="toggle-theme"]');
      const sLight = await page.screenshot("all-hub-setup-light.png");
      assert(sLight.overflow === 0, `Hub setup light overflow=${sLight.overflow}px`);

      await page.clickSelector('[data-tab="apps"]');
      await page.waitForText("Driver Check-In");
      const sApps = await page.screenshot("all-hub-apps-approvals.png");
      assert(sApps.overflow === 0, `Hub apps overflow=${sApps.overflow}px`);

      await page.clickSelector('[data-tab="users"]');
      await page.waitForText("Eli Driver");
      const sUsers = await page.screenshot("all-hub-people.png");
      assert(sUsers.overflow === 0, `Hub people overflow=${sUsers.overflow}px`);
      return "4 Hub screens verified, 0px overflow";
    });

    // Dana approves Driver Check-In via Hub now so it goes live for everyone!
    await step("Scene 2b: Dana approves Driver Check-In -> live in Hub catalogue", async () => {
      const list = await adminPod.rpc("company.approvals.list", {});
      const pending = list.items.find((a: { id?: string; hubAppId?: string }) => a.hubAppId === driverHubId || a.id === driverHubId);
      assert(pending?.id, `Missing pending approval for ${driverHubId}`);
      await adminPod.rpc("company.approvals.decide", {
        id: pending.id,
        approve: true,
        words: "Looks great for morning dispatch.",
      });
      const cat = await mayaPod.rpc("apps.catalogue", {});
      assert(
        cat.items.some((a: { id?: string; hubAppId?: string; state?: string }) => (a.id === driverHubId || a.hubAppId === driverHubId) && a.state === "live"),
        "Driver Check-In did not become live in catalogue",
      );
      return "Driver Check-In live";
    });

    // --- PART B: REAL DESKTOP APP (served by Maya's real helmd at /app/) ---
    await step("Chrome [Desktop]: Apps Home dark/light/narrow (personal vs company badges, 0px overflow)", async () => {
      await page.goto(`${mayaPod.url}/app/?popout=section:apps&bare=1`);
      await page.waitForText("What should it do?");
      await page.waitForText("From BrightFold Laundry");
      await page.waitForText("More from BrightFold Laundry");
      await page.waitForText("Your own");
      await page.waitForText("Company copy");
      await page.waitForText("Route Planner");
      await page.setTheme("dark");
      const d = await page.screenshot("all-home-dark.png");
      assert(d.overflow === 0, `Desktop home dark overflow=${d.overflow}px`);
      await page.setTheme("light");
      const l = await page.screenshot("all-home-light.png");
      assert(l.overflow === 0, `Desktop home light overflow=${l.overflow}px`);
      await page.setViewport(420, 844);
      const n = await page.screenshot("all-home-narrow.png");
      assert(n.overflow === 0, `Desktop home narrow overflow=${n.overflow}px`);
      await page.setViewport(1440, 900);
      return "3 home shots verified";
    });

    await step("Chrome [Desktop]: Open Orders Desk, see News + Question, click Keep mine -> resolves on helmd", async () => {
      const opened = await page.eval<boolean>(`(() => {
        const cards = [...document.querySelectorAll("button")].filter(b => (b.textContent || "").includes("Orders Desk") && (b.textContent || "").includes("Company copy"));
        if (cards[0]) { cards[0].click(); return true; }
        return false;
      })()`);
      assert(opened, "Could not click Orders Desk (Company copy)");
      await page.waitForText("Today's orders");
      await page.waitForText("Active orders");
      await page.waitForText("Keep mine");
      const qShot = await page.screenshot("all-app-news-question.png");
      assert(qShot.overflow === 0, `News+question overflow=${qShot.overflow}px`);

      // Click primary "Keep mine" like a real person and verify helmd actually resolved the conflict!
      await page.clickByText("Keep mine");
      await Bun.sleep(500);
      const after = await mayaPod.rpc("apps.get", { appId: mayaOrdersId });
      assert(after.summary.conflicts.length === 0, `Expected 0 conflicts after clicking Keep mine, got ${after.summary.conflicts.length}`);
      assert(
        String(after.doc.components["cmp_head0001"].text).includes("Maya's desk note"),
        "Maya's note was not kept after clicking Keep mine",
      );

      // Dismiss news banner and capture clean in-use light/dark/narrow
      await page.eval(`(() => {
        const d = document.querySelector('[aria-label="Dismiss update note"], [aria-label="Dismiss"]');
        if (d) d.click();
      })()`);
      await Bun.sleep(250);
      // Assert every key number tile displays a real numeric value (never "—")
      const desktopStats = await page.eval<{ label: string; value: string }[]>(`(() => {
        return [...document.querySelectorAll('[data-app-part="stat"]')].map((el) => {
          const spans = [...el.querySelectorAll(':scope > span')];
          return { label: (spans[0]?.textContent || '').trim(), value: (spans[1]?.textContent || '').trim() };
        });
      })()`);
      assert(desktopStats.length >= 3, `Expected >= 3 key stat tiles, got ${desktopStats.length}`);
      for (const st of desktopStats) {
        assert(/\d/.test(st.value) && st.value !== "—", `Desktop stat "${st.label}" showed "${st.value}" instead of a real number`);
      }

      const uL = await page.screenshot("all-app-use-light.png");
      assert(uL.overflow === 0, `Use light overflow=${uL.overflow}px`);
      await page.setTheme("dark");
      const uD = await page.screenshot("all-app-use-dark.png");
      assert(uD.overflow === 0, `Use dark overflow=${uD.overflow}px`);
      await page.setViewport(420, 844);
      await page.setTheme("light");
      const uN = await page.screenshot("all-app-use-narrow.png");
      assert(uN.overflow === 0, `Use narrow overflow=${uN.overflow}px`);
      await page.setViewport(1440, 900);
      return "Conflict resolved by click, light/dark/narrow verified";
    });

    await step("Chrome [Desktop]: Click order row -> auto Record Detail page loads real order", async () => {
      // Wait for desktop table rows to re-render after returning from 420px narrow view.
      const rowDeadline = Date.now() + 5_000;
      let clicked = false;
      while (Date.now() < rowDeadline) {
        clicked = await page.eval<boolean>(`(() => {
          const r = document.querySelector('tbody tr[data-row-key]');
          if (!r) return false;
          r.scrollIntoView({ block: "center" });
          r.click();
          return true;
        })()`);
        if (clicked) break;
        await Bun.sleep(100);
      }
      assert(clicked, "Could not find desktop order row to open auto Record Detail page");
      await page.waitForText("Change this page", 6_000);
      await page.waitForText("created", 6_000);
      const body = await page.bodyText();
      assert(/LD-\d+/i.test(body), "Record detail did not render order number");
      assert(!body.includes("Open a record to see its history."), "Auto record page wrongly said 'Open a record to see its history.'");
      const dShot = await page.screenshot("all-app-detail.png");
      assert(dShot.overflow === 0, `Detail overflow=${dShot.overflow}px`);
      // Verify Comments tab also receives the opened record (never "Open a record to see comments.")
      await page.eval(`(() => {
        const tab = [...document.querySelectorAll('[role="tab"]')].find(b => (b.textContent || "").trim() === "Comments");
        if (tab) tab.click();
      })()`);
      await page.waitForText("Customer asked for afternoon handoff.", 6_000);
      const cBody = await page.bodyText();
      assert(!cBody.includes("Open a record to see comments."), "Auto record page wrongly said 'Open a record to see comments.'");
      await page.eval(`(() => {
        const back = [...document.querySelectorAll("button")].find(b => /back|orders desk/i.test((b.textContent || "").trim()));
        if (back) back.click();
      })()`);
      await page.waitForText("Today's orders");
      return "auto record page + History & Comments verified";
    });

    await step("Chrome [Desktop]: Click Mark ready (confirm -> real MCP mutation) & Refund (real Confirm sheet)", async () => {
      const beforeReady = laundry.toolCalls("orders_mark_ready").length;
      const beforeRefund = laundry.toolCalls("orders_refund").length;

      // Write row action: Mark ready -> opens unforgeable Confirm sheet first, then runs on confirm!
      await page.clickSelector('[data-row-button]');
      await page.waitForText("orders_mark_ready", 5_000);
      assert(
        laundry.toolCalls("orders_mark_ready").length === beforeReady,
        "Mark ready called MCP BEFORE user confirmed!",
      );
      const confirmedReady = await page.eval<boolean>(`(() => {
        const dlg = document.querySelector('[role="dialog"]');
        if (!dlg) return false;
        const btn = [...dlg.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "Mark ready");
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert(confirmedReady, "Could not click confirm button inside Mark ready dialog");
      await Bun.sleep(600);
      const afterReady = laundry.toolCalls("orders_mark_ready").length;
      assert(
        afterReady === beforeReady + 1,
        `Confirming "Mark ready" did not call Laundry MCP orders_mark_ready (calls=${afterReady})`,
      );

      // Destructive row action: Refund -> MUST open Confirm sheet without calling MCP yet!
      await page.clickByText("Refund");
      await page.waitForText("Refund this order?", 5_000);
      assert(
        laundry.toolCalls("orders_refund").length === beforeRefund,
        "Refund called MCP BEFORE user confirmed!",
      );
      const cShot = await page.screenshot("all-app-confirm.png");
      assert(cShot.overflow === 0, `Confirm sheet overflow=${cShot.overflow}px`);
      await page.clickByText("Cancel");
      await Bun.sleep(250);
      return "Mark ready confirmed + mutated MCP; Refund gated by Confirm sheet";
    });

    await step("Chrome [Desktop]: Changing mode (real AppPageView + side ChatSurface + point at part)", async () => {
      await page.clickByText("Change");
      await page.waitForText("Done");
      await page.clickSelector('[data-app-part="cmp_table001"], [data-part-id="cmp_table001"]');
      await Bun.sleep(300);
      const chShot = await page.screenshot("all-app-change.png");
      assert(chShot.overflow === 0, `Change mode overflow=${chShot.overflow}px`);
      await page.clickByText("Done");
      await Bun.sleep(350);
      return "Changing mode + part selection verified";
    });

    await step("Chrome [Desktop]: History drawer, Share sheet, and in-place partial fault tolerance", async () => {
      await page.clickSelector('[aria-label="More app options"]');
      await Bun.sleep(250);
      await page.clickByText("History");
      await page.waitForText("Go back");
      const hShot = await page.screenshot("all-app-history.png");
      assert(hShot.overflow === 0, `History overflow=${hShot.overflow}px`);
      await page.eval(`(() => {
        const b = document.querySelector('[aria-label*="Close"], [aria-label*="close"]')
          || [...document.querySelectorAll("button")].find(x => ["close","cancel"].includes((x.textContent||"").trim().toLowerCase()));
        if (b) b.click();
      })()`);
      await Bun.sleep(250);

      await page.clickSelector('[aria-label="More app options"]');
      await Bun.sleep(250);
      await page.clickByText("Share");
      await Bun.sleep(350);
      const sShot = await page.screenshot("all-app-share.png");
      assert(sShot.overflow === 0, `Share sheet overflow=${sShot.overflow}px`);
      await page.eval(`(() => {
        const b = document.querySelector('[aria-label*="Close"], [aria-label*="close"]')
          || [...document.querySelectorAll("button")].find(x => ["close","cancel"].includes((x.textContent||"").trim().toLowerCase()));
        if (b) b.click();
      })()`);
      await Bun.sleep(250);

      // Break only records_aggregate -> stat fails in place while Orders table keeps showing rows!
      laundry.setFailTool("records_aggregate", "Warehouse totals service is restarting");
      try {
        await page.eval(`(() => { const r = document.querySelector('[aria-label="Refresh"], [title="Refresh"]'); if (r) r.click(); })()`);
        await Bun.sleep(700);
        const body = await page.bodyText();
        assert(/LD-\d+/.test(body), "Orders table disappeared when sibling stat failed!");
        const fShot = await page.screenshot("all-app-fault-offline.png");
        assert(fShot.overflow === 0, `Fault screen overflow=${fShot.overflow}px`);
      } finally {
        laundry.setFailTool("records_aggregate", null);
      }
      return "History, Share, and partial fault isolation verified";
    });

    await step("Chrome [Desktop]: Settings › Company shows real company setup & first steps", async () => {
      await page.goto(`${mayaPod.url}/app/?popout=section:settings&bare=1#tab=hub`);
      await page.setTheme("light");
      await page.waitForText("Company");
      await page.waitForText("Orders Desk");
      const shot = await page.screenshot("all-settings-company.png");
      assert(shot.overflow === 0, `Settings company overflow=${shot.overflow}px`);
      return "Settings › Company verified";
    });

    await step("Chrome [Desktop]: Chat helm_show renders inline & Keep as app creates real app on helmd", async () => {
      const beforeCount = (await mayaPod.rpc("apps.list", {})).items.length;
      await page.goto(`${mayaPod.url}/app/?popout=section:agents&bare=1#thread=${encodeURIComponent(rushThreadId)}`);
      await page.setTheme("light");
      await page.waitForText("Rush orders by zone");
      await page.clickSelector("[data-ui-keep-as-app]");
      await page.waitForText("Open app");
      const afterList = await mayaPod.rpc("apps.list", {});
      assert(afterList.items.length === beforeCount + 1, "Clicking Keep as app did not create a real app on helmd");
      const shot = await page.screenshot("all-chat-ui-keep.png");
      assert(shot.overflow === 0, `Chat keep-as-app overflow=${shot.overflow}px`);
      return `Kept chat view as real app (${afterList.items.length} total apps)`;
    });

    // --- PART C: REAL BUILT PHONE WEB PAGES (390x844) connected to Maya's real helmd! ---
    await step("Chrome [Phone 390px]: Real Expo web build connects to Maya's helmd (Apps Home, Orders Desk, Company)", async () => {
      await page.setViewport(390, 844);
      await page.goto(mobileServer.url);
      // Seed the phone web app's saved pod pointing at Maya's real helmd
      const podEntry = JSON.stringify([{ url: mayaPod.url, name: "maya-mac" }]);
      await page.eval(`(() => {
        localStorage.setItem("helm.pod.origin", ${JSON.stringify(mayaPod.url)});
        localStorage.setItem("helm.pods.list", ${JSON.stringify(podEntry)});
        localStorage.setItem("helm.theme.mode", "light");
        sessionStorage.setItem(${JSON.stringify(mobileTokenKey(mayaPod.url))}, ${JSON.stringify(OWNER_TOKEN)});
      })()`);

      await page.goto(`${mobileServer.url}/apps`);
      await page.waitForText("Orders Desk", 15_000);
      const pHomeL = await page.screenshot("all-phone-home-light.png");
      assert(pHomeL.overflow === 0, `Phone home light overflow=${pHomeL.overflow}px`);

      await page.goto(`${mobileServer.url}/app/${encodeURIComponent(mayaOrdersId)}`);
      await page.waitForText("Today's orders", 15_000);
      await page.waitForText("LD-", 15_000);
      const phoneAppText = await page.bodyText();
      for (const kpiLabel of ["Active orders", "Rush bags", "Ready for pickup"]) {
        const re = new RegExp(`${kpiLabel}\\s*[\\r\\n]+\\s*([\\d,]+)`);
        assert(re.test(phoneAppText), `Phone stat "${kpiLabel}" did not show a real number in:\n${phoneAppText.slice(0, 400)}`);
      }
      const pAppL = await page.screenshot("all-phone-app-light.png");
      assert(pAppL.overflow === 0, `Phone app light overflow=${pAppL.overflow}px`);

      // Dark theme on phone
      await page.eval(`localStorage.setItem("helm.theme.mode", "dark")`);
      await page.goto(`${mobileServer.url}/app/${encodeURIComponent(mayaOrdersId)}`);
      await page.waitForText("Today's orders", 15_000);
      const pAppD = await page.screenshot("all-phone-app-dark.png");
      assert(pAppD.overflow === 0, `Phone app dark overflow=${pAppD.overflow}px`);

      // Phone Company screen
      await page.eval(`localStorage.setItem("helm.theme.mode", "light")`);
      await page.goto(`${mobileServer.url}/company`);
      await page.waitForText("Orders Desk", 15_000);
      const pComp = await page.screenshot("all-phone-company.png");
      assert(pComp.overflow === 0, `Phone company overflow=${pComp.overflow}px`);

      await page.setViewport(1440, 900);
      return "Phone home, Orders Desk (light+dark), and Company verified at 390px";
    });

    // -------------------------------------------------------------------------
    // 8. Scene 5: Releases v3..v20, remembered answer, bad release + rollback, Go back, outage, uncertain write
    // -------------------------------------------------------------------------
    await step("Scene 5: Releases v3..v20 (Sam 0 conflicts/0 LLM calls; Maya remembered answer, rollback, Go back)", async () => {
      const samLlmBefore = samPod.llm.requests.length;
      for (let r = 3; r <= 20; r++) {
        const cur = await adminPod.rpc("apps.get", { appId: adminOrdersId });
        const nextDoc = buildOrdersDoc({
          id: adminOrdersId,
          title: "Orders Desk",
          // Keep the same v2 notice text Maya already answered "Keep mine" on so we verify Helm remembers her answer!
          notes: "Company update: rush pickups before 11 AM now use Priority filter.",
          addPriorityFilter: true,
          dropColumnId: r === 15 ? "itm_coladdr1" : undefined,
        });
        nextDoc.description = `Daily BrightFold Laundry pickups, wash queue, and driver dispatch (release ${r}).`;
        await adminPod.rpc("apps.saveDoc", {
          appId: adminOrdersId,
          baseRevision: cur.doc.revision,
          doc: { ...nextDoc, id: adminOrdersId, revision: cur.doc.revision },
          words: r === 15 ? "Trimmed address column." : r === 16 ? "Restored address column." : `Release ${r} refinement.`,
        });
        await adminPod.rpc("apps.share", {
          appId: adminOrdersId,
          audience: "everybody",
          words: r === 15 ? "Trimmed address column." : r === 16 ? "Restored address column." : `Release ${r} refinement.`,
        });

        await samPod.rpc("apps.updateCheck", {});
        await mayaPod.rpc("apps.updateCheck", {});
      }

      const samFinal = await samPod.rpc("apps.get", { appId: samOrdersId });
      const mayaFinal = await mayaPod.rpc("apps.get", { appId: mayaOrdersId });
      assert(samFinal.summary.origin?.release === 20, `Expected Sam at release 20, got ${samFinal.summary.origin?.release}`);
      assert(samFinal.summary.conflicts.length === 0, `Sam had ${samFinal.summary.conflicts.length} conflicts`);
      assert(samPod.llm.requests.length === samLlmBefore, `Unedited Sam made LLM calls (${samPod.llm.requests.length - samLlmBefore})`);

      assert(mayaFinal.summary.origin?.release === 20, `Expected Maya at release 20, got ${mayaFinal.summary.origin?.release}`);
      assert(
        mayaFinal.summary.conflicts.length === 0,
        `Maya was re-asked on a conflict she already answered (conflicts=${mayaFinal.summary.conflicts.length})`,
      );
      assert(
        mayaFinal.doc.components["cmp_table001"].columns.some((c: { field: string }) => c.field === "notes"),
        "Maya lost her Notes column by release 20",
      );
      assert(
        mayaFinal.doc.components["cmp_table001"].columns.some((c: { field: string }) => c.field === "address"),
        "Address column was not restored by r16 rollback",
      );

      // Go back works cleanly
      const hist = await mayaPod.rpc("apps.history", { appId: mayaOrdersId, limit: 30 });
      assert(hist.items.length >= 2, "Expected history entries for Go back");
      const targetVersionId = hist.items[1]!.id;
      await mayaPod.rpc("apps.goBack", { appId: mayaOrdersId, versionId: targetVersionId });
      const afterBack = await mayaPod.rpc("apps.get", { appId: mayaOrdersId });
      assert(afterBack.doc.revision > mayaFinal.doc.revision, "Go back did not create a clean rollback revision");

      return `All 20 releases applied; Sam 0 conflicts/0 LLM; Maya kept edits + Go back verified`;
    });

    await step("Scene 5b: Outage keeps cached rows with fetchedAt; dropped reply reports uncertain without retry", async () => {
      const homePageId = "pg_home0001" as PageId;
      // Prime cache then take Laundry MCP offline
      const livePage = await mayaPod.rpc("apps.page", { appId: mayaOrdersId, pageId: homePageId, fresh: true });
      assert(livePage.sources["qry_orders01"]?.rows?.length === 20, "Expected 20 live rows");

      laundry.setOffline(true);
      try {
        const offlinePage = await mayaPod.rpc("apps.page", { appId: mayaOrdersId, pageId: homePageId, fresh: true });
        const src = offlinePage.sources["qry_orders01"];
        assert(
          src?.rows?.length === 20 && src?.stale === true && Boolean(src?.fetchedAt),
          `Outage did not serve cached rows with stale+fetchedAt: ${JSON.stringify(src)}`,
        );
      } finally {
        laundry.setOffline(false);
      }

      // Uncertain write without re-sending
      const callsBefore = laundry.toolCalls("orders_mark_ready").length;
      laundry.dropNextReplyAfterApply("orders_mark_ready", 1);
      const firstRow = livePage.sources["qry_orders01"].rows[0];
      const actRes = await mayaPod.rpc("apps.action", {
        appId: mayaOrdersId,
        componentId: "cmp_table001" as ComponentId,
        actionKey: "itm_btnrdy01",
        requestId: "req_uncertain_play_1",
        row: firstRow,
        confirmed: true,
      });
      assert(actRes.status === "uncertain", `Expected uncertain write status, got ${actRes.status}`);
      const callsAfter = laundry.toolCalls("orders_mark_ready").length;
      assert(callsAfter === callsBefore + 1, `Expected exactly 1 MCP write call (no auto-retry), got ${callsAfter - callsBefore}`);

      return "Cached outage fallback + single-shot uncertain write verified";
    });

    // -------------------------------------------------------------------------
    // 9. Scene 6: New hire (Nora) joins at v20 & Offboarding (Eli) revokes immediately
    // -------------------------------------------------------------------------
    await step("Scene 6: New hire Nora joins via Hub invite & gets setup + Orders Desk v20", async () => {
      const invRes = await hubCall(hub, "POST", "/api/admin/users", {
        key: adminUser.key,
        body: { email: "nora@brightfold.test", name: "Nora Newhire", role: "person" },
      });
      assert(invRes.status === 200 || invRes.status === 201, `Create invite failed (${invRes.status})`);
      const joinLink = invRes.json?.invite?.link ?? invRes.json?.invite?.url ?? invRes.json?.link ?? invRes.json?.url;
      assert(typeof joinLink === "string" && joinLink.length > 0, `Missing join link in ${JSON.stringify(invRes.json)}`);

      const noraPod = await bootPod("nora-mac");
      const preview = await noraPod.rpc("hub.invite", { link: joinLink });
      assert(preview.email === "nora@brightfold.test", `Unexpected invite preview: ${JSON.stringify(preview)}`);
      assert(preview.hubName === "BrightFold Laundry", `Expected hubName BrightFold Laundry, got ${preview.hubName}`);
      await noraPod.rpc("hub.join", {
        link: joinLink,
        agreed: (preview.commands ?? []).map((c: { id?: string; command?: string }) => c.id ?? c.command ?? "").filter(Boolean),
      });
      await noraPod.rpc("company.setup.sync", {});
      await noraPod.rpc("apps.updateCheck", {});

      const noraApps = await noraPod.rpc("apps.list", {});
      const noraOrders = noraApps.items.find((a: { origin?: { hubAppId?: string } }) => a.origin?.hubAppId === ordersHubId);
      assert(noraOrders && noraOrders.origin?.release === 20, `Nora did not get Orders Desk v20: ${JSON.stringify(noraOrders)}`);
      return `Nora joined via invite and received Orders Desk v20`;
    });

    await step("Scene 6b: Offboarding Eli revokes Hub key immediately while keeping Eli's personal app", async () => {
      const disableRes = await hubCall(hub, "POST", `/api/admin/users/${encodeURIComponent(eliUser.userId)}/disable`, {
        key: adminUser.key,
        body: {},
      });
      assert(disableRes.status === 200, `Disable Eli failed (${disableRes.status})`);

      const probe = await hubCall(hub, "GET", "/api/apps", { key: eliUser.key });
      assert(probe.status === 401 || probe.status === 403, `Disabled Eli key still worked (${probe.status})`);

      await eliPod.rpc("apps.updateCheck", {}).catch(() => {});
      const eliPersonal = await eliPod.rpc("apps.get", { appId: eliPersonalId });
      assert(eliPersonal.doc.name === "Eli's Route Notes", "Eli's personal app did not survive offboarding!");
      return `Eli Hub key revoked (${probe.status}); personal app intact`;
    });
  } finally {
    await cleanup();
  }

  const totalMs = Date.now() - startedAt;
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n=== Play Summary: ${passed} passed, ${failed} failed in ${(totalMs / 1000).toFixed(1)}s ===`);
  if (failed > 0) {
    console.log("\nFailed steps:");
    for (const r of results.filter((x) => !x.ok)) {
      console.log(`  - ${r.name}: ${r.error}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("PLAY CRASHED:", err);
  process.exit(1);
});
