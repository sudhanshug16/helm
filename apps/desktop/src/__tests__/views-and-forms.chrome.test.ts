import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  newId,
  type AppId,
  type ComponentId,
  type PageId,
  type QueryId,
  type ThreadId,
} from "@helm/protocol";

const DAEMON_SERVER_MODULE = "../../../../packages/daemon/src/server";
type DaemonInstance = {
  start(): Promise<unknown>;
  stop(): Promise<void>;
  listeners: { url: string }[];
  mcpClients: { register(spec: Record<string, unknown>): void };
  core: {
    apps: {
      create(input: Record<string, unknown>): unknown;
      setSlotBinding(appId: AppId, slot: string, connectionId: string): unknown;
    };
    createThread(input: Record<string, unknown>): { id: ThreadId; roleId: string };
    replyToThread(threadId: ThreadId, input: Record<string, unknown>): unknown;
    startRun(input: Record<string, unknown>): { id: string };
    runs: {
      updateStatus(id: string, status: string, extra?: Record<string, unknown>): void;
      cancel(id: string): void;
    };
  };
  tools: { invoke(name: string, input: Record<string, unknown>, ctx: Record<string, unknown>): Promise<unknown> };
};

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));

const CHROME_BIN = CHROME_CANDIDATES.find((p) => existsSync(p));
const DESKTOP_DIST = resolve(import.meta.dir, "..", "..", "dist");

/** Minimal Chrome DevTools Protocol client over WebSocket (zero external deps). */
class CdpClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private eventHandlers = new Map<string, Set<(params: any) => void>>();
  private ws: WebSocket;
  readonly consoleErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.consoleErrors.push(details?.exception?.description ?? details?.text ?? "exception");
      }
      if (msg.method) {
        for (const fn of this.eventHandlers.get(msg.method) ?? []) fn(msg.params);
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message));
        else entry.resolve(msg.result);
      }
    };
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res();
      ws.onerror = () => rej(new Error("CDP WebSocket failed to connect"));
    });
    return new CdpClient(ws);
  }

  on(method: string, fn: (params: any) => void): () => void {
    let set = this.eventHandlers.get(method);
    if (!set) this.eventHandlers.set(method, set = new Set());
    set.add(fn);
    return () => set!.delete(fn);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP ${method} timed out (console: ${this.consoleErrors.slice(-3).join(" | ")})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); res(v); },
        reject: (e) => { clearTimeout(timer); rej(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string, timeoutMs = 20_000): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, timeoutMs);
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    }
    return res?.result?.value as T;
  }

  async setViewport(width: number, height: number, mobile = false) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile,
    });
  }

  async metrics(): Promise<{ jsHeapMB: number; documents: number; frames: number; nodes: number }> {
    await this.send("HeapProfiler.collectGarbage");
    await new Promise((r) => setTimeout(r, 80));
    await this.send("HeapProfiler.collectGarbage");
    const res = await this.send("Performance.getMetrics") as { metrics: { name: string; value: number }[] };
    const map = new Map(res.metrics.map((m) => [m.name, m.value]));
    return {
      jsHeapMB: Math.round(((map.get("JSHeapUsedSize") ?? 0) / (1024 * 1024)) * 100) / 100,
      documents: map.get("Documents") ?? 0,
      frames: map.get("Frames") ?? 0,
      nodes: map.get("Nodes") ?? 0,
    };
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function launchChrome(): Promise<{ proc: ReturnType<typeof Bun.spawn>; cdp: CdpClient; userDataDir: string }> {
  const userDataDir = mkdtempSync(join(tmpdir(), "helm-chrome-views-"));
  const proc = Bun.spawn([
    CHROME_BIN!,
    "--headless=new",
    "--remote-debugging-port=0",
    "--use-mock-keychain",
    "--password-store=basic",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--disable-gpu",
    "about:blank",
  ], { stdout: "ignore", stderr: "pipe" });

  const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  let browserWs = "";
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
    if (m) { browserWs = m[1]!; break; }
  }
  reader.releaseLock();
  if (!browserWs) {
    proc.kill();
    rmSync(userDataDir, { recursive: true, force: true });
    throw new Error(`Chrome did not expose DevTools URL. stderr: ${buf.slice(0, 400)}`);
  }

  const port = new URL(browserWs).port;
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) {
    proc.kill();
    rmSync(userDataDir, { recursive: true, force: true });
    throw new Error("No page target found in headless Chrome");
  }
  const cdp = await CdpClient.connect(page.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Performance.enable");
  await cdp.send("HeapProfiler.enable");
  return { proc, cdp, userDataDir };
}

