import type { HubUsageKind, HubUserBudgetStatus } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { isAdmin, requireUser, type HubEnv } from "../auth";
import { monthStart, type HubUser, type RollingBudgetCheckResult } from "../db";
import { delegatesToCliProxy, intParam, type HubContext, type ProxyProvider } from "../context";
import { estimateCacheSavingsUsd, estimateCostUsd } from "../pricing";
import { normalizeTzOffset, usageAnalytics, usageLogs, type UsageFilter } from "../usage-analytics";

/**
 * Unified provider proxy with central upstream keys and per-user metering.
 *
 *   /proxy/llm/{anthropic,openai,gemini,openrouter}/*
 *   /proxy/dictation/{sarvam,gemini,groq,openai}/*
 *
 * Clients authenticate with their Hub API key using whatever header their
 * SDK already sends (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`,
 * `api-subscription-key`, or Gemini's `?key=`). The hub swaps in the real
 * upstream secret, enforces `allowedProviders` + `monthlyTokenLimit`, streams
 * SSE straight through, and logs token usage into `hub_usage_logs`.
 *
 * With `HELM_HUB_CLIPROXY_URL` set, LLM calls for the providers listed in
 * `HELM_HUB_CLIPROXY_PROVIDERS` (default anthropic, openai, gemini) go to
 * CLIProxyAPI at `${url}<same path>` with the hub's CLIProxyAPI client key in
 * that provider's usual auth header. Every guardrail above still applies;
 * other providers and all dictation routes keep using vendor URLs + keys.
 */

export const DEFAULT_UPSTREAM_BASES: Record<ProxyProvider, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  gemini: "https://generativelanguage.googleapis.com",
  openrouter: "https://openrouter.ai/api",
  sarvam: "https://api.sarvam.ai",
  groq: "https://api.groq.com/openai",
};

export const UPSTREAM_KEY_ENV: Record<ProxyProvider, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  sarvam: "SARVAM_API_KEY",
  groq: "GROQ_API_KEY",
};

const ROUTES: Record<"llm" | "dictation", ProxyProvider[]> = {
  llm: ["anthropic", "openai", "gemini", "openrouter"],
  dictation: ["sarvam", "gemini", "groq", "openai"],
};

/** Put `key` in the header `provider`'s API expects. `key` is undefined for a keyless CLIProxyAPI. */
function setUpstreamAuth(headers: Headers, provider: ProxyProvider, key: string | undefined): void {
  if (provider === "anthropic" && !headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
  if (key === undefined) return;
  switch (provider) {
    case "anthropic":
      headers.set("x-api-key", key);
      break;
    case "gemini":
      headers.set("x-goog-api-key", key);
      break;
    case "sarvam":
      headers.set("api-subscription-key", key);
      break;
    case "openai":
    case "openrouter":
    case "groq":
      headers.set("authorization", `Bearer ${key}`);
      break;
  }
}

/** Client headers never forwarded upstream (hub credentials, hop-by-hop). */
const STRIPPED_REQUEST_HEADERS = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-subscription-key",
  "x-management-key",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "cookie",
  "accept-encoding",
];

/** Upstream response headers we drop (body is re-framed / decoded by fetch). */
export const STRIPPED_RESPONSE_HEADERS = ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie"];

/** Build a standardized HTTP 429 response when a user exceeds a rolling 5h / 7d / monthly USD budget. */
export function budgetExceededResponse(
  c: Context<HubEnv>,
  check: Extract<RollingBudgetCheckResult, { allowed: false }>,
): Response {
  const windowLabel = check.window === "5h" ? "5-hour" : check.window === "7d" ? "weekly (7-day)" : "monthly";
  c.header("Retry-After", String(check.retryAfterSeconds));
  c.header("x-helm-ratelimit-window", check.window);
  if (check.resetAt) c.header("x-helm-ratelimit-reset", check.resetAt);
  return c.json(
    {
      error: {
        type: "hub_rate_limit_exceeded",
        window: check.window,
        spentUsd: check.spentUsd,
        limitUsd: check.limitUsd,
        resetAt: check.resetAt,
        retryAfterSeconds: check.retryAfterSeconds,
        message: `USD budget exceeded for ${windowLabel} window ($${check.spentUsd.toFixed(4)} / $${check.limitUsd.toFixed(2)})`,
      },
    },
    429,
  );
}

