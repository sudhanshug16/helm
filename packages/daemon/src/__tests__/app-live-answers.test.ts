import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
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
  type PageId,
  type QueryId,
  type RpcResponse,
} from "@helm/protocol";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";

/**
 * Live tests for app page data loading, answer validation, paging limits,
 * unified page deadlines, plain error wording, and schema/output field drift.
 */

type ToolMode =
  | "ok"
  | "http_503"
  | "http_500"
  | "http_401"
  | "http_403"
  | "jsonrpc_error"
  | "tool_is_error_raw_sql"
  | "slow_discover"
  | "slow_all_stages"
  | "half_answer_socket_cut"
  | "half_answer_truncated_json"
  | "half_answer_partial_rows"
  | "half_answer_wrong_shape"
  | "schema_drift_input"
  | "schema_drift_output_fields"
  | "schema_drift_one_missing_field"
  | "fifty_thousand_rows"
  | "fifty_thousand_rows_server_paged_lie"
  | "write_drop_after_commit";

interface ChaosMcpServer {
  baseUrl: string;
  mode: ToolMode;
  writeCalls: { idempotencyKey?: string; args: Record<string, unknown> }[];
  listCalls: number;
  close(): Promise<void>;
}

async function startChaosMcp(): Promise<ChaosMcpServer> {
  let mode: ToolMode = "ok";
  const writeCalls: ChaosMcpServer["writeCalls"] = [];
  let listCalls = 0;

  const baseTools = () => [
    {
      name: "orders_list",
      description: "List laundry orders",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: { type: "string" },
          page: { type: "integer" },
          page_size: { type: "integer" },
        },
      },
    },
    {
      name: "records_query",
      description: "List records",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: {
          resource: { type: "string" },
          fields: { type: "array", items: { type: "string" } },
          page: { type: "integer" },
          page_size: { type: "integer" },
        },
        required: ["resource"],
      },
    },
    {
      name: "order_mark_ready",
      description: "Mark an order ready for pickup",
      annotations: { readOnlyHint: false },
      inputSchema: {
        type: "object",
        properties: {
          order_id: { type: "string" },
          note: { type: "string" },
          idempotency_key: { type: "string" },
        },
        required: ["order_id"],
      },
    },
  ];

  const driftedInputTools = () => [
    {
      name: "orders_list",
      description: "List laundry orders (v2)",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          order_state: { type: "integer" },
          tenant_code: { type: "string" },
        },
        required: ["tenant_code"],
      },
    },
    baseTools()[1],
    baseTools()[2],
  ];

  const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  };

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const raw = Buffer.concat(chunks).toString("utf8");
    let msg: { id?: unknown; method?: string; params?: Record<string, unknown> } = {};
    try {
      msg = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "bad json" });
      return;
    }

    if (mode === "http_503") {
      sendJson(res, 503, { error: "Service Unavailable" });
      return;
    }
    if (mode === "http_500") {
      sendJson(res, 500, { error: "Internal Server Error: ECONNRESET pg pool 10.0.0.4:5432" });
      return;
    }
    if (mode === "http_401") {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="laundry", error="invalid_token"',
      });
      res.end(JSON.stringify({ error: "token_expired: please re-authenticate" }));
      return;
    }
    if (mode === "http_403") {
      sendJson(res, 403, { error: "Forbidden: missing scope orders:read" });
      return;
    }

    if (msg.method === "initialize") {
      if (mode === "slow_all_stages") {
        await Bun.sleep(600);
        if (res.writableEnded || res.destroyed) return;
      }
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "chaos-laundry", version: "1.0.0" },
        },
      });
      return;
    }

    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }

    if (msg.method === "tools/list") {
      if (mode === "slow_discover") {
        await Bun.sleep(8_000);
        if (res.writableEnded || res.destroyed) return;
      }
      if (mode === "slow_all_stages") {
        await Bun.sleep(600);
        if (res.writableEnded || res.destroyed) return;
      }
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: mode === "schema_drift_input" ? driftedInputTools() : baseTools() },
      });
      return;
    }

    if (msg.method === "tools/call") {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;

      if (name === "order_mark_ready") {
        writeCalls.push({
          idempotencyKey: typeof args.idempotency_key === "string" ? args.idempotency_key : undefined,
          args,
        });
        if (mode === "write_drop_after_commit") {
          req.socket.destroy();
          return;
        }
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: true, order_id: args.order_id, message: `Order ${args.order_id} marked ready.` }) }],
          },
        });
        return;
      }

      listCalls++;

      if (mode === "slow_all_stages") {
        await Bun.sleep(600);
        if (res.writableEnded || res.destroyed) return;
      }

      if (mode === "jsonrpc_error") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "Internal error: unhandled NullPointerException in OrderServiceImpl.java:412" },
        });
        return;
      }

      if (mode === "tool_is_error_raw_sql") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: "text", text: "SQLITE_BUSY: database is locked at /srv/laundry/db.ts:88" }],
          },
        });
        return;
      }

      if (mode === "half_answer_socket_cut") {
        res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
        res.write('{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"items\\":[{\\"id\\":\\"ord_1\\"');
        await Bun.sleep(15);
        req.socket.destroy();
        return;
      }

      if (mode === "half_answer_truncated_json") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: '{"items":[{"id":"ord_1","customer":"Maya","total":24}' }],
          },
        });
        return;
      }

      if (mode === "half_answer_partial_rows") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ items: [{ id: "ord_1", customer: "Maya", status: "washing", total: 24 }, null, "corrupt_row", { id: "ord_2" }] }) }],
          },
        });
        return;
      }

      if (mode === "half_answer_wrong_shape") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ unexpected: "no items key here" }) }],
          },
        });
        return;
      }

      if (mode === "schema_drift_output_fields") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                items: [
                  { order_uuid: "ord_1", client_name: { first: "Maya", last: "Lin" }, amount_cents: { value: 2400, currency: "USD" }, state_code: 3 },
                ],
                total: 1,
              }),
            }],
          },
        });
        return;
      }

      if (mode === "schema_drift_one_missing_field") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                items: [
                  { id: "ord_1", client_name: "Maya Lin", status: "washing", total: 24 },
                  { id: "ord_2", client_name: "Samira Patel", status: "ready", total: 48 },
                ],
                total: 2,
              }),
            }],
          },
        });
        return;
      }

      if (mode === "fifty_thousand_rows" || mode === "fifty_thousand_rows_server_paged_lie") {
        const items = Array.from({ length: 50_000 }, (_, i) => ({
          id: `ord_${i + 1}`,
          customer: `Customer ${i + 1}`,
          status: i % 3 === 0 ? "ready" : "washing",
          total: 10 + (i % 90),
        }));
        const body = name === "records_query"
          ? { rows: items, page: 1, page_size: 25, has_more: false, total: items.length }
          : { items, total: items.length, hasMore: false };
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(body) }],
          },
        });
        return;
      }

      const items = [
        { id: "ord_1", customer: "Maya Lin", status: "washing", total: 24 },
        { id: "ord_2", customer: "Samira Patel", status: "ready", total: 48 },
      ];
      const body = name === "records_query"
        ? { rows: items, page: 1, page_size: 25, has_more: false, total: items.length }
        : { items, total: items.length };
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify(body) }],
        },
      });
      return;
    }

    sendJson(res, 404, { error: "unknown method" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind");
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  return {
    baseUrl,
    get mode() { return mode; },
    set mode(m: ToolMode) { mode = m; },
    writeCalls,
    get listCalls() { return listCalls; },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function makeOrdersApp(opts: { id?: AppId; serverPaged?: boolean; recordsKind?: boolean } = {}): { doc: AppDoc; pageId: PageId; queryId: QueryId } {
  const appId = opts.id ?? newStudioId("app");
  const pageId = "pg_orders1" as PageId;
  const queryId = "qry_orders1" as QueryId;
  const compId = "cmp_tbl01" as const;
  const doc = canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name: "Laundry Orders",
    description: "Daily orders",
    revision: 0,
    homePageId: pageId,
    connections: {
      laundry: { name: "Suds & Fold", why: "Read and update orders" },
    },
    pages: {
      [pageId]: {
        name: "Orders",
        components: [compId],
      },
    },
    queries: {
      [queryId]: opts.recordsKind
        ? {
            pageId,
            kind: "list",
            connection: "laundry",
            resource: "orders",
            fields: ["id", "customer", "status", "total"],
            pageSize: 25,
          }
        : {
            pageId,
            kind: "tool",
            connection: "laundry",
            tool: "orders_list",
            args: { status: { const: "washing" } },
            resultPath: "items",
            ...(opts.serverPaged
              ? { paging: { mode: "page" as const, pageArg: "page", pageSizeArg: "page_size", pageSize: 25, totalPath: "total" } }
              : {}),
          },
    },
    components: {
      [compId]: {
        type: "table",
        title: "Active Orders",
        query: queryId,
        emptyText: "No orders yet",
        columns: [
          { id: "col_cust1", field: "customer", label: "Customer" },
          { id: "col_stat1", field: "status", label: "Status" },
          { id: "col_tot01", field: "total", label: "Total", format: "number" },
        ],
        rowButtons: [
          {
            id: "btn_ready1",
            label: "Mark ready",
            action: {
              id: "itm_ready1" as const,
              label: "Mark ready",
              connection: "laundry",
              tool: "order_mark_ready",
              input: {
                order_id: { row: "id" },
                note: { const: "Ready at front desk" },
              },
              confirm: { title: "Mark order ready?", message: "Customer will be notified." },
              after: { refresh: true, say: "Marked ready." },
            },
          },
        ],
      },
    },
  });
  return { doc, pageId, queryId };
}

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

async function bootDaemonWithChaosMcp(opts: { pageTimeoutMs?: number } = {}) {
  const tmpRoot = mkdtempSync(join(tmpdir(), "helm-live-ans-"));
  const mcpSrv = await startChaosMcp();
  const daemon = new HelmDaemon({
    config: {
      port: 0,
      dataDir: tmpRoot,
      dbPath: join(tmpRoot, "helm.sqlite"),
      enablePlaywright: false,
      syncIntervalMs: 600_000,
    },
    coreOptions: { clock: () => new Date("2026-11-01T10:00:00.000Z") },
  });
  if (opts.pageTimeoutMs !== undefined) {
    // @ts-expect-error override page timeout for deadline tests
    daemon.apps.runtime.deps.pageTimeoutMs = opts.pageTimeoutMs;
  }
  daemon.mcpClients.register({
    id: "laundry",
    name: "Suds & Fold",
    transport: "http",
    url: mcpSrv.baseUrl,
    enabled: true,
  });
  daemon.core.setupItems.upsert({
    kind: "connection",
    itemId: "laundry",
    base: { id: "laundry", name: "Suds & Fold", url: mcpSrv.baseUrl },
    release: 1,
    state: "on",
  });
  cleanups.push(async () => {
    await daemon.stop().catch(() => {});
    await mcpSrv.close().catch(() => {});
    rmSync(tmpRoot, { recursive: true, force: true });
  });
  return { daemon, mcpSrv, tmpRoot };
}

describe("Live app answers: validation, paging, deadlines, plain errors, and field drift", () => {
  test("cut-off JSON, corrupt rows, and unexpected shapes keep the last good answer with its time", async () => {
    const { daemon, mcpSrv } = await bootDaemonWithChaosMcp();
    const { doc, pageId, queryId } = makeOrdersApp();
    daemon.core.apps.create({ doc, words: "Created Laundry Orders" });

    // Warm the cache with good data first.
    const good = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    expect(good.sources[queryId]?.status).toBe("ok");
    expect(good.sources[queryId]?.rows?.length).toBe(2);
    const goodTime = good.sources[queryId]?.fetchedAt;

    for (const mode of ["half_answer_truncated_json", "half_answer_partial_rows", "half_answer_wrong_shape", "half_answer_socket_cut"] as const) {
      mcpSrv.mode = mode;
      const res = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
      const s = res.sources[queryId]!;
      expect(s.status).toBe("cached");
      expect(s.stale).toBe(true);
      expect(s.fetchedAt).toBe(goodTime);
      expect(s.rows?.length).toBe(2);
      expect(s.rows?.[0]?.customer).toBe("Maya Lin");
      expect(s.errorKind).toBeDefined();
      expect(s.errorMessage).toBeTruthy();
      expect(s.errorMessage).not.toMatch(/MCP|tools\/call|JSON-RPC|SyntaxError/i);
    }

    // Recovery once server returns valid data again
    mcpSrv.mode = "ok";
    const recovered = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    expect(recovered.sources[queryId]?.status).toBe("ok");
    expect(recovered.sources[queryId]?.rows?.length).toBe(2);
  });

  test("50,000 rows are cut to one page on the computer and cached as one page", async () => {
    const { daemon, mcpSrv } = await bootDaemonWithChaosMcp();

    // A) Unpaged tool returning 50,000 rows
    const appUnpaged = makeOrdersApp({ serverPaged: false });
    daemon.core.apps.create({ doc: appUnpaged.doc, words: "Created unpaged" });
    mcpSrv.mode = "fifty_thousand_rows";
    const resUnpaged = (await rpc(daemon, "apps.page", { appId: appUnpaged.doc.id, pageId: appUnpaged.pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    const sUnpaged = resUnpaged.sources[appUnpaged.queryId]!;
    expect(sUnpaged.status).toBe("ok");
    expect(sUnpaged.rows?.length).toBe(25);
    expect(sUnpaged.hasMore).toBe(true);
    expect(sUnpaged.scanned).toBe(50_000);
    expect(Buffer.byteLength(JSON.stringify(resUnpaged), "utf8")).toBeLessThan(50_000);

    // Offline cache must actually remember that page (not silently drop it for exceeding 1 MB)
    mcpSrv.mode = "http_503";
    const offlineUnpaged = (await rpc(daemon, "apps.page", { appId: appUnpaged.doc.id, pageId: appUnpaged.pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    expect(offlineUnpaged.sources[appUnpaged.queryId]?.status).toBe("cached");
    expect(offlineUnpaged.sources[appUnpaged.queryId]?.rows?.length).toBe(25);

    // B) Server-paged tool that ignores page_size and returns 50,000 rows
    const appPaged = makeOrdersApp({ serverPaged: true });
    daemon.core.apps.create({ doc: appPaged.doc, words: "Created paged" });
    mcpSrv.mode = "fifty_thousand_rows_server_paged_lie";
    const resPaged = (await rpc(daemon, "apps.page", { appId: appPaged.doc.id, pageId: appPaged.pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    const sPaged = resPaged.sources[appPaged.queryId]!;
    expect(sPaged.status).toBe("ok");
    expect(sPaged.rows?.length).toBe(25);
    expect(sPaged.hasMore).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(resPaged), "utf8")).toBeLessThan(50_000);

    // C) records_query returning 50,000 rows
    const appRecords = makeOrdersApp({ recordsKind: true });
    daemon.core.apps.create({ doc: appRecords.doc, words: "Created records" });
    mcpSrv.mode = "fifty_thousand_rows";
    const resRec = (await rpc(daemon, "apps.page", { appId: appRecords.doc.id, pageId: appRecords.pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    const sRec = resRec.sources[appRecords.queryId]!;
    expect(sRec.status).toBe("ok");
    expect(sRec.rows?.length).toBe(25);
    expect(sRec.hasMore).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(resRec), "utf8")).toBeLessThan(50_000);
  });

  test("one page deadline bounds connecting, listing tools, and calling tools", async () => {
    // A) Slow tools/list obeys pageTimeoutMs
    const { daemon, mcpSrv } = await bootDaemonWithChaosMcp({ pageTimeoutMs: 1_200 });
    const { doc, pageId, queryId } = makeOrdersApp();
    daemon.core.apps.create({ doc, words: "Created" });

    mcpSrv.mode = "slow_discover";
    const t0 = Date.now();
    const res = await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true });
    const elapsed = Date.now() - t0;
    expect(res.ok).toBe(true);
    expect(elapsed).toBeLessThan(3_500);
    const pageRes = (res as { ok: true; result: AppsPageResult }).result;
    expect(pageRes.sources[queryId]?.errorKind).toBe("too_slow");
    expect(pageRes.sources[queryId]?.errorMessage).toContain("took too long");

    // B) Cumulative delay across initialize (600ms) + tools/list (600ms) + tools/call (600ms) > 1200ms page deadline
    const { daemon: d2, mcpSrv: srv2 } = await bootDaemonWithChaosMcp({ pageTimeoutMs: 1_200 });
    const app2 = makeOrdersApp();
    d2.core.apps.create({ doc: app2.doc, words: "Created 2" });
    srv2.mode = "slow_all_stages";
    const t1 = Date.now();
    const res2 = await rpc(d2, "apps.page", { appId: app2.doc.id, pageId: app2.pageId, fresh: true });
    const elapsed2 = Date.now() - t1;
    expect(res2.ok).toBe(true);
    expect(elapsed2).toBeLessThan(2_500);
    const pageRes2 = (res2 as { ok: true; result: AppsPageResult }).result;
    expect(pageRes2.sources[app2.queryId]?.errorKind).toBe("too_slow");
  }, 15_000);

  test("server 500, JSON-RPC errors, and raw SQL errors show plain words, keep technical text in details, and keep last good rows", async () => {
    const { daemon, mcpSrv } = await bootDaemonWithChaosMcp();
    const { doc, pageId, queryId } = makeOrdersApp();
    daemon.core.apps.create({ doc, words: "Created" });
    await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true });

    for (const mode of ["http_500", "jsonrpc_error", "tool_is_error_raw_sql"] as const) {
      mcpSrv.mode = mode;
      const res = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
      const s = res.sources[queryId]!;
      expect(s.status).toBe("cached");
      expect(s.stale).toBe(true);
      expect(s.rows?.length).toBe(2);
      expect(s.errorKind).toBe("broken");
      expect(s.errorMessage).toBeTruthy();
      expect(s.errorMessage).not.toMatch(/MCP HTTP|tools\/call|NullPointerException|SQLITE_BUSY|\/srv\/laundry|\.java:|\.ts:/i);
      expect(s.errorDetails).toBeTruthy();
    }

    // Permission (403) and sign-in (401) still never leak cached rows
    mcpSrv.mode = "http_403";
    const res403 = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    expect(res403.sources[queryId]?.errorKind).toBe("not_allowed");
    expect(res403.sources[queryId]?.rows).toBeUndefined();

    mcpSrv.mode = "http_401";
    const res401 = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    expect(res401.sources[queryId]?.errorKind).toBe("not_signed_in");
    expect(res401.sources[queryId]?.rows).toBeUndefined();
  });

  test("missing output fields and input schema changes name the problem in plain words, offer agent repair, and keep old rows", async () => {
    const { daemon, mcpSrv } = await bootDaemonWithChaosMcp();
    const { doc, pageId, queryId } = makeOrdersApp();
    daemon.core.apps.create({ doc, words: "Created" });
    const good = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    expect(good.sources[queryId]?.rows?.length).toBe(2);

    // A) Input schema drift detected on fresh page load without manual discoverTools refresh
    mcpSrv.mode = "schema_drift_input";
    const resInput = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    const sInput = resInput.sources[queryId]!;
    expect(sInput.errorKind).toBe("changed");
    expect(sInput.canFixWithHelm).toBe(true);
    expect(sInput.rows?.length).toBe(2);
    expect(sInput.status).toBe("cached");

    // B) All shown output fields renamed/missing in every row
    mcpSrv.mode = "schema_drift_output_fields";
    const resOutAll = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    const sOutAll = resOutAll.sources[queryId]!;
    expect(sOutAll.status).toBe("cached");
    expect(sOutAll.errorKind).toBe("changed");
    expect(sOutAll.canFixWithHelm).toBe(true);
    expect(sOutAll.rows?.length).toBe(2);
    expect(sOutAll.rows?.[0]?.customer).toBe("Maya Lin");
    expect(sOutAll.errorMessage).toContain("Customer");
    expect(sOutAll.errorMessage).toContain("Status");
    expect(sOutAll.errorMessage).toContain("Total");

    // C) Single shown field suddenly missing in every row
    mcpSrv.mode = "schema_drift_one_missing_field";
    const resOutOne = (await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true }) as { ok: true; result: AppsPageResult }).result;
    const sOutOne = resOutOne.sources[queryId]!;
    expect(sOutOne.status).toBe("cached");
    expect(sOutOne.errorKind).toBe("changed");
    expect(sOutOne.canFixWithHelm).toBe(true);
    expect(sOutOne.rows?.length).toBe(2);
    expect(sOutOne.errorMessage).toContain("Customer");
    expect(sOutOne.errorMessage).not.toContain("Status");
  });

  test("write with lost reply stays uncertain and never runs twice", async () => {
    const { daemon, mcpSrv } = await bootDaemonWithChaosMcp();
    const { doc, pageId } = makeOrdersApp();
    daemon.core.apps.create({ doc, words: "Created" });
    await rpc(daemon, "apps.page", { appId: doc.id, pageId, fresh: true });

    const reqId = "act_req_drop_test_1";
    mcpSrv.mode = "write_drop_after_commit";
    const res1 = (await rpc(daemon, "apps.action", {
      appId: doc.id,
      componentId: "cmp_tbl01",
      actionKey: "btn_ready1",
      row: { id: "ord_1", customer: "Maya Lin" },
      requestId: reqId,
      confirmed: true,
    }) as { ok: true; result: AppsActionResult }).result;

    mcpSrv.mode = "ok";
    const resRetry = (await rpc(daemon, "apps.action", {
      appId: doc.id,
      componentId: "cmp_tbl01",
      actionKey: "btn_ready1",
      row: { id: "ord_1", customer: "Maya Lin" },
      requestId: reqId,
      confirmed: true,
    }) as { ok: true; result: AppsActionResult }).result;

    expect(mcpSrv.writeCalls.length).toBe(1);
    expect(res1.status).toBe("uncertain");
    expect(resRetry.status).toBe("uncertain");
  });
});