/** Tiny Streamable HTTP MCP server whose record updates on demand (simulating live updates every second). */
function startLiveOrderMcp() {
  let state = {
    id: "ord_31",
    customer: "Maya Lin (v0)",
    notes: "Original note",
    updated_at: "2027-01-02T09:00:00.000Z",
  };
  let tick = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json().catch(() => ({}))) as {
        id?: string | number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const reply = (result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }), {
          headers: { "content-type": "application/json" },
        });
      if (body.method === "initialize") {
        return reply({
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "live-laundry", version: "1.0.0" },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return reply({
          tools: [
            {
              name: "order_get",
              description: "Get one order",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object", properties: { id: { type: "string" } } },
            },
            {
              name: "order_save",
              description: "Save order",
              annotations: { readOnlyHint: false },
              inputSchema: {
                type: "object",
                properties: { customer: { type: "string" }, notes: { type: "string" } },
              },
            },
          ],
        });
      }
      if (body.method === "tools/call") {
        const name = body.params?.name;
        if (name === "order_get") {
          return reply({ content: [{ type: "text", text: JSON.stringify(state) }] });
        }
        if (name === "order_save") {
          const args = body.params?.arguments ?? {};
          state = {
            ...state,
            ...(typeof args.customer === "string" ? { customer: args.customer } : {}),
            ...(typeof args.notes === "string" ? { notes: args.notes } : {}),
            updated_at: new Date().toISOString(),
          };
          return reply({ content: [{ type: "text", text: JSON.stringify({ ok: true, order: state }) }] });
        }
      }
      return reply({});
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    bump(opts?: { changeNotes?: string }) {
      tick += 1;
      state = {
        ...state,
        customer: `Maya Lin (v${tick})`,
        ...(opts?.changeNotes !== undefined ? { notes: opts.changeNotes } : {}),
        updated_at: new Date(Date.parse("2027-01-02T09:00:00.000Z") + tick * 1000).toISOString(),
      };
      return { ...state, tick };
    },
    reset() {
      tick = 0;
      state = {
        id: "ord_31",
        customer: "Maya Lin (v0)",
        notes: "Original note",
        updated_at: "2027-01-02T09:00:00.000Z",
      };
    },
    stop() {
      server.stop(true);
    },
  };
}

const SKIP = !CHROME_BIN || !existsSync(join(DESKTOP_DIST, "index.html"));