/** Attach non-blocking `x-helm-budget-*` response headers whenever the user has USD limits configured. */
export function setBudgetHeaders(headers: Headers, status: HubUserBudgetStatus): void {
  if (status.window5h.limitUsd !== null) {
    headers.set("x-helm-budget-5h-used", String(status.window5h.spentUsd));
    headers.set("x-helm-budget-5h-limit", String(status.window5h.limitUsd));
  }
  if (status.windowWeekly.limitUsd !== null) {
    headers.set("x-helm-budget-7d-used", String(status.windowWeekly.spentUsd));
    headers.set("x-helm-budget-7d-limit", String(status.windowWeekly.limitUsd));
  }
  if (status.windowMonthlyUsd && status.windowMonthlyUsd.limitUsd !== null) {
    headers.set("x-helm-budget-monthly-used", String(status.windowMonthlyUsd.spentUsd));
    headers.set("x-helm-budget-monthly-limit", String(status.windowMonthlyUsd.limitUsd));
  }
}

// ---------------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------------

export interface UsageAccumulator {
  model: string;
  /** Total prompt tokens, *including* cache reads and cache writes. */
  inputTokens: number;
  /** Completion tokens, *including* reasoning / thinking tokens. */
  outputTokens: number;
  /** Prompt tokens served from the provider's prompt cache. */
  cacheReadTokens: number;
  /** Prompt tokens written to the provider's prompt cache (Anthropic `cache_creation_input_tokens`). */
  cacheWriteTokens: number;
  /** Reasoning / thinking tokens (OpenAI `reasoning_tokens`, Gemini `thoughtsTokenCount`). */
  reasoningTokens: number;
  audioSeconds: number;
  reportedCostUsd: number | undefined;
  /** Normalized service tier ('' when unknown): request value first, then headers / response body. */
  serviceTier: string;
  /**
   * Anthropic-style uncached `input_tokens` (which excludes cache reads/writes), tracked on its own
   * so cumulative stream events (`message_start` + `message_delta`) never double count.
   */
  uncachedInputTokens?: number | undefined;
}

