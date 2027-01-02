import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  newStudioId,
  type AppDoc,
  type AppId,
  type AppsActionResult,
  type AppsPageResult,
  type ComponentId,
  type HubAppId,
  type PageId,
  type QueryId,
  type RpcResponse,
} from "@helm/protocol";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function rpc(daemon: HelmDaemon, method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> {
  return await handleRpc(daemon, { id: "req_1", method, params }, { signal: new AbortController().signal });
}

async function hubJson(baseUrl: string, method: string, path: string, key: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, json, text };
}

async function startRealHub(dataDir?: string, port = 0) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "helm-ans-hub-"));
  const ownDir = !dataDir;
  const hub: HubServer = createHubServer({ dataDir: dir, log: () => {} });
  const srv = hub.listen(port, "127.0.0.1");
  const actualPort = srv.port;
  const url = `http://127.0.0.1:${actualPort}`;
  if (ownDir) {
    cleanups.push(async () => {
      await hub.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    });
  }
  return { hub, dir, port: actualPort, url };
}

async function createHubUser(hubUrl: string, adminKey: string, email: string, name: string, role: "person" | "editor" | "admin") {
  const res = await hubJson(hubUrl, "POST", "/api/admin/users", adminKey, { email, name, role });
  expect(res.status).toBe(201);
  const inviteUrl = String(res.json.invite.url);
  const token = inviteUrl.split("#")[1]!;
  const accepted = await hubJson(hubUrl, "POST", "/api/invites/accept", "", { token, deviceName: `${name}'s Laptop` });
  expect(accepted.status).toBe(201);
  return {
    userId: String(res.json.user.id),
    email,
    name,
    role,
    apiKey: String(accepted.json.apiKey.key),
  };
}

function makeSimpleApp(name: string, bodyText: string, id?: AppId): AppDoc {
  const appId = id ?? newStudioId("app");
  const pageId = "pg_home01" as PageId;
  const cmpId = "cmp_head1" as ComponentId;
  return canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name,
    description: "App",
    revision: 0,
    homePageId: pageId,
    pages: { [pageId]: { name: "Home", components: [cmpId] } },
    queries: {} as Record<QueryId, never>,
    components: { [cmpId]: { type: "widget", kind: "markdown", label: name, text: bodyText } },
  });
}

