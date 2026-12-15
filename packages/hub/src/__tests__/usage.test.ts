import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubUsageAnalyticsSchema, HubUsageLogsSchema, HubUsageSummaryRowSchema } from "@helm/protocol";
import { HUB_MIGRATIONS, HubStore } from "../db";
import { estimateCacheSavingsUsd, estimateCostUsd } from "../pricing";
import { accumulateUsage, newUsageAccumulator } from "../routes/proxy";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { loadUsageDashboard } from "../usage-dashboard";
import { autoBucket, bucketStart } from "../usage-analytics";

type Json = Record<string, any>;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-usage-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHub(opts: Partial<HubServerOptions> = {}): HubServer {
  const dataDir = tempDir();
  const hub = createHubServer({ dataDir, publicUrl: "https://hub.test", env: {}, log: () => {}, ...opts });
  cleanups.push(() => hub.close());
  return hub;
}

async function call(hub: HubServer, method: string, path: string, init: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  let body: string | undefined;
  if (init.body !== undefined) {
    body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    headers["content-type"] ??= "application/json";
  }
  const res = await hub.fetch(new Request(`http://hub.local${path}`, { method, headers, body }));
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text) as Json;
  } catch {
    // not JSON
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function createUser(hub: HubServer, email: string, extra: Json = {}) {
  const res = await call(hub, "POST", "/api/admin/users", { key: hub.adminKey, body: { email, ...extra } });
  expect(res.status).toBe(201);
  return { userId: res.json.user.id as string, key: res.json.apiKey.key as string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sse = (events: string[], gapMs = 0) => {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const e of events) {
          const mid = Math.floor(e.length / 2);
          controller.enqueue(enc.encode(e.slice(0, mid)));
          controller.enqueue(enc.encode(e.slice(mid)));
          if (gapMs) await sleep(gapMs);
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

// ---------------------------------------------------------------------------

describe("migration 5: rich usage telemetry", () => {
  test("upgrading a v3 database adds every new hub_usage_logs column and keeps existing rows", () => {
    const path = join(tempDir(), "hub.db");
    const old = new Database(path, { create: true });
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 3)) old.exec(m.sql);
    old.exec("PRAGMA user_version = 3");
    old.exec(`INSERT INTO hub_usage_logs (id, user_id, kind, provider, model, requests, input_tokens, output_tokens, audio_seconds, estimated_cost_usd, created_at)
      VALUES ('use_legacy', 'usr_old', 'llm', 'anthropic', 'claude-sonnet-4-5', 1, 1200, 300, 0, 0.0081, '2026-11-02T10:00:00.000Z')`);
    old.close();

    const store = new HubStore(path);
    cleanups.push(() => store.close());
    expect((store.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(HUB_MIGRATIONS.at(-1)?.version ?? 0);
    const columns = Object.fromEntries(
      (store.raw.query("PRAGMA table_info(hub_usage_logs)").all() as { name: string; notnull: number; dflt_value: string | null }[]).map((c) => [c.name, c]),
    );
    for (const name of ["cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "service_tier", "upstream", "status_code", "latency_ms", "cache_savings_usd"]) {
      expect(columns[name]?.notnull).toBe(1);
    }
    expect(columns.ttft_ms?.notnull).toBe(0);
    expect(columns.status_code?.dflt_value).toBe("200");
    const legacy = store.raw.query("SELECT * FROM hub_usage_logs WHERE id = 'use_legacy'").get() as Json;
    expect(legacy).toMatchObject({
      input_tokens: 1200,
      output_tokens: 300,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      service_tier: "",
      upstream: "",
      status_code: 200,
      latency_ms: 0,
      ttft_ms: null,
    });
    const idx = store.raw.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'hub_usage_logs'").all() as { name: string }[];
    expect(idx.map((i) => i.name)).toContain("hub_usage_provider_model_time");
    // Existing aggregate readers still work over legacy rows (and report them as unknown).
    expect(store.usageTotals("2026-01-01T00:00:00.000Z")).toMatchObject({
      requests: 1,
      inputTokens: 1200,
      cacheReadTokens: 0,
      cacheHitRate: 0,
      avgLatencyMs: null,
      errorCount: 0,
    });
  });
});

describe("pricing with prompt cache", () => {
  test("no cache tokens → identical to the plain estimate", () => {
    const base = { provider: "anthropic" as const, model: "claude-sonnet-4-5", inputTokens: 1120, outputTokens: 542, audioSeconds: 0 };
    expect(estimateCostUsd(base)).toBeCloseTo((1120 * 3 + 542 * 15) / 1e6, 10);
    expect(estimateCostUsd({ ...base, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(estimateCostUsd(base));
    expect(estimateCacheSavingsUsd(base)).toBe(0);
  });

  test("cache reads bill at 0.1x input, Anthropic cache writes at 1.25x, savings = uncached - actual", () => {
    const a = {
      provider: "anthropic" as const,
      model: "claude-sonnet-4-5",
      inputTokens: 10_000,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 1_000,
      outputTokens: 500,
      audioSeconds: 0,
    };
    const expected = (1_000 * 3 + 8_000 * 3 * 0.1 + 1_000 * 3 * 1.25 + 500 * 15) / 1e6;
    expect(estimateCostUsd(a)).toBeCloseTo(expected, 10);
    expect(estimateCacheSavingsUsd(a)).toBeCloseTo((10_000 * 3 + 500 * 15) / 1e6 - expected, 10);

    const o = { provider: "openai" as const, model: "gpt-5", inputTokens: 4_000, cacheReadTokens: 3_000, cacheWriteTokens: 0, outputTokens: 100, audioSeconds: 0 };
    expect(estimateCostUsd(o)).toBeCloseTo((1_000 * 1.25 + 3_000 * 0.125 + 100 * 10) / 1e6, 10);
    // OpenRouter-reported cost still wins.
    expect(estimateCostUsd({ ...o, provider: "openrouter", reportedCostUsd: 0.42 })).toBe(0.42);
  });
});

describe("accumulateUsage: provider token semantics", () => {
  test("Anthropic stream: message_start cache fields + cumulative message_delta never double count", () => {
    const acc = newUsageAccumulator("", "auto");
    accumulateUsage(acc, {
      type: "message_start",
      message: {
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 120, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 1, service_tier: "priority" },
      },
    });
    accumulateUsage(acc, { type: "message_delta", usage: { output_tokens: 42 } });
    // Newer API: message_delta repeats the cumulative input + cache counters.
    accumulateUsage(acc, { type: "message_delta", usage: { input_tokens: 120, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 60 } });
    accumulateUsage(acc, { type: "message_delta", usage: { input_tokens: 120, output_tokens: 60 } });
    expect(acc).toMatchObject({ model: "claude-sonnet-4-5", inputTokens: 1020, cacheReadTokens: 800, cacheWriteTokens: 100, outputTokens: 60, serviceTier: "priority" });
  });

  test("Anthropic cache_creation TTL breakdown is used when cache_creation_input_tokens is absent", () => {
    const acc = newUsageAccumulator();
    accumulateUsage(acc, {
      usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 }, output_tokens: 5 },
    });
    expect(acc).toMatchObject({ inputTokens: 510, cacheWriteTokens: 500, cacheReadTokens: 0 });
  });

  test("OpenAI Chat Completions + Responses: prompt tokens already include cached tokens", () => {
    const chat = newUsageAccumulator();
    accumulateUsage(chat, {
      model: "gpt-5",
      service_tier: "Flex",
      usage: { prompt_tokens: 4000, completion_tokens: 900, prompt_tokens_details: { cached_tokens: 3072 }, completion_tokens_details: { reasoning_tokens: 512 } },
    });
    expect(chat).toMatchObject({ inputTokens: 4000, cacheReadTokens: 3072, reasoningTokens: 512, outputTokens: 900, serviceTier: "flex" });

    const responses = newUsageAccumulator();
    accumulateUsage(responses, { type: "response.created", response: { model: "o3", service_tier: "auto" } });
    accumulateUsage(responses, {
      type: "response.completed",
      response: {
        model: "o3",
        service_tier: "default",
        usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 700, output_tokens_details: { reasoning_tokens: 400 } },
      },
    });
    expect(responses).toMatchObject({ model: "o3", inputTokens: 2000, cacheReadTokens: 1024, reasoningTokens: 400, outputTokens: 700, serviceTier: "default" });
  });

  test("Gemini: promptTokenCount includes cachedContentTokenCount; thoughts count as reasoning + output", () => {
    const acc = newUsageAccumulator();
    for (const candidates of [2, 12]) {
      accumulateUsage(acc, {
        usageMetadata: { promptTokenCount: 2500, cachedContentTokenCount: 1800, candidatesTokenCount: candidates, thoughtsTokenCount: 8 },
        modelVersion: "gemini-2.5-pro",
      });
    }
    expect(acc).toMatchObject({ model: "gemini-2.5-pro", inputTokens: 2500, cacheReadTokens: 1800, reasoningTokens: 8, outputTokens: 20 });
  });
});

describe("proxy telemetry: cache, tier, status, latency, upstream", () => {
  const CP_URL = "http://cliproxy.fake:8317";

  function network() {
    return async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      const body = req.method === "GET" ? "" : await req.text();
      await sleep(15);
      if (url.pathname === "/v1/messages") {
        if (body.includes('"stream":true')) {
          return sse([
            'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":120,"cache_read_input_tokens":800,"cache_creation_input_tokens":100,"output_tokens":1}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42,"service_tier":"priority"}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        }
        if (body.includes("overloaded")) return Response.json({ type: "error", error: { type: "overloaded_error" } }, { status: 500 });
        return Response.json({ model: "claude-sonnet-4-5", usage: { input_tokens: 50, output_tokens: 5 } });
      }
      if (url.pathname === "/v1/chat/completions") {
        if (body.includes("rate-me")) return Response.json({ error: { message: "rate limited" } }, { status: 429 });
        if (body.includes('"stream":true')) {
          return sse([
            'data: {"model":"gpt-5","service_tier":"flex","choices":[{"delta":{"content":"x"}}]}\n\n',
            'data: {"model":"gpt-5","service_tier":"flex","choices":[],"usage":{"prompt_tokens":300,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":256},"completion_tokens_details":{"reasoning_tokens":16}}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (body.includes("no-tier")) return Response.json({ model: "gpt-5", usage: { prompt_tokens: 10, completion_tokens: 2 } });
        return Response.json({
          model: "gpt-5",
          service_tier: "flex",
          usage: { prompt_tokens: 4000, completion_tokens: 900, prompt_tokens_details: { cached_tokens: 3072 }, completion_tokens_details: { reasoning_tokens: 512 } },
        });
      }
      if (url.pathname.endsWith(":streamGenerateContent")) {
        return sse([
          'data: {"usageMetadata":{"promptTokenCount":2500,"cachedContentTokenCount":1800,"candidatesTokenCount":3},"modelVersion":"gemini-2.5-pro"}\r\n\r\n',
          'data: {"usageMetadata":{"promptTokenCount":2500,"cachedContentTokenCount":1800,"candidatesTokenCount":30,"thoughtsTokenCount":12},"modelVersion":"gemini-2.5-pro"}\r\n\r\n',
        ]);
      }
      if (url.pathname.endsWith(":generateContent")) {
        return Response.json({
          usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 600, candidatesTokenCount: 50, thoughtsTokenCount: 25 },
          modelVersion: "gemini-2.5-flash",
        });
      }
      return new Response("not found", { status: 404 });
    };
  }

  const logsFor = async (hub: HubServer, key: string) => {
    const res = await call(hub, "GET", "/api/usage/logs?limit=200", { key });
    expect(res.status).toBe(200);
    return HubUsageLogsSchema.parse(res.json).rows;
  };

  test("records cache / reasoning / tier / status / latency / TTFT / upstream per request", async () => {
    const hub = makeHub({
      fetch: network(),
      upstreamBases: { openai: "http://openai.fake", gemini: "http://gemini.fake" },
      upstreamKeys: { openai: "sk-o", gemini: "gm" },
      cliProxy: { url: CP_URL, apiKey: "cpk", providers: ["anthropic"] },
    });
    const alice = await createUser(hub, "alice@example.com");
    const post = (path: string, body: unknown) => call(hub, "POST", path, { key: alice.key, body });

    // Anthropic SSE via CLIProxyAPI: tier arrives on message_delta; the request asked for "auto".
    expect((await post("/proxy/llm/anthropic/v1/messages", { model: "claude-sonnet-4-5", stream: true, service_tier: "auto", messages: [] })).status).toBe(200);
    // OpenAI JSON + SSE (direct).
    await post("/proxy/llm/openai/v1/chat/completions", { model: "gpt-5", messages: [] });
    await post("/proxy/llm/openai/v1/chat/completions", { model: "gpt-5", stream: true, messages: [] });
    // The request-side tier is kept when the upstream omits it.
    await post("/proxy/llm/openai/v1/chat/completions", { model: "gpt-5", service_tier: " Priority ", messages: [], user: "no-tier" });
    // Gemini JSON + SSE.
    await post("/proxy/llm/gemini/v1beta/models/gemini-2.5-flash:generateContent", { contents: [] });
    await post("/proxy/llm/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse", { contents: [] });
    // Errors: 429 (direct), 500 (CLIProxyAPI).
    expect((await post("/proxy/llm/openai/v1/chat/completions", { model: "gpt-5", user: "rate-me" })).status).toBe(429);
    expect((await post("/proxy/llm/anthropic/v1/messages", { model: "claude-sonnet-4-5", metadata: "overloaded" })).status).toBe(500);

    const rows = (await logsFor(hub, alice.key)).reverse();
    expect(rows).toHaveLength(8);
    const [anthSse, oaiJson, oaiSse, oaiNoTier, gemJson, gemSse, rate, overloaded] = rows;

    expect(anthSse).toMatchObject({
      provider: "anthropic",
      upstream: "cliproxyapi",
      statusCode: 200,
      serviceTier: "priority",
      inputTokens: 1020,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      outputTokens: 42,
    });
    expect(anthSse?.cacheHitRate).toBeCloseTo(800 / 1020, 10);
    expect(anthSse?.estimatedCostUsd).toBeCloseTo((120 * 3 + 800 * 0.3 + 100 * 3.75 + 42 * 15) / 1e6, 8);
    expect(oaiJson).toMatchObject({ upstream: "direct", serviceTier: "flex", inputTokens: 4000, cacheReadTokens: 3072, reasoningTokens: 512, outputTokens: 900, cacheHitRate: 0.768 });
    expect(oaiSse).toMatchObject({ serviceTier: "flex", inputTokens: 300, cacheReadTokens: 256, reasoningTokens: 16, outputTokens: 40 });
    expect(oaiNoTier).toMatchObject({ serviceTier: "priority", inputTokens: 10 });
    expect(gemJson).toMatchObject({ model: "gemini-2.5-flash", inputTokens: 1000, cacheReadTokens: 600, reasoningTokens: 25, outputTokens: 75, cacheHitRate: 0.6, serviceTier: "" });
    expect(gemSse).toMatchObject({ model: "gemini-2.5-pro", inputTokens: 2500, cacheReadTokens: 1800, reasoningTokens: 12, outputTokens: 42 });
    expect(rate).toMatchObject({ statusCode: 429, upstream: "direct", inputTokens: 0 });
    expect(overloaded).toMatchObject({ statusCode: 500, upstream: "cliproxyapi" });
    for (const r of rows) {
      expect(r.latencyMs).toBeGreaterThanOrEqual(10);
      expect(r.ttftMs).not.toBeNull();
      expect(r.ttftMs as number).toBeLessThanOrEqual(r.latencyMs);
    }

    // Backward-compatible /api/usage now also carries cache + error + latency aggregates.
    const usage = await call(hub, "GET", "/api/usage", { key: alice.key });
    expect(Object.keys(usage.json).sort()).toEqual(["quota", "rows", "since", "totals"]);
    for (const r of usage.json.rows) HubUsageSummaryRowSchema.parse(r);
    expect(usage.json.totals).toMatchObject({ requests: 8, errorCount: 2, cacheReadTokens: 800 + 3072 + 256 + 600 + 1800, cacheWriteTokens: 100 });
    expect(usage.json.totals.avgLatencyMs).toBeGreaterThan(0);
  });

  test("unreachable upstream (502) and client-aborted SSE streams are still recorded", async () => {
    const hub = makeHub({
      fetch: async (req) => {
        if (new URL(req.url).host === "down.fake") throw new Error("ECONNREFUSED");
        await sleep(10);
        return sse(
          [
            'data: {"model":"gpt-5","choices":[{"delta":{"content":"a"}}],"usage":{"prompt_tokens":70,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":64}}}\n\n',
            'data: {"model":"gpt-5","choices":[{"delta":{"content":"b"}}]}\n\n',
            'data: {"model":"gpt-5","choices":[{"delta":{"content":"c"}}]}\n\n',
          ],
          40,
        );
      },
      upstreamBases: { openai: "http://openai.fake", anthropic: "http://down.fake" },
      upstreamKeys: { openai: "sk", anthropic: "sk" },
    });
    const bob = await createUser(hub, "bob@example.com");
    expect((await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "claude-haiku-4-5" } })).status).toBe(502);

    const res = await hub.fetch(
      new Request("http://hub.local/proxy/llm/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${bob.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5", stream: true }),
      }),
    );
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel("client went away");
    await sleep(20);

    const rows = await logsFor(hub, bob.key);
    expect(rows.find((r) => r.provider === "anthropic")).toMatchObject({ statusCode: 502, upstream: "direct", model: "claude-haiku-4-5", inputTokens: 0 });
    const aborted = rows.find((r) => r.provider === "openai");
    expect(aborted).toMatchObject({ statusCode: 200, inputTokens: 70, cacheReadTokens: 64 });
    expect(aborted?.latencyMs).toBeGreaterThanOrEqual(10);
  });
});

describe("usage analytics + logs API", () => {
  const DAY = 86_400_000;
  const NOW = Date.now();
  const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

  async function seeded() {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@example.com", { name: "Alice", monthlyTokenLimit: 100_000 });
    const bob = await createUser(hub, "bob@example.com", { name: "Bob" });
    const admin = await createUser(hub, "lead@example.com", { name: "Lead", role: "admin" });
    const log = (userId: string, msAgo: number, extra: Json) =>
      hub.store.logUsage({
        userId,
        kind: "llm",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        inputTokens: 1000,
        outputTokens: 100,
        audioSeconds: 0,
        estimatedCostUsd: 0.01,
        upstream: "cliproxyapi",
        statusCode: 200,
        latencyMs: 1000,
        ttftMs: 200,
        createdAt: at(msAgo),
        ...extra,
      });
    // Alice: 3 anthropic priority (2 cached), 1 openai flex 429, 1 outside the 30-day window.
    log(alice.userId, 1 * 3600_000, { cacheReadTokens: 800, cacheWriteTokens: 100, serviceTier: "priority", estimatedCacheSavingsUsd: 0.002 });
    log(alice.userId, 2 * 3600_000, { cacheReadTokens: 600, serviceTier: "priority", latencyMs: 3000 });
    log(alice.userId, 3 * DAY, { serviceTier: "priority", latencyMs: 2000 });
    log(alice.userId, 5 * DAY, { provider: "openai", model: "gpt-5", serviceTier: "flex", upstream: "direct", statusCode: 429, inputTokens: 0, outputTokens: 0, latencyMs: 50 });
    log(alice.userId, 40 * DAY, { model: "claude-old", estimatedCostUsd: 5 });
    // Bob: openai default (direct), gemini with unknown tier, a dictation request.
    log(bob.userId, 4 * 3600_000, {
      provider: "openai",
      model: "gpt-5",
      serviceTier: "default",
      upstream: "direct",
      inputTokens: 4000,
      cacheReadTokens: 3000,
      reasoningTokens: 50,
      outputTokens: 400,
    });
    log(bob.userId, 10 * DAY, { provider: "gemini", model: "gemini-2.5-pro", serviceTier: "", upstream: "direct", inputTokens: 2000, cacheReadTokens: 1000 });
    log(bob.userId, 6 * DAY, {
      kind: "dictation",
      provider: "groq",
      model: "whisper-large-v3-turbo",
      inputTokens: 0,
      outputTokens: 0,
      audioSeconds: 90,
      upstream: "direct",
      latencyMs: 500,
    });
    return { hub, alice, bob, admin };
  }

  test("totals, breakdowns, timeseries and hourly series over 30 days (admin)", async () => {
    const { hub, alice, admin } = await seeded();
    const res = await call(hub, "GET", "/api/usage/analytics", { key: admin.key });
    expect(res.status).toBe(200);
    const a = HubUsageAnalyticsSchema.parse(res.json);
    expect(a.bucket).toBe("day");
    expect(a.totals).toMatchObject({
      requests: 7,
      errors: 1,
      activeUsers: 2,
      inputTokens: 3000 + 4000 + 2000,
      cacheReadTokens: 800 + 600 + 3000 + 1000,
      cacheWriteTokens: 100,
      reasoningTokens: 50,
      audioSeconds: 90,
    });
    expect(a.totals.errorRate).toBeCloseTo(1 / 7, 10);
    expect(a.totals.cacheHitRate).toBeCloseTo(5400 / 9000, 10);
    expect(a.totals.p95LatencyMs).toBe(3000);
    expect(a.totals.avgTtftMs).toBe(200);
    expect(a.totals.estimatedCacheSavingsUsd).toBeCloseTo(0.002, 8);
    expect(a.totals.cliProxyCostUsd).toBeCloseTo(0.03, 8);
    expect(a.totals.directCostUsd).toBeCloseTo(0.04, 8);
    // Gap-filled day buckets spanning the whole range, in order.
    expect(a.timeseries.length).toBeGreaterThanOrEqual(30);
    expect(a.timeseries.map((p) => p.bucket)).toEqual([...a.timeseries.map((p) => p.bucket)].sort());
    expect(a.timeseries.reduce((s, p) => s + p.requests, 0)).toBe(7);
    expect(a.hourlySeries.reduce((s, p) => s + p.requests, 0)).toBe(7);
    for (const p of a.hourlySeries) expect(p.hourIso).toMatch(/T\d\d:00:00\.000Z$/);
    // Breakdowns.
    expect(a.byUser.map((u) => u.userName)).toEqual(["Bob", "Alice"]);
    const aliceRow = a.byUser.find((u) => u.userId === alice.userId);
    expect(aliceRow).toMatchObject({ email: "alice@example.com", requests: 4, errors: 1, monthlyTokenLimit: 100_000 });
    expect(aliceRow?.topModels[0]).toMatchObject({ provider: "anthropic", model: "claude-sonnet-4-5" });
    expect(Object.fromEntries(a.byServiceTier.map((t) => [t.serviceTier, t.requests]))).toEqual({ priority: 3, flex: 1, default: 1, unspecified: 2 });
    expect(Object.fromEntries(a.byUpstream.map((t) => [t.upstream, t.requests]))).toEqual({ cliproxyapi: 3, direct: 4 });
    expect(a.byModel.find((m) => m.model === "claude-sonnet-4-5")).toMatchObject({ requests: 3, avgLatencyMs: 2000 });
    expect(a.filterOptions).toMatchObject({ providers: ["anthropic", "gemini", "groq", "openai"], kinds: ["dictation", "llm"], upstreams: ["cliproxyapi", "direct"] });
    expect(a.filterOptions.serviceTiers).toEqual(["default", "flex", "priority", "unspecified"]);
    expect(a.filterOptions.users.map((u) => u.name)).toEqual(["Alice", "Bob", "Lead"]);
    expect(a.quota).toEqual({ monthlyTokenLimit: null, usedThisMonth: 0 });
  });

  test("filters: userId, provider, model, kind, serviceTier (incl. unspecified), upstream, since/until, bucket, tz", async () => {
    const { hub, alice, bob } = await seeded();
    const q = async (qs: string) => HubUsageAnalyticsSchema.parse((await call(hub, "GET", `/api/usage/analytics?${qs}`, { key: hub.adminKey })).json);
    expect((await q(`userId=${bob.userId}`)).totals.requests).toBe(3);
    expect((await q("provider=openai")).totals.requests).toBe(2);
    expect((await q("provider=anthropic&model=claude-sonnet-4-5")).totals.requests).toBe(3);
    expect((await q("kind=dictation")).totals.audioSeconds).toBe(90);
    expect((await q("serviceTier=priority")).totals.requests).toBe(3);
    expect((await q("serviceTier=unspecified")).byModel.map((m) => m.model).sort()).toEqual(["gemini-2.5-pro", "whisper-large-v3-turbo"]);
    expect((await q("upstream=cliproxyapi")).totals.requests).toBe(3);
    const old = await q(`since=${encodeURIComponent(at(45 * DAY))}&until=${encodeURIComponent(at(35 * DAY))}`);
    expect(old.totals).toMatchObject({ requests: 1, estimatedCostUsd: 5 });
    // Filter options ignore the dimension filters so other values stay selectable.
    const narrowed = await q("provider=gemini");
    expect(narrowed.totals.requests).toBe(1);
    expect(narrowed.filterOptions.providers).toEqual(["anthropic", "gemini", "groq", "openai"]);
    // Auto hourly buckets for spans ≤ 48h, honoring a +05:30 offset (buckets start at :30 UTC).
    const day = await q(`since=${encodeURIComponent(at(DAY))}&tz=330&userId=${alice.userId}`);
    expect(day.bucket).toBe("hour");
    expect(day.tzOffsetMinutes).toBe(330);
    expect(day.timeseries.length).toBeGreaterThanOrEqual(24);
    for (const p of day.timeseries) expect(p.bucket).toMatch(/T\d\d:30:00\.000Z$/);
    expect(day.timeseries.reduce((s, p) => s + p.requests, 0)).toBe(2);
    expect((await q("bucket=hour")).bucket).toBe("hour");
    const inverted = `/api/usage/analytics?since=${encodeURIComponent(at(0))}&until=${encodeURIComponent(at(DAY))}`;
    expect((await call(hub, "GET", inverted, { key: hub.adminKey })).status).toBe(400);
    // "All time" starts at the first row rather than filling buckets back to 1970.
    const all = await q("since=1970-01-01T00:00:00.000Z");
    expect(all.totals.requests).toBe(8);
    expect(all.timeseries.length).toBeLessThanOrEqual(42);
  });

  test("members only ever see their own usage, even when asking for someone else", async () => {
    const { hub, alice, bob } = await seeded();
    for (const path of ["/api/usage/analytics", "/api/usage/logs", "/api/usage"]) {
      const res = await call(hub, "GET", `${path}?userId=${bob.userId}`, { key: alice.key });
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.json);
      expect(text).not.toContain(bob.userId);
      expect(text).not.toContain("bob@example.com");
    }
    const a = HubUsageAnalyticsSchema.parse((await call(hub, "GET", `/api/usage/analytics?userId=${bob.userId}`, { key: alice.key })).json);
    expect(a.totals.requests).toBe(4);
    expect(a.byUser.map((u) => u.userId)).toEqual([alice.userId]);
    expect(a.filterOptions.users).toEqual([{ id: alice.userId, name: "Alice", email: "alice@example.com" }]);
    expect(a.filterOptions.providers).toEqual(["anthropic", "openai"]);
    expect(a.quota?.monthlyTokenLimit).toBe(100_000);
    const logs = HubUsageLogsSchema.parse((await call(hub, "GET", `/api/usage/logs?userId=${bob.userId}`, { key: alice.key })).json);
    expect(logs.total).toBe(4);
    expect(new Set(logs.rows.map((r) => r.userId))).toEqual(new Set([alice.userId]));
    expect((await call(hub, "GET", "/api/usage/analytics")).status).toBe(401);
    expect((await call(hub, "GET", "/api/usage/logs")).status).toBe(401);
  });

  test("logs: newest first, filters, and limit / offset pagination", async () => {
    const { hub, bob } = await seeded();
    const page = async (qs: string) => HubUsageLogsSchema.parse((await call(hub, "GET", `/api/usage/logs?${qs}`, { key: hub.adminKey })).json);
    const first = await page("limit=3");
    expect(first).toMatchObject({ total: 7, limit: 3, offset: 0 });
    expect(first.rows.map((r) => r.createdAt)).toEqual([...first.rows.map((r) => r.createdAt)].sort().reverse());
    const second = await page("limit=3&offset=3");
    const third = await page("limit=3&offset=6");
    expect(second.rows).toHaveLength(3);
    expect(third.rows).toHaveLength(1);
    expect(new Set([...first.rows, ...second.rows, ...third.rows].map((r) => r.id)).size).toBe(7);
    expect((await page("limit=5000")).limit).toBe(200);
    expect((await page("")).limit).toBe(50);
    const bobs = await page(`userId=${bob.userId}&serviceTier=unspecified`);
    expect(bobs.rows.map((r) => r.provider).sort()).toEqual(["gemini", "groq"]);
    expect((await page("provider=openai&upstream=direct&serviceTier=default")).rows[0]).toMatchObject({
      userName: "Bob",
      email: "bob@example.com",
      inputTokens: 4000,
      cacheReadTokens: 3000,
      cacheHitRate: 0.75,
      reasoningTokens: 50,
      latencyMs: 1000,
      ttftMs: 200,
    });
  });
});

describe("usage dashboard", () => {
  const U = loadUsageDashboard();

  test("dashboard ships the Usage view inline with #usage deep links", async () => {
    const hub = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    for (const text of ["HelmUsage", "/api/usage/analytics", "/api/usage/logs", "Export CSV", "data-u-chart", "stateToHash", "hashchange"]) {
      expect(res.text).toContain(text);
    }
    expect(res.text).not.toMatch(/<script[^>]+src=/);
    const script = /<script>([\s\S]*)<\/script>/.exec(res.text)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
  });

  test("helpers: formatting, CSV escaping, hash state, local time-of-day folding", () => {
    expect(U.compact(1_234_567)).toBe("1.23M");
    expect(U.compact(12_345)).toBe("12.3K");
    expect(U.pct(0.3025)).toBe("30.3%");
    expect(U.pct(null)).toBe("—");
    expect(U.statusTone(200)).toBe("ok");
    expect(U.statusTone(429)).toBe("warn");
    expect(U.statusTone(503)).toBe("danger");
    expect(U.csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(U.csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(U.csvCell(-3)).toBe("-3");
    const csv = U.logsCsv([{ createdAt: "2026-12-01T10:00:00.000Z", userName: "A, B", model: "m\nx", cacheHitRate: 0.123456, statusCode: 200 }]);
    expect(csv.split("\r\n")[0]).toBe(U.CSV_COLUMNS.join(","));
    expect(csv).toContain('"A, B"');
    expect(csv).toContain('"m\nx"');
    expect(csv).toContain(",0.1235,");

    const hash = U.stateToHash("7d", { provider: "anthropic", model: "claude sonnet/4" });
    expect(hash).toBe("#usage?range=7d&provider=anthropic&model=claude%20sonnet%2F4");
    expect(U.hashToState(hash)).toEqual({ range: "7d", filters: { provider: "anthropic", model: "claude sonnet/4" } });
    expect(U.hashToState("#usage?range=bogus&evil=1")).toEqual({ range: "30d", filters: {} });
    const q = U.buildQuery("24h", { serviceTier: "flex" }, { limit: 25 }, Date.parse("2026-12-15T12:00:00.000Z"));
    expect(q).toContain("since=2026-12-14T12%3A00%3A00.000Z");
    expect(q).toContain("serviceTier=flex");
    expect(q).toContain("limit=25");

    const hourIso = "2026-12-15T09:00:00.000Z";
    const tod = U.timeOfDay([
      { hourIso, requests: 2, inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, estimatedCostUsd: 0.5 },
      { hourIso: "2026-12-16T09:00:00.000Z", requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, estimatedCostUsd: 0.1 },
    ]);
    expect(tod).toHaveLength(24);
    const local = tod[new Date(hourIso).getHours()];
    expect(local).toMatchObject({ requests: 3, tokens: 112, cacheReadTokens: 50 });
    expect(local?.estimatedCostUsd).toBeCloseTo(0.6, 10);
  });

  test("charts render bars, the cache-hit strip and hover tooltips; the view renders every section", () => {
    const points = [0, 1, 2].map((i) => ({
      bucket: new Date(Date.UTC(2026, 11, 13 + i)).toISOString(),
      requests: 5,
      errors: i === 1 ? 2 : 0,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 600,
      cacheWriteTokens: 100,
      reasoningTokens: 20,
      cacheHitRate: i === 2 ? null : 0.6,
      estimatedCostUsd: 0.1,
      estimatedCacheSavingsUsd: 0.01,
    }));
    const svg = U.timeseriesSvg(points, { metric: "tokens", bucket: "day", width: 600 });
    expect(svg.match(/class="u-hit"/g)).toHaveLength(3);
    expect(svg).toContain(U.COLORS.read as string);
    expect(svg).toContain("Cache hit rate");
    expect(svg).toContain("data-tip=");
    expect(svg).toContain("Uncached input");
    const req = U.timeseriesSvg(points, { metric: "requests", bucket: "day", width: 600 });
    expect(req).toContain(U.COLORS.error as string);
    expect(req).not.toContain("Cache hit rate");
    expect(U.timeseriesSvg([], {})).toContain("No usage in this range");

    const counters = { errors: 0, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, cacheHitRate: 0, audioSeconds: 0, estimatedCostUsd: 0, estimatedCacheSavingsUsd: 0 };
    const data = {
      bucket: "day",
      totals: {
        ...counters,
        requests: 5,
        errors: 1,
        errorRate: 0.2,
        inputTokens: 1000,
        outputTokens: 10,
        cacheReadTokens: 500,
        cacheHitRate: 0.5,
        estimatedCostUsd: 1,
        avgLatencyMs: 10,
        p95LatencyMs: 20,
        avgTtftMs: 5,
        activeUsers: 1,
        activeModels: 1,
        cliProxyCostUsd: 1,
        directCostUsd: 0,
      },
      timeseries: points,
      hourlySeries: [],
      byUser: [
        {
          ...counters,
          userId: "u1",
          userName: "Ann <b>",
          email: "a@x",
          requests: 5,
          errors: 1,
          monthlyTokenLimit: 500,
          usedThisMonth: 1010,
          topModels: [],
          lastUsedAt: null,
        },
      ],
      byModel: [],
      byServiceTier: [{ ...counters, serviceTier: "priority", requests: 5 }],
      byUpstream: [],
      filterOptions: { users: [{ id: "u1", name: "Ann <b>", email: "a@x" }], providers: ["anthropic"], models: [], kinds: ["llm"], serviceTiers: ["priority"], upstreams: ["cliproxyapi"] },
    };
    const logs = {
      total: 60,
      limit: 25,
      offset: 25,
      rows: [
        {
          ...counters,
          id: "x",
          createdAt: "2026-12-15T10:00:00.000Z",
          userId: "u1",
          userName: "Ann <b>",
          email: "a@x",
          kind: "llm",
          provider: "anthropic",
          model: "claude",
          serviceTier: "priority",
          upstream: "cliproxyapi",
          statusCode: 429,
          requests: 1,
          latencyMs: 12,
          ttftMs: 3,
        },
      ],
    };
    const html = U.render(data, logs, { range: "7d", filters: { userId: "u1" }, metric: "tokens", isAdmin: true });
    for (const text of [
      "Total tokens",
      "Cache hit rate",
      "Est. spend",
      "Dictation audio",
      "Usage by user",
      "Usage by model",
      "Service tiers",
      "Upstream routing",
      "Recent requests",
      "Showing 26–26 of 60",
      'data-u-filter="userId"',
      "User: Ann &lt;b&gt;",
      'data-u-act="reset"',
      'data-u-act="xf"',
      ">over<",
      "TTFT 3 ms",
      'badge warn">429',
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("<b>");
    const member = U.render(data, logs, { range: "7d", filters: {}, metric: "tokens", isAdmin: false });
    expect(member).not.toContain('data-u-filter="userId"');
    expect(member).toContain("Your usage");
  });

  test("bucket math agrees between SQL and JS (fixed-offset local time)", () => {
    expect(autoBucket("2026-12-01T00:00:00.000Z", "2026-12-03T00:00:00.000Z")).toBe("hour");
    expect(autoBucket("2026-12-01T00:00:00.000Z", "2026-12-03T00:00:01.000Z")).toBe("day");
    const t = Date.parse("2026-12-15T03:45:10.000Z");
    expect(new Date(bucketStart(t, "day", 330)).toISOString()).toBe("2026-12-14T18:30:00.000Z");
    expect(new Date(bucketStart(t, "hour", 330)).toISOString()).toBe("2026-12-15T03:30:00.000Z");
    expect(new Date(bucketStart(t, "day", -300)).toISOString()).toBe("2026-12-14T05:00:00.000Z");
  });
});