export function newUsageAccumulator(model = "", serviceTier = ""): UsageAccumulator {
  return {
    model,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    audioSeconds: 0,
    reportedCostUsd: undefined,
    serviceTier,
  };
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const max = (a: number, b: number | undefined): number => (b === undefined ? a : Math.max(a, b));

/** Normalize a service tier value (`" Priority "` → `"priority"`); '' for anything else. */
export function normalizeServiceTier(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase().slice(0, 40) : "";
}

/** Sum of Anthropic's per-TTL cache-write breakdown (`usage.cache_creation`), when present. */
function anthropicCacheCreation(usage: Record<string, unknown>): number | undefined {
  const direct = num(usage.cache_creation_input_tokens);
  if (direct !== undefined) return direct;
  const breakdown = obj(usage.cache_creation);
  if (!breakdown) return undefined;
  let total: number | undefined;
  for (const v of Object.values(breakdown)) {
    const n = num(v);
    if (n !== undefined) total = (total ?? 0) + n;
  }
  return total;
}

/**
 * Fold one provider JSON object (a full response or one SSE chunk) into the
 * accumulator. Every counter takes the max seen, which is right for each
 * provider's cumulative streaming usage (Anthropic `message_start` /
 * `message_delta`, Gemini per-chunk `usageMetadata`, OpenAI's final `usage`).
 *
 * Token semantics differ per provider, and `inputTokens` always ends up as the
 * *total* prompt size:
 * - Anthropic: `input_tokens` excludes cache; total = uncached + cache read + cache write.
 * - OpenAI (Chat Completions + Responses): `prompt_tokens` / `input_tokens` already include
 *   `*_tokens_details.cached_tokens`, so cached tokens are only recorded, never added.
 * - Gemini: `promptTokenCount` already includes `cachedContentTokenCount`; output is
 *   `candidatesTokenCount + thoughtsTokenCount`.
 */
export function accumulateUsage(acc: UsageAccumulator, value: unknown): void {
  if (Array.isArray(value)) {
    for (const v of value) accumulateUsage(acc, v);
    return;
  }
  const o = obj(value);
  if (!o) return;
  const message = obj(o.message);
  const response = obj(o.response);
  const model = o.model ?? message?.model ?? response?.model ?? o.modelVersion;
  if (typeof model === "string" && model && !acc.model) acc.model = model;

  const usages = [obj(o.usage), obj(message?.usage), obj(response?.usage), obj(obj(o.x_groq)?.usage)];
  for (const tier of [o.service_tier, message?.service_tier, response?.service_tier, ...usages.map((u) => u?.service_tier)]) {
    const t = normalizeServiceTier(tier);
    if (t) acc.serviceTier = t;
  }

  for (const usage of usages) {
    if (!usage) continue;
    const input = num(usage.input_tokens) ?? num(usage.prompt_tokens);
    const output = num(usage.output_tokens) ?? num(usage.completion_tokens);
    const anthropicStyle = "cache_read_input_tokens" in usage || "cache_creation_input_tokens" in usage || obj(usage.cache_creation) !== undefined;
    if (anthropicStyle) {
      acc.cacheReadTokens = max(acc.cacheReadTokens, num(usage.cache_read_input_tokens));
      acc.cacheWriteTokens = max(acc.cacheWriteTokens, anthropicCacheCreation(usage));
      if (input !== undefined) acc.uncachedInputTokens = Math.max(acc.uncachedInputTokens ?? 0, input);
      acc.inputTokens = Math.max(acc.inputTokens, (acc.uncachedInputTokens ?? 0) + acc.cacheReadTokens + acc.cacheWriteTokens);
    } else {
      if (input !== undefined && acc.uncachedInputTokens !== undefined) {
        // A later Anthropic event without cache fields (e.g. `message_delta`): still uncached input.
        acc.uncachedInputTokens = Math.max(acc.uncachedInputTokens, input);
        acc.inputTokens = Math.max(acc.inputTokens, acc.uncachedInputTokens + acc.cacheReadTokens + acc.cacheWriteTokens);
      } else if (input !== undefined) {
        acc.inputTokens = Math.max(acc.inputTokens, input);
      }
      const details = obj(usage.prompt_tokens_details) ?? obj(usage.input_tokens_details);
      if (details) {
        acc.cacheReadTokens = max(acc.cacheReadTokens, num(details.cached_tokens));
        // OpenRouter reports cache writes alongside reads.
        acc.cacheWriteTokens = max(acc.cacheWriteTokens, num(details.cache_write_tokens) ?? num(details.cache_creation_tokens));
      }
    }
    const outDetails = obj(usage.completion_tokens_details) ?? obj(usage.output_tokens_details);
    if (outDetails) acc.reasoningTokens = max(acc.reasoningTokens, num(outDetails.reasoning_tokens));
    if (output !== undefined) acc.outputTokens = Math.max(acc.outputTokens, output);
    const cost = num(usage.cost);
    if (cost !== undefined) acc.reportedCostUsd = Math.max(acc.reportedCostUsd ?? 0, cost);
  }
  const gem = obj(o.usageMetadata);
  if (gem) {
    const input = num(gem.promptTokenCount);
    const thoughts = num(gem.thoughtsTokenCount);
    const output = (num(gem.candidatesTokenCount) ?? 0) + (thoughts ?? 0);
    if (input !== undefined) acc.inputTokens = Math.max(acc.inputTokens, input);
    acc.outputTokens = Math.max(acc.outputTokens, output);
    acc.cacheReadTokens = max(acc.cacheReadTokens, num(gem.cachedContentTokenCount));
    acc.reasoningTokens = max(acc.reasoningTokens, thoughts);
  }
  const duration = num(o.duration) ?? num(obj(o.metadata)?.duration);
  if (duration !== undefined) acc.audioSeconds = Math.max(acc.audioSeconds, duration);
}

/** Incremental SSE parser: feeds every `data:` JSON payload to `onData`. */
export function sseUsageTap(onData: (value: unknown) => void): { push: (text: string) => void; end: () => void } {
  let buffer = "";
  let dataLines: string[] = [];
  const dispatch = () => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (data === "[DONE]") return;
    try {
      onData(JSON.parse(data));
    } catch {
      // not JSON — ignore
    }
  };
  const line = (raw: string) => {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (l === "") dispatch();
    else if (l.startsWith("data:")) dataLines.push(l.slice(5).replace(/^ /, ""));
  };
  return {
    push(text) {
      buffer += text;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        line(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
      }
    },
    end() {
      if (buffer) line(buffer);
      buffer = "";
      dispatch();
    },
  };
}