describe.skipIf(SKIP)("Real headless Chrome plays against throwaway helmd (desktop & phone widths)", () => {
  let tmpHome = "";
  let daemon: DaemonInstance;
  let baseUrl = "";
  let mcp: ReturnType<typeof startLiveOrderMcp>;
  let chrome: { proc: ReturnType<typeof Bun.spawn>; cdp: CdpClient; userDataDir: string };

  let formAppId: AppId;
  let emptyThreadId: ThreadId;
  let loopThreadId: ThreadId;
  let neverReadyThreadId: ThreadId;
  let interruptedThreadId: ThreadId;
  let failedThreadId: ThreadId;
  let fortyViewsThreadId: ThreadId;

  beforeAll(async () => {
    tmpHome = mkdtempSync(join(tmpdir(), "helm-chrome-helmd-"));
    mcp = startLiveOrderMcp();

    const { HelmDaemon } = (await import(DAEMON_SERVER_MODULE)) as {
      HelmDaemon: new (opts: Record<string, unknown>) => DaemonInstance;
    };
    daemon = new HelmDaemon({
      config: {
        port: 0,
        podName: "chrome-play",
        dataDir: tmpHome,
        dbPath: join(tmpHome, "helm.sqlite"),
        webDir: DESKTOP_DIST,
        enablePlaywright: false,
        syncIntervalMs: 600_000,
      },
      env: { PATH: "/usr/bin:/bin" },
      background: false,
    });
    await daemon.start();
    const addr = daemon.listeners[0]!.url;
    baseUrl = addr.replace(/\/+$/, "");

    // Register live MCP connection
    daemon.mcpClients.register({
      id: "laundry",
      name: "Suds & Fold",
      transport: "http",
      url: mcp.url,
      enabled: true,
    });

    // 1. Seed Form App backed by live order_get tool
    formAppId = "app_01CHROMEFORMPLAY1" as AppId;
    const pageId = "pg_form0001" as PageId;
    const queryId = "qry_ord0001" as QueryId;
    const formId = "cmp_form001" as ComponentId;
    const formDoc = canonicalAppDoc({
      schemaVersion: APP_SCHEMA_VERSION,
      id: formAppId,
      name: "Live Order Intake",
      description: "Edit order while updates arrive",
      revision: 1,
      homePageId: pageId,
      connections: { laundry: { name: "Suds & Fold", url: mcp.url, why: "Read and update orders" } },
      pages: { [pageId]: { name: "Edit", components: [formId] } },
      queries: {
        [queryId]: {
          pageId,
          kind: "tool",
          connection: "laundry",
          tool: "order_get",
          args: { id: { const: "ord_31" } },
        },
      },
      components: {
        [formId]: {
          type: "form",
          title: "Edit Order",
          connection: "laundry",
          tool: "order_save",
          record: queryId,
          fields: [
            { id: "fld_cust01", name: "customer", label: "Customer", input: "text", required: true },
            { id: "fld_note01", name: "notes", label: "Special instructions", input: "textarea", required: false },
          ],
          submitLabel: "Save order",
        },
      },
    });
    daemon.core.apps.create({ name: formDoc.name, about: formDoc.description ?? "", doc: formDoc, by: "me", words: "Initial" });
    daemon.core.apps.setSlotBinding(formAppId, "laundry", "laundry");

    // 2. Empty chat (baseline / leave target)
    const emptyThread = daemon.core.createThread({ kind: "side_chat", title: "Empty Chat" });
    emptyThreadId = emptyThread.id;

    // 3. Chat with infinite-loop HTML view
    const loopThread = daemon.core.createThread({ kind: "side_chat", title: "Looping View Chat" });
    loopThreadId = loopThread.id;
    const loopOut = await daemon.tools.invoke(
      "helm_show",
      {
        title: "Infinite Loop Widget",
        fallback: "Plain fallback: 12 washing, 5 ready.",
        kind: "html",
        html: "<div>Loading…</div><script>while (true) {}</script>",
      },
      { threadId: loopThread.id, runId: newId("run"), toolCallId: "tc_loop_1" },
    );
    daemon.core.replyToThread(loopThread.id, {
      authorType: "agent",
      authorId: loopThread.roleId,
      authorName: "Helm",
      content: "Here is the live chart.",
      toolCalls: [{ id: "tc_loop_1", tool: "helm_show", input: { title: "Infinite Loop Widget" }, status: "succeeded", output: String(loopOut) }],
      order: [{ text: 23 }, { tool: "tc_loop_1" }],
    });

    // 4. Chat with normal HTML view (we stall app-sandbox.html via CDP Fetch to simulate shell never saying ready)
    const neverThread = daemon.core.createThread({ kind: "side_chat", title: "Never Ready View Chat" });
    neverReadyThreadId = neverThread.id;
    const neverOut = await daemon.tools.invoke(
      "helm_show",
      {
        title: "Unready Shell Widget",
        fallback: "Plain fallback when shell never replies: 8 bags waiting.",
        kind: "html",
        html: "<div id='ok-content'>Shell loaded fine!</div>",
      },
      { threadId: neverThread.id, runId: newId("run"), toolCallId: "tc_never_1" },
    );
    daemon.core.replyToThread(neverThread.id, {
      authorType: "agent",
      authorId: neverThread.roleId,
      authorName: "Helm",
      content: "Checking bags.",
      toolCalls: [{ id: "tc_never_1", tool: "helm_show", input: { title: "Unready Shell Widget" }, status: "succeeded", output: String(neverOut) }],
      order: [{ text: 14 }, { tool: "tc_never_1" }],
    });

    // 5. Chat with stopped turn mid-view (1 succeeded helm_show + 1 unfinished running helm_show on cancelled run)
    const interThread = daemon.core.createThread({ kind: "side_chat", title: "Stopped Turn Chat" });
    interruptedThreadId = interThread.id;
    const runCancel = daemon.core.startRun({ agentId: interThread.roleId, threadId: interThread.id });
    daemon.core.runs.updateStatus(runCancel.id, "running");
    const shownOut = await daemon.tools.invoke(
      "helm_show",
      {
        title: "Partial Laundry Chart",
        fallback: "Washing: 8, Ready: 3",
        kind: "blocks",
        blocks: [{ type: "metrics", items: [{ label: "Washing", value: "8" }, { label: "Ready", value: "3" }] }],
      },
      { threadId: interThread.id, runId: runCancel.id, toolCallId: "tc_cancel_1" },
    );
    const partialText = "Here are today's counts before checking drivers.";
    daemon.core.replyToThread(interThread.id, {
      authorType: "agent",
      authorId: interThread.roleId,
      authorName: "Helm",
      runId: runCancel.id,
      content: partialText,
      toolCalls: [
        { id: "tc_cancel_1", tool: "helm_show", input: { title: "Partial Laundry Chart" }, status: "succeeded", output: String(shownOut) },
        { id: "tc_cancel_2", tool: "helm_show", input: { title: "Drivers Table" }, status: "running" },
      ],
      order: [{ text: 23 }, { tool: "tc_cancel_1" }, { text: partialText.length - 23 }, { tool: "tc_cancel_2" }],
    });
    daemon.core.runs.cancel(runCancel.id);

    // 6. Chat with failed turn right after helm_show before saving any message
    const failThread = daemon.core.createThread({ kind: "side_chat", title: "Failed Turn Chat" });
    failedThreadId = failThread.id;
    const runFail = daemon.core.startRun({ agentId: failThread.roleId, threadId: failThread.id });
    daemon.core.runs.updateStatus(runFail.id, "running");
    await daemon.tools.invoke(
      "helm_show",
      {
        title: "Kept View Before Failure",
        fallback: "Orders: 99",
        kind: "blocks",
        blocks: [{ type: "metrics", items: [{ label: "Orders", value: "99" }] }],
      },
      { threadId: failThread.id, runId: runFail.id, toolCallId: "tc_fail_1" },
    );
    daemon.core.runs.updateStatus(runFail.id, "failed", { error: "Upstream model stream reset" });

    // 7. Chat with 40 views (20 HTML sandbox views + 20 blocks views, including large payloads)
    const fortyThread = daemon.core.createThread({ kind: "side_chat", title: "40 Views Scroll Chat" });
    fortyViewsThreadId = fortyThread.id;
    for (let i = 1; i <= 40; i++) {
      const tcId = `tc_40_${i}`;
      const isHtml = i % 2 === 0;
      const out = await daemon.tools.invoke(
        "helm_show",
        isHtml
          ? {
              title: `HTML View #${i}`,
              fallback: `Fallback table #${i}`,
              kind: "html",
              height: 180,
              html: `<div style="padding:12px;font-family:system-ui"><h4>Widget #${i}</h4><p>${"Order batch summary row. ".repeat(i % 10 === 0 ? 400 : 12)}</p></div>`,
            }
          : {
              title: `Blocks View #${i}`,
              fallback: `Fallback metrics #${i}`,
              kind: "blocks",
              blocks: [
                { type: "metrics", items: [{ label: `Batch ${i}`, value: String(i * 10) }, { label: "Ready", value: String(i) }] },
                {
                  type: "table",
                  rowIdKey: "id",
                  columns: [{ key: "id", label: "Order" }, { key: "customer", label: "Customer" }, { key: "status", label: "Status", kind: "badge" }],
                  rows: Array.from({ length: 5 }, (_, r) => ({ id: `ORD-${i}-${r + 1}`, customer: `Customer ${r + 1}`, status: r % 2 === 0 ? "ready" : "washing" })),
                },
              ],
            },
        { threadId: fortyThread.id, runId: newId("run"), toolCallId: tcId },
      );
      const text = `View #${i} from the laundry report.`;
      daemon.core.replyToThread(fortyThread.id, {
        authorType: "agent",
        authorId: fortyThread.roleId,
        authorName: "Helm",
        content: text,
        toolCalls: [{ id: tcId, tool: "helm_show", input: { title: `View #${i}` }, status: "succeeded", output: String(out) }],
        order: [{ text: text.length }, { tool: tcId }],
      });
    }

    chrome = await launchChrome();
  }, 45_000);

  afterAll(async () => {
    chrome?.cdp.close();
    try {
      chrome?.proc.kill();
      await Promise.race([chrome?.proc.exited, new Promise((r) => setTimeout(r, 1500))]);
    } catch { /* ignore */ }
    if (chrome?.userDataDir) rmSync(chrome.userDataDir, { recursive: true, force: true });
    await daemon?.stop().catch(() => {});
    mcp?.stop();
    if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
  });

  async function waitForSelector(selector: string, timeoutMs = 10_000): Promise<boolean> {
    return chrome.cdp.eval<boolean>(`new Promise((res) => {
      const deadline = Date.now() + ${timeoutMs};
      const tick = () => {
        if (document.querySelector(${JSON.stringify(selector)})) return res(true);
        if (Date.now() > deadline) return res(false);
        setTimeout(tick, 40);
      };
      tick();
    })`, timeoutMs + 2_000);
  }

  for (const vp of [
    { name: "desktop", width: 1280, height: 800, mobile: false },
    { name: "phone", width: 390, height: 844, mobile: true },
  ] as const) {
    test(`[${vp.name} ${vp.width}x${vp.height}] 1. Typing into a form while updates arrive every second + reload persistence + Use it`, async () => {
      mcp.reset();
      await chrome.cdp.setViewport(vp.width, vp.height, vp.mobile);
      await chrome.cdp.send("Page.navigate", { url: `${baseUrl}/app/?popout=section:apps&bare=1#app=${formAppId}` });
      expect(await waitForSelector('[data-form-field="notes"]', 12_000)).toBe(true);

      // Clear any leftover draft from prior viewport run and force a fresh read after mcp.reset()
      await chrome.cdp.eval(`sessionStorage.clear(); window.__beforeReload = true;`);
      await chrome.cdp.send("Page.reload");
      const reloadedForm = await chrome.cdp.eval<boolean>(`new Promise((res) => {
        const deadline = Date.now() + 12000;
        const tick = () => {
          if (!window.__beforeReload && document.querySelector('[data-form-field="notes"]')) return res(true);
          if (Date.now() > deadline) return res(false);
          setTimeout(tick, 40);
        };
        tick();
      })`);
      expect(reloadedForm).toBe(true);
      await chrome.cdp.eval(`document.querySelector('button[aria-label="Refresh"]')?.click()`);

      // Wait until initial record loads into notes
      const loadedInitial = await chrome.cdp.eval<boolean>(`new Promise((res) => {
        const deadline = Date.now() + 6000;
        const tick = () => {
          const el = document.querySelector('[data-form-field="notes"]');
          if (el && el.value === "Original note") return res(true);
          if (Date.now() > deadline) return res(false);
          setTimeout(tick, 40);
        };
        tick();
      })`);
      expect(loadedInitial).toBe(true);

      // Type into `notes` while server updates arrive every 1 second (3 ticks; tick 2 also changes `notes` remotely)
      await chrome.cdp.eval(`(() => {
        const el = document.querySelector('[data-form-field="notes"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(el, "Typed by person: air dry cashmere");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);

      for (let step = 1; step <= 3; step++) {
        await new Promise((r) => setTimeout(r, 1_000));
        if (step === 2) mcp.bump({ changeNotes: "Remote note from dispatch" });
        else mcp.bump();
        await chrome.cdp.eval(`document.querySelector('button[aria-label="Refresh"]')?.click()`);
        await new Promise((r) => setTimeout(r, 250));
      }

      const afterUpdates = await chrome.cdp.eval<{
        customer: string;
        notes: string;
        remoteLine: string;
      }>(`(() => ({
        customer: document.querySelector('[data-form-field="customer"]')?.value || "",
        notes: document.querySelector('[data-form-field="notes"]')?.value || "",
        remoteLine: document.querySelector('[data-field-remote-change="notes"]')?.textContent || "",
      }))()`);

      expect(afterUpdates.customer).toBe("Maya Lin (v3)");
      expect(afterUpdates.notes).toBe("Typed by person: air dry cashmere");
      expect(afterUpdates.remoteLine).toContain("Remote note from dispatch");
      expect(afterUpdates.remoteLine).toContain("Use it");

      // Reload the browser page: typed text survives reload!
      await chrome.cdp.send("Page.reload");
      expect(await waitForSelector('[data-form-field="notes"]', 12_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 400));
      const afterReload = await chrome.cdp.eval<string>(`document.querySelector('[data-form-field="notes"]')?.value || ""`);
      expect(afterReload).toBe("Typed by person: air dry cashmere");

      // Click "Use it" to adopt the remote value
      await chrome.cdp.eval(`document.querySelector('[data-use-remote-value="notes"]')?.click()`);
      await new Promise((r) => setTimeout(r, 150));
      const afterUseIt = await chrome.cdp.eval<{ notes: string; hasRemoteLine: boolean }>(`(() => ({
        notes: document.querySelector('[data-form-field="notes"]')?.value || "",
        hasRemoteLine: Boolean(document.querySelector('[data-field-remote-change="notes"]')),
      }))()`);
      expect(afterUseIt.notes).toBe("Remote note from dispatch");
      expect(afterUseIt.hasRemoteLine).toBe(false);
    }, 30_000);

    test(`[${vp.name} ${vp.width}x${vp.height}] 2. View looping forever AND view whose shell never says ready fall back within 5s with Show again`, async () => {
      await chrome.cdp.setViewport(vp.width, vp.height, vp.mobile);

      // 2A: Infinite loop view
      await chrome.cdp.send("Page.navigate", { url: `${baseUrl}/app/?popout=section:agents&bare=1#thread=${loopThreadId}` });
      expect(await waitForSelector("[data-ui-part]", 10_000)).toBe(true);

      // Verify parent stays responsive while iframe spins, then fallback appears within ~6s
      const loopResult = await chrome.cdp.eval<{ maxTickLagMs: number; fallbackText: string; hasShowAgain: boolean }>(`(async () => {
        let maxLag = 0;
        for (let i = 0; i < 6; i++) {
          const t0 = performance.now();
          await new Promise((r) => setTimeout(r, 50));
          const lag = performance.now() - t0 - 50;
          if (lag > maxLag) maxLag = lag;
        }
        const deadline = Date.now() + 7500;
        while (!document.querySelector("[data-ui-fallback]") && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
        const fb = document.querySelector("[data-ui-fallback]");
        return {
          maxTickLagMs: Math.round(maxLag),
          fallbackText: fb ? fb.textContent || "" : "",
          hasShowAgain: Boolean(fb && fb.textContent && fb.textContent.includes("Show again")),
        };
      })()`, 15_000);

      expect(loopResult.maxTickLagMs).toBeLessThan(300);
      expect(loopResult.fallbackText).toContain("Plain fallback: 12 washing, 5 ready.");
      expect(loopResult.hasShowAgain).toBe(true);

      // 2B: Shell never sends ready (intercept /app/app-sandbox.html and return an empty non-ready shell)
      let blockShell = true;
      await chrome.cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*app-sandbox.html*" }] });
      const offFetch = chrome.cdp.on("Fetch.requestPaused", (params: { requestId: string }) => {
        if (blockShell) {
          void chrome.cdp.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: "content-type", value: "text/html; charset=utf-8" }],
            body: Buffer.from("<!doctype html><html><body>stuck shell</body></html>").toString("base64"),
          }).catch(() => {});
        } else {
          void chrome.cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
        }
      });

      try {
        await chrome.cdp.send("Page.navigate", { url: `${baseUrl}/app/?popout=section:agents&bare=1#thread=${neverReadyThreadId}` });
        expect(await waitForSelector("[data-ui-part]", 10_000)).toBe(true);
        const neverRes = await chrome.cdp.eval<{ fallbackText: string }>(`(async () => {
          const deadline = Date.now() + 7500;
          while (!document.querySelector("[data-ui-fallback]") && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 100));
          }
          return { fallbackText: document.querySelector("[data-ui-fallback]")?.textContent || "" };
        })()`, 15_000);
        expect(neverRes.fallbackText).toContain("Plain fallback when shell never replies: 8 bags waiting.");
        expect(neverRes.fallbackText).toContain("Show again");

        // Unblock shell and click "Show again" -> iframe mounts again and stays healthy!
        blockShell = false;
        await chrome.cdp.eval(`(() => {
          const btn = [...document.querySelectorAll("[data-ui-fallback] button")].find((b) => b.textContent?.includes("Show again"));
          btn?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 400));
        const hasIframeAfterRetry = await chrome.cdp.eval<boolean>(`Boolean(document.querySelector("[data-ui-part] iframe"))`);
        expect(hasIframeAfterRetry).toBe(true);
      } finally {
        offFetch();
        await chrome.cdp.send("Fetch.disable").catch(() => {});
      }
    }, 30_000);

    test(`[${vp.name} ${vp.width}x${vp.height}] 3. Turn stopped or failed in the middle of a view keeps shown views and marks stopped calls as stopped`, async () => {
      await chrome.cdp.setViewport(vp.width, vp.height, vp.mobile);

      // Stopped turn mid-view
      await chrome.cdp.send("Page.navigate", { url: `${baseUrl}/app/?popout=section:agents&bare=1#thread=${interruptedThreadId}` });
      expect(await waitForSelector("[data-ui-part]", 10_000)).toBe(true);
      const stoppedState = await chrome.cdp.eval<{ text: string; stoppedNote: string }>(`(() => ({
        text: document.querySelector("[data-transcript='chat']")?.textContent || "",
        stoppedNote: document.querySelector("[data-stopped-note]")?.textContent || "",
      }))()`);
      expect(stoppedState.text).toContain("Partial Laundry Chart");
      expect(stoppedState.text).toContain("1 step · stopped");
      expect(stoppedState.text).not.toContain("1 step · working");
      expect(stoppedState.stoppedNote).toContain("Drivers Table");

      // Failed turn after helm_show before saving message
      await chrome.cdp.send("Page.navigate", { url: `${baseUrl}/app/?popout=section:agents&bare=1#thread=${failedThreadId}` });
      expect(await waitForSelector("[data-failed-run]", 10_000)).toBe(true);
      expect(await waitForSelector("[data-ui-part]", 10_000)).toBe(true);
      const failedState = await chrome.cdp.eval<{ hasUi: boolean; text: string }>(`(() => ({
        hasUi: Boolean(document.querySelector("[data-ui-part]")),
        text: document.querySelector("[data-transcript='chat']")?.textContent || "",
      }))()`);
      expect(failedState.hasUi).toBe(true);
      expect(failedState.text).toContain("Kept View Before Failure");
      expect(failedState.text).toContain("Upstream model stream reset");
    }, 25_000);

    test(`[${vp.name} ${vp.width}x${vp.height}] 4. 40 views in one chat: scroll frame times (<50 ms) and memory recovery after leaving chat`, async () => {
      await chrome.cdp.setViewport(vp.width, vp.height, vp.mobile);

      // Start on the empty chat to record clean baseline memory
      await chrome.cdp.send("Page.navigate", { url: `${baseUrl}/app/?popout=section:agents&bare=1#thread=${emptyThreadId}` });
      expect(await waitForSelector("[data-transcript='chat']", 10_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 400));
      const baseline = await chrome.cdp.metrics();

      // Switch inside the SPA to the 40-view chat
      await chrome.cdp.eval(`window.location.hash = ${JSON.stringify(`#thread=${fortyViewsThreadId}`)}`);
      const loadedAll40 = await chrome.cdp.eval<boolean>(`new Promise((res) => {
        const deadline = Date.now() + 10000;
        const tick = () => {
          if (document.querySelectorAll("[data-ui-part]").length >= 40) return res(true);
          if (Date.now() > deadline) return res(false);
          setTimeout(tick, 50);
        };
        tick();
      })`);
      expect(loadedAll40).toBe(true);
      await new Promise((r) => setTimeout(r, 700));
      const during40 = await chrome.cdp.metrics();

      // Scroll from top to bottom and back while measuring every rAF frame duration
      const scrollStats = await chrome.cdp.eval<{
        scrollHeight: number;
        clientHeight: number;
        totalFrames: number;
        maxFrameMs: number;
        p95FrameMs: number;
        framesOver50ms: number;
        mountedIframesPeak: number;
      }>(`(async () => {
        const scroller = document.querySelector("[data-thread-transcript]");
        if (!scroller) throw new Error("Missing transcript scroller");
        scroller.scrollTop = 0;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const deltas = [];
        let mountedIframesPeak = 0;
        const steps = 45;
        let last = performance.now();

        const runStep = (pos) => new Promise((resolve) => {
          requestAnimationFrame((now) => {
            const dt = now - last;
            last = now;
            deltas.push(dt);
            scroller.scrollTop = pos;
            const count = document.querySelectorAll("iframe[data-app-sandbox]").length;
            if (count > mountedIframesPeak) mountedIframesPeak = count;
            resolve();
          });
        });

        for (let i = 1; i <= steps; i++) {
          await runStep(Math.round((maxScroll * i) / steps));
        }
        for (let i = steps - 1; i >= 0; i--) {
          await runStep(Math.round((maxScroll * i) / steps));
        }
        // Drop the first warm-up rAF delta before sorting
        const measured = deltas.slice(1).sort((a, b) => a - b);
        const maxFrameMs = Math.round((measured[measured.length - 1] ?? 0) * 10) / 10;
        const p95FrameMs = Math.round((measured[Math.floor(measured.length * 0.95)] ?? 0) * 10) / 10;
        const framesOver50ms = measured.filter((d) => d > 50).length;
        return {
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          totalFrames: measured.length,
          maxFrameMs,
          p95FrameMs,
          framesOver50ms,
          mountedIframesPeak,
        };
      })()`, 20_000);

      // Verify pausing at the middle of the 40-view chat actually mounts the visible HTML view(s)
      const midMounted = await chrome.cdp.eval<number>(`(async () => {
        const scroller = document.querySelector("[data-thread-transcript]");
        scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) / 2);
        await new Promise((r) => setTimeout(r, 300));
        return document.querySelectorAll("iframe[data-app-sandbox]").length;
      })()`);
      expect(midMounted).toBeGreaterThanOrEqual(1);
      expect(midMounted).toBeLessThanOrEqual(6);

      // Leave the 40-view chat (switch back to the empty chat) and measure memory recovery
      await chrome.cdp.eval(`window.location.hash = ${JSON.stringify(`#thread=${emptyThreadId}`)}`);
      const left40 = await chrome.cdp.eval<boolean>(`new Promise((res) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.querySelectorAll("[data-ui-part]").length === 0) return res(true);
          if (Date.now() > deadline) return res(false);
          setTimeout(tick, 40);
        };
        tick();
      })`);
      expect(left40).toBe(true);
      await new Promise((r) => setTimeout(r, 500));
      const afterLeave = await chrome.cdp.metrics();

      const retainedHeapMB = Math.round((afterLeave.jsHeapMB - baseline.jsHeapMB) * 100) / 100;
      const peakDeltaMB = Math.round((during40.jsHeapMB - baseline.jsHeapMB) * 100) / 100;
      console.log(`[CHROME 40-VIEWS ${vp.name} ${vp.width}x${vp.height}]`, JSON.stringify({
        baseline,
        during40,
        afterLeave,
        peakDeltaMB,
        retainedHeapMB,
        scrollStats,
      }));

      expect(scrollStats.framesOver50ms).toBe(0);
      expect(scrollStats.maxFrameMs).toBeLessThanOrEqual(50);
      expect(afterLeave.frames).toBeLessThanOrEqual(baseline.frames);
      expect(afterLeave.documents).toBeLessThanOrEqual(baseline.documents + 1);
      // Memory comes back after leaving the chat (should drop well below peak and stay near baseline)
      expect(retainedHeapMB).toBeLessThan(8);
    }, 35_000);
  }
});