describe("Unwritable cache/journal, future cache timestamps, Hub outage copy, and non-blocking update words", () => {
  test("unwritable cache is only a slower app; unwritable write journal refuses the write cleanly with no leftover .tmp files or unhandled rejections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-disk-test-"));
    const daemon = new HelmDaemon({
      config: {
        port: 0,
        podName: "disk-full",
        dataDir: dir,
        dbPath: join(dir, "helm.sqlite"),
        enablePlaywright: false,
        syncIntervalMs: 600_000,
      },
      coreOptions: { clock: () => new Date("2026-11-01T10:00:00.000Z") },
    });
    await daemon.start();

    let writeToolCalls = 0;
    const mcpSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json()) as { id?: unknown; method?: string; params?: { name?: string } };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "ok", version: "1" } } });
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "orders_list", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } },
                { name: "order_save", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
              ],
            },
          });
        }
        if (body.params?.name === "order_save") {
          writeToolCalls++;
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ items: [{ id: "1", customer: "Maya" }] }) }] } });
      },
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    cleanups.push(async () => {
      process.off("unhandledRejection", onUnhandled);
      await daemon.stop().catch(() => {});
      mcpSrv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    });

    daemon.mcpClients.register({ id: "laundry", name: "Laundry", transport: "http", url: `http://127.0.0.1:${mcpSrv.port}/mcp`, enabled: true });
    daemon.core.setupItems.upsert({ kind: "connection", itemId: "laundry", base: { id: "laundry", name: "Laundry", url: `http://127.0.0.1:${mcpSrv.port}/mcp` }, release: 1, state: "on" });

    const pageId = "pg_df0001" as PageId;
    const queryId = "qry_df0001" as QueryId;
    const doc = canonicalAppDoc({
      schemaVersion: APP_SCHEMA_VERSION,
      id: newStudioId("app"),
      name: "Disk Full App",
      revision: 0,
      homePageId: pageId,
      connections: { laundry: { name: "Laundry", why: "Orders" } },
      pages: { [pageId]: { name: "Orders", components: ["cmp_tbl01" as ComponentId] } },
      queries: { [queryId]: { pageId, kind: "tool", connection: "laundry", tool: "orders_list", args: {}, resultPath: "items" } },
      components: {
        ["cmp_tbl01" as ComponentId]: {
          type: "table",
          title: "Orders",
          query: queryId,
          emptyText: "None",
          columns: [{ id: "col_c0001", field: "customer", label: "Customer" }],
        },
      },
      actions: {
        ["act_save1" as const]: { label: "Save", connection: "laundry", tool: "order_save", input: { id: { const: "1" } } },
      },
    });
    daemon.core.apps.create({ doc, words: "Created" });

    // A) Unwritable answer cache and schema cache must NEVER break live apps.page
    const answersDir = join(dir, "apps-cache", "answers");
    rmSync(answersDir, { recursive: true, force: true });
    writeFileSync(answersDir, "occupied");
    const schemaPath = join(dir, "apps-cache", "tool-schemas.json");
    rmSync(schemaPath, { recursive: true, force: true });
    mkdirSync(schemaPath, { recursive: true });

    const pageRes = await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true });
    expect(pageRes.ok).toBe(true);
    const pageData = (pageRes as { ok: true; result: AppsPageResult }).result;
    expect(pageData.sources[queryId]?.status).toBe("ok");
    expect(pageData.sources[queryId]?.rows?.length).toBe(1);

    // No leftover .tmp files in apps-cache
    const cacheDir = join(dir, "apps-cache");
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // B) Unwritable action ledger must refuse the write (never send to MCP), show plain disk-full words, leave no .tmp files, and emit no unhandled rejections
    rmSync(answersDir, { recursive: true, force: true });
    mkdirSync(answersDir, { recursive: true, mode: 0o700 });
    rmSync(schemaPath, { recursive: true, force: true });
    const ledgerPath = join(dir, "apps-cache", "action-ledger.json");
    rmSync(ledgerPath, { recursive: true, force: true });
    mkdirSync(ledgerPath, { recursive: true });

    const actRes = await rpc(daemon, "apps.action", {
      appId: doc.id,
      actionKey: "act_save1",
      actionId: "act_save1",
      requestId: "req_diskfull_1",
      confirmed: true,
    });
    await Bun.sleep(20);

    expect(writeToolCalls).toBe(0);
    expect(actRes.ok).toBe(true);
    const actionResult = (actRes as { ok: true; result: AppsActionResult }).result;
    expect(actionResult.ok).toBe(false);
    expect(actionResult.status).toBe("error");
    expect(actionResult.message).toContain("This computer's disk is full");
    expect(actionResult.message).not.toMatch(/EISDIR|EEXIST|ENOSPC|rename/i);
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  test("cached answers whose timestamps lie in the future count as old immediately", async () => {
    let mockNowMs = Date.parse("2026-11-01T15:00:00.000Z");
    const dir = mkdtempSync(join(tmpdir(), "helm-clock-test-"));
    const daemon = new HelmDaemon({
      config: {
        port: 0,
        podName: "clock-jump",
        dataDir: dir,
        dbPath: join(dir, "helm.sqlite"),
        enablePlaywright: false,
        syncIntervalMs: 600_000,
      },
      coreOptions: { clock: () => new Date(mockNowMs) },
    });
    cleanups.push(async () => {
      await daemon.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    });

    const cacheKey = { userId: "u1", appId: "app_1", pageId: "pg_1", queryId: "qry_1", argsHash: "abc" };
    daemon.apps.runtime.answerCache.set(cacheKey, {
      queryId: "qry_1",
      status: "ok",
      rows: [{ id: "1" }],
      fetchedAt: new Date(mockNowMs).toISOString(),
    });

    // Sanity: before clock jump, entry is fresh
    expect(daemon.apps.runtime.answerCache.get(cacheKey)?.stale).toBe(false);

    // Clock jumps backward by 3 hours -> cached fetchedAt lies in the future -> must count as old (stale: true)
    mockNowMs -= 3 * 60 * 60 * 1000;
    const hitImmediate = daemon.apps.runtime.answerCache.get(cacheKey);
    expect(hitImmediate).not.toBeNull();
    expect(hitImmediate?.stale).toBe(true);

    // Still old 10 minutes later
    mockNowMs += 10 * 60 * 1000;
    const hitLater = daemon.apps.runtime.answerCache.get(cacheKey);
    expect(hitLater).not.toBeNull();
    expect(hitLater?.stale).toBe(true);
  });

  test("Hub outage uses plain words without ECONNREFUSED, and slow update narration never delays an update", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "helm-hub-words-"));
    let hubInst = await startRealHub(hubDir, 0);
    const fixedPort = hubInst.port;
    const hubUrl = hubInst.url;
    cleanups.push(async () => {
      await hubInst.hub.close().catch(() => {});
      rmSync(hubDir, { recursive: true, force: true });
    });

    const admin = await createHubUser(hubUrl, hubInst.hub.adminKey, "admin@laundry.test", "Admin", "admin");
    const alice = await createHubUser(hubUrl, hubInst.hub.adminKey, "alice@laundry.test", "Alice", "person");

    const v1Doc = makeSimpleApp("Shift Board", "Check dryers at 8am.");
    const shared = await hubJson(hubUrl, "POST", "/api/apps/share", admin.apiKey, {
      name: "Shift Board",
      about: "Shift checklist",
      icon: "clipboard",
      audience: "everybody",
      words: "First release of Shift Board",
      doc: v1Doc,
    });
    expect(shared.status).toBe(201);
    const hubAppId = shared.json.hubAppId as HubAppId;

    const podDir = mkdtempSync(join(tmpdir(), "helm-pod-words-"));
    const alicePod = new HelmDaemon({
      config: {
        port: 0,
        podName: "alice-words",
        dataDir: podDir,
        dbPath: join(podDir, "helm.sqlite"),
        enablePlaywright: false,
        syncIntervalMs: 600_000,
      },
      env: { PATH: "/usr/bin:/bin" },
      coreOptions: { clock: () => new Date("2026-11-01T10:00:00.000Z") },
    });
    // Inject a deliberately slow LLM narration runner (5 seconds!) to prove writing "what's new" words never delays an update
    let narrationCalls = 0;
    // @ts-expect-error inject slow narration runtime for test
    alicePod.apps.sync.deps.runtime = () => ({
      complete: async () => {
        narrationCalls++;
        await Bun.sleep(5_000);
        return {
          text: "",
          json: { summary: "Evening dryer check added while keeping Alice's Notes.", questions: [] },
        };
      },
    });
    await alicePod.start();
    alicePod.hubClient.bootstrapFromEnv({ HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: alice.apiKey });
    await alicePod.hubClient.configure({ enabled: true, url: hubUrl });
    cleanups.push(async () => {
      await alicePod.stop().catch(() => {});
      rmSync(podDir, { recursive: true, force: true });
    });

    const inst = await rpc(alicePod, "apps.install", { hubAppId });
    expect(inst.ok).toBe(true);
    const localAppId = (inst as { ok: true; result: { summary: { id: AppId } } }).result.summary.id;

    // Hub goes down -> catalogue and setup sync return plain words without ECONNREFUSED
    await hubInst.hub.close();
    const catDown = await rpc(alicePod, "apps.catalogue", {});
    expect(catDown.ok).toBe(false);
    if (!catDown.ok) {
      expect(catDown.error.message).toContain("Your company's server isn't answering. Your own work goes on.");
      expect(catDown.error.message).not.toMatch(/ECONNREFUSED|Unable to connect|fetch/i);
    }

    const setupDown = await rpc(alicePod, "company.setup.sync", {});
    expect(setupDown.ok).toBe(false);
    if (!setupDown.ok) {
      expect(setupDown.error.message).toContain("Your company's server isn't answering. Your own work goes on.");
      expect(setupDown.error.message).not.toMatch(/ECONNREFUSED|Unable to connect|fetch/i);
    }

    // periodicSync while Hub is down triggers recordErrorOnce("apps:catalogue", ...) — errors must NEVER appear in What's new
    await alicePod.apps.sync.periodicSync({ jitter: false });
    const statusDown = await rpc(alicePod, "company.setup.status", {});
    expect(statusDown.ok).toBe(true);
    if (statusDown.ok) {
      const status = statusDown.result as { connected: boolean; reachable?: boolean; news: { words: string }[]; role?: string | null };
      expect(status.connected).toBe(true);
      expect(status.reachable).toBe(false);
      expect(status.news.some((e) => /unreadable apps catalogue|isn't answering|could not/i.test(e.words))).toBe(false);
    }

    // Alice edits locally while Hub is down
    const curDoc = alicePod.core.apps.getDoc(localAppId)!;
    const editedDoc = canonicalAppDoc({
      ...curDoc,
      revision: curDoc.revision + 1,
      components: {
        ...curDoc.components,
        cmp_local1: { type: "widget", kind: "markdown", label: "Alice's Notes", text: "Remember detergent restock." },
      },
      pages: {
        ...curDoc.pages,
        pg_home01: { ...curDoc.pages.pg_home01!, components: [...curDoc.pages.pg_home01!.components, "cmp_local1" as ComponentId] },
      },
    });
    const saveLocal = await rpc(alicePod, "apps.saveDoc", { appId: localAppId, doc: editedDoc, words: "Added my shift notes" });
    expect(saveLocal.ok).toBe(true);

    // Hub comes back with v2
    hubInst = await startRealHub(hubDir, fixedPort);
    const v2Doc = makeSimpleApp("Shift Board", "Check dryers at 8am and 6pm.");
    const sharedV2 = await hubJson(hubUrl, "POST", "/api/apps/share", admin.apiKey, {
      hubAppId,
      name: "Shift Board",
      about: "Shift checklist",
      icon: "clipboard",
      audience: "everybody",
      words: "Added evening dryer check",
      doc: v2Doc,
    });
    expect(sharedV2.status).toBe(201);

    // Sync must finish immediately (< 1.5s) even though narration takes 5s!
    const t0 = Date.now();
    await alicePod.apps.sync.periodicSync({ jitter: false });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1_500);

    const afterSummary = alicePod.core.apps.get(localAppId)!;
    const afterDoc = alicePod.core.apps.getDoc(localAppId)!;
    expect(afterSummary.origin?.release).toBe(2);
    expect(Boolean(afterDoc.components["cmp_local1" as ComponentId])).toBe(true);
    expect(afterSummary.news?.words).toBeTruthy();
    expect(afterSummary.news?.words).toContain("Added evening dryer check");
  }, 15_000);
});