// ---------------------------------------------------------------------------
// Request inspection (model + requested service tier)
// ---------------------------------------------------------------------------

export async function inspectRequest(
  provider: string,
  path: string,
  req: Request,
  body: ArrayBuffer | null,
): Promise<{ model: string; serviceTier: string }> {
  const gemini = /models\/([^/:]+)/.exec(path);
  const pathModel = (provider === "gemini" || provider === "antigravity") && gemini?.[1] ? decodeURIComponent(gemini[1]) : "";
  if (!body || body.byteLength === 0) return { model: pathModel, serviceTier: "" };
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("json")) {
    try {
      const parsed = obj(JSON.parse(new TextDecoder().decode(body)));
      const model = pathModel || (typeof parsed?.model === "string" ? parsed.model : "");
      return { model, serviceTier: normalizeServiceTier(parsed?.service_tier) };
    } catch {
      return { model: pathModel, serviceTier: "" };
    }
  }
  if (contentType.includes("multipart/form-data") && !pathModel) {
    try {
      const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
      const model = form.get("model");
      return { model: typeof model === "string" ? model : "", serviceTier: normalizeServiceTier(form.get("service_tier")) };
    } catch {
      return { model: "", serviceTier: "" };
    }
  }
  return { model: pathModel, serviceTier: "" };
}

/** Service tier some upstreams (and CLIProxyAPI) echo as a response header. */
export const headerServiceTier = (headers: Headers): string =>
  normalizeServiceTier(headers.get("x-service-tier") ?? headers.get("anthropic-service-tier") ?? headers.get("openai-service-tier"));

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Per-request facts recorded next to token usage. */
interface RequestTelemetry {
  upstream: "cliproxyapi" | "direct";
  statusCode: number;
  startedAt: number;
  ttftMs: number | null;
}

const isoParam = (value: string | undefined): string | undefined =>
  value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;

export function proxyRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  const logUsage = (user: HubUser, kind: HubUsageKind, provider: ProxyProvider, acc: UsageAccumulator, t: RequestTelemetry) => {
    try {
      const cost = {
        provider,
        model: acc.model,
        inputTokens: Math.round(acc.inputTokens),
        outputTokens: Math.round(acc.outputTokens),
        cacheReadTokens: Math.round(acc.cacheReadTokens),
        cacheWriteTokens: Math.round(acc.cacheWriteTokens),
        audioSeconds: acc.audioSeconds,
        reportedCostUsd: acc.reportedCostUsd,
      };
      ctx.store.logUsage({
        userId: user.id,
        kind,
        ...cost,
        reasoningTokens: Math.round(acc.reasoningTokens),
        estimatedCostUsd: estimateCostUsd(cost),
        estimatedCacheSavingsUsd: estimateCacheSavingsUsd(cost),
        serviceTier: acc.serviceTier,
        upstream: t.upstream,
        statusCode: t.statusCode,
        latencyMs: Date.now() - t.startedAt,
        ttftMs: t.ttftMs,
      });
    } catch (err) {
      ctx.log(`failed to log usage for ${user.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  async function forward(c: Context<HubEnv>, kind: "llm" | "dictation", provider: ProxyProvider): Promise<Response> {
    const user = requireUser(c);
    if (user instanceof Response) return user;

    if (user.allowedProviders.length > 0) {
      const allowed = user.allowedProviders.some((p) => p === provider || p === `${kind}:${provider}` || p === `${kind}/${provider}` || p === "*");
      if (!allowed) return c.json({ error: `provider '${provider}' is not allowed for this user` }, 403);
    }
    const budgetCheck = kind === "llm" ? ctx.store.checkUserRollingBudget(user) : null;
    if (budgetCheck && !budgetCheck.allowed) {
      return budgetExceededResponse(c, budgetCheck);
    }
    if (user.monthlyTokenLimit !== null && user.monthlyTokenLimit !== undefined) {
      const used = ctx.store.tokensUsedSince(user.id, monthStart());
      if (used >= user.monthlyTokenLimit) {
        return c.json(
          { error: "monthly token limit exceeded", type: "hub_quota_exceeded", used, limit: user.monthlyTokenLimit },
          429,
        );
      }
    }

    const viaCliProxy = delegatesToCliProxy(ctx, kind, provider);
    let base: string;
    let upstreamKey: string | undefined;
    if (viaCliProxy) {
      base = ctx.cliProxy.url as string;
      upstreamKey = ctx.cliProxy.apiKey;
    } else {
      upstreamKey = ctx.upstreamKeys[provider];
      if (!upstreamKey) return c.json({ error: `hub has no upstream key configured for '${provider}'` }, 503);
      base = (ctx.upstreamBases[provider] ?? DEFAULT_UPSTREAM_BASES[provider]).replace(/\/+$/, "");
    }

    const incoming = new URL(c.req.url);
    const prefix = `/proxy/${kind}/${provider}`;
    const rest = incoming.pathname.slice(prefix.length) || "/";
    const search = new URLSearchParams(incoming.search);
    search.delete("key"); // Gemini SDKs may pass the (hub) key as ?key=
    const qs = search.toString();
    const target = `${base}${rest}${qs ? `?${qs}` : ""}`;

    const req = c.req.raw;
    const headers = new Headers(req.headers);
    for (const h of STRIPPED_REQUEST_HEADERS) headers.delete(h);
    setUpstreamAuth(headers, provider, upstreamKey);

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? await req.arrayBuffer() : null;
    const requested = await inspectRequest(provider, rest, req, body);
    const acc = newUsageAccumulator(requested.model, requested.serviceTier);
    const telemetry: RequestTelemetry = { upstream: viaCliProxy ? "cliproxyapi" : "direct", statusCode: 0, startedAt: Date.now(), ttftMs: null };

    let upstream: Response;
    try {
      upstream = await ctx.fetch(new Request(target, { method: req.method, headers, body, redirect: "manual" }));
    } catch (err) {
      const where = viaCliProxy ? "CLIProxyAPI" : "upstream";
      ctx.log(`${where} request for ${kind}/${provider} failed: ${err instanceof Error ? err.message : String(err)}`);
      telemetry.statusCode = 502;
      logUsage(user, kind, provider, acc, telemetry);
      return c.json({ error: `${where} request failed`, type: "hub_upstream_unreachable" }, 502);
    }
    telemetry.statusCode = upstream.status;
    acc.serviceTier = headerServiceTier(upstream.headers) || acc.serviceTier;

    const outHeaders = new Headers(upstream.headers);
    for (const h of STRIPPED_RESPONSE_HEADERS) outHeaders.delete(h);
    outHeaders.set("x-helm-hub-provider", provider);
    outHeaders.set("x-helm-hub-upstream", telemetry.upstream);
    if (budgetCheck) setBudgetHeaders(outHeaders, budgetCheck.status);
    const contentType = upstream.headers.get("content-type") ?? "";

    if (contentType.includes("text/event-stream") && upstream.body) {
      const decoder = new TextDecoder();
      const tap = sseUsageTap((v) => accumulateUsage(acc, v));
      const reader = upstream.body.getReader();
      let logged = false;
      const finish = () => {
        if (logged) return;
        logged = true;
        tap.push(decoder.decode());
        tap.end();
        logUsage(user, kind, provider, acc, telemetry);
      };
      // Pull-based passthrough so a client abort (cancel) still records usage + latency.
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (err) {
            finish();
            controller.error(err);
            return;
          }
          if (chunk.done) {
            finish();
            controller.close();
            return;
          }
          if (telemetry.ttftMs === null) telemetry.ttftMs = Date.now() - telemetry.startedAt;
          controller.enqueue(chunk.value);
          tap.push(decoder.decode(chunk.value, { stream: true }));
        },
        cancel(reason) {
          finish();
          return reader.cancel(reason);
        },
      });
      outHeaders.set("cache-control", "no-cache");
      outHeaders.set("x-accel-buffering", "no");
      return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
    }

    // Non-streaming: "first byte" is when the upstream's headers arrived.
    telemetry.ttftMs = Date.now() - telemetry.startedAt;
    if (contentType.includes("json")) {
      const text = await upstream.text();
      try {
        accumulateUsage(acc, JSON.parse(text));
      } catch {
        // non-JSON body despite the header
      }
      logUsage(user, kind, provider, acc, telemetry);
      return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
    }

    // Anything else (audio, binary): pass through untouched; count the request.
    logUsage(user, kind, provider, acc, telemetry);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
  }

  for (const kind of ["llm", "dictation"] as const) {
    for (const provider of ROUTES[kind]) {
      app.all(`/proxy/${kind}/${provider}/*`, ctx.auth.requireAuth({ queryParam: "key" }), (c) => forward(c, kind, provider));
    }
  }

  /** The user whose rows a caller may see: admins pick (`?userId=`, or everyone), members always see only themselves. */
  const scopedUser = (c: Context<HubEnv>): { userId: string | undefined; scope: string | undefined } => {
    const principal = c.get("principal");
    if (isAdmin(principal)) return { userId: c.req.query("userId") || undefined, scope: undefined };
    const self = principal.kind === "user" ? principal.user.id : undefined;
    return { userId: self, scope: self };
  };

  const quotaFor = (c: Context<HubEnv>) => {
    const principal = c.get("principal");
    if (principal.kind !== "user") return {};
    const self = principal.user;
    return { quota: { monthlyTokenLimit: self.monthlyTokenLimit, usedThisMonth: ctx.store.tokensUsedSince(self.id, monthStart()) } };
  };

  /** Shared filter parsing for /api/usage/analytics and /api/usage/logs. */
  const parseFilter = (c: Context<HubEnv>): UsageFilter & { scope: string | undefined } => {
    const { userId, scope } = scopedUser(c);
    const until = isoParam(c.req.query("until")) ?? new Date().toISOString();
    const since = isoParam(c.req.query("since")) ?? new Date(Date.now() - 30 * 86_400_000).toISOString();
    const text = (name: string) => c.req.query(name)?.trim() || undefined;
    return {
      since,
      until,
      userId,
      scope,
      provider: text("provider"),
      model: text("model"),
      kind: text("kind"),
      serviceTier: text("serviceTier")?.toLowerCase(),
      upstream: text("upstream")?.toLowerCase(),
    };
  };

  /** Usage report: the caller's own rows, or all users for admins (`?userId=` to filter). */
  app.get("/api/usage", ctx.auth.requireAuth(), (c) => {
    const since = isoParam(c.req.query("since")) ?? monthStart();
    const { userId } = scopedUser(c);
    const rows = ctx.store.usageSummary(since, userId);
    const totals = ctx.store.usageTotals(since, userId);
    return c.json({ since, rows, totals, ...quotaFor(c) });
  });

  /**
   * Usage analytics for the dashboard: totals, a gap-filled timeseries, hourly points for a
   * local time-of-day chart, and breakdowns by user / model / service tier / upstream.
   * Query: since, until (ISO), bucket (hour|day, auto), tz (minutes east of UTC),
   * userId (admins only), provider, model, kind, serviceTier ("unspecified" = unknown), upstream.
   */
  app.get("/api/usage/analytics", ctx.auth.requireAuth(), (c) => {
    const f = parseFilter(c);
    if (Date.parse(f.since) > Date.parse(f.until)) return c.json({ error: "since must be before until" }, 400);
    const bucketParam = c.req.query("bucket");
    const bucket = bucketParam === "hour" || bucketParam === "day" ? bucketParam : undefined;
    const analytics = usageAnalytics(ctx.store.raw, f, {
      bucket,
      tzOffsetMinutes: normalizeTzOffset(c.req.query("tz")),
      userScope: f.scope,
    });
    return c.json({ ...analytics, ...quotaFor(c) });
  });

  /** Individual proxied requests, newest first. Same filters as analytics, plus limit (≤ 200) / offset. */
  app.get("/api/usage/logs", ctx.auth.requireAuth(), (c) => {
    const f = parseFilter(c);
    const limit = Math.max(1, intParam(c.req.query("limit"), 50, 200));
    const offset = intParam(c.req.query("offset"), 0);
    return c.json(usageLogs(ctx.store.raw, f, limit, offset));
  });

  return app;
}
