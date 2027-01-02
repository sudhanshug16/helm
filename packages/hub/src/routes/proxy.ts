import type { HubUsageKind, HubUserBudgetStatus } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { isAdmin, requireUser, stoppedMeanwhile, type HubEnv } from "../auth";
import { monthStart, type HubUser, type RollingBudgetCheckResult } from "../db";
import { intParam, type HubContext, type ProxyProvider } from "../context";
import {
  accountKindAllowed,
  briefVendorError,
  budgetMessage,
  buildSafeVendorErrorResponse,
  redactAccountDetailsForViewer,
  sanitizeVendorErrorJsonPayload,
  sanitizeVendorSseEvent,
} from "../providers/access";
import { askForUsage, assertMetered, dictationUse, notServed, type DictationVendor } from "../providers/paths";
import { stripIncomingRequestHeaders } from "../providers/types";
import { estimateCacheSavingsUsd, estimateCostUsd } from "../pricing";
import { normalizeTzOffset, usageAnalytics, usageLogs, type UsageFilter } from "../usage-analytics";

/**
 * Unified direct-key provider proxy with central upstream keys and per-user metering.
 *
 *   /proxy/llm/{anthropic,openai,gemini,openrouter}/*
 *   /proxy/dictation/{sarvam,gemini,groq,openai}/*
 *
 * Clients authenticate with their Hub API key using whatever header their
 * SDK already sends (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`,
 * `api-subscription-key`, or Gemini's `?key=`). The hub swaps in the real
 * upstream vendor secret, enforces `allowedProviders`, the user's kind of
 * accounts, rolling USD budgets, and `monthlyTokenLimit`, streams SSE
 * through, and logs token usage into `hub_usage_logs`. Dictation serves only
 * speech to text and polishing (`providers/paths.ts`); speech to text alone is
 * free of the account kind and USD budget.
 *
 * Built-in OAuth subscription pools and custom OpenAI-compatible providers live
 * under `/p/<slug>/*` (`routes/providers.ts`).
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

const LLM_VENDORS: ProxyProvider[] = ["anthropic", "openai", "gemini", "openrouter"];
const DICTATION_VENDORS: DictationVendor[] = ["sarvam", "gemini", "groq", "openai"];

/** Whether a user's list of providers has this vendor of `/proxy/<kind>/<vendor>`. */
function vendorAllowed(user: HubUser, kind: "llm" | "dictation", vendor: ProxyProvider): boolean {
  return !user.allowedProviders.length || user.allowedProviders.some((p) => p === vendor || p === `${kind}:${vendor}` || p === `${kind}/${vendor}` || p === "*");
}

/** Every vendor here runs on the Hub's own API key. */
const mayUseKeys = (user: HubUser): boolean => accountKindAllowed(user.accountAccess, "api_key");

/** LLM vendors with a key on this Hub that the user may use. */
export const allowedVendors = (ctx: HubContext, user: HubUser): ProxyProvider[] =>
  mayUseKeys(user) ? LLM_VENDORS.filter((vendor) => ctx.upstreamKeys[vendor] && vendorAllowed(user, "llm", vendor)) : [];

/** Put `key` in the header `provider`'s API expects. */
function setUpstreamAuth(headers: Headers, provider: ProxyProvider, key: string): void {
  if (provider === "anthropic" && !headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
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

/** Upstream response headers we drop (body is re-framed / decoded by fetch). What a page may do here, only the Hub says (`server.ts`). */
export const STRIPPED_RESPONSE_HEADERS = ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie", "content-security-policy"];

/** Build a standardized HTTP 429 response when a user exceeds a rolling 5h / 7d / monthly USD budget. */
export function budgetExceededResponse(
  c: Context<HubEnv>,
  check: Extract<RollingBudgetCheckResult, { allowed: false }>,
): Response {
  c.header("Retry-After", String(check.retryAfterSeconds));
  c.header("x-helm-ratelimit-window", check.window);
  if (check.resetAt) c.header("x-helm-ratelimit-reset", check.resetAt);
  return c.json(
    {
      type: "error",
      error: {
        type: "hub_rate_limit_exceeded",
        window: check.window,
        spentUsd: check.spentUsd,
        limitUsd: check.limitUsd,
        resetAt: check.resetAt,
        retryAfterSeconds: check.retryAfterSeconds,
        message: budgetMessage(check),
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

/**
 * A vendor's streamed answer, for the client. What it used comes last, so the Hub reads it to its end by itself: also
 * when the client hangs up, reads slowly, or its key stops. Otherwise it would count as nothing for whoever hangs up as
 * soon as the text is there. With nobody left to read it, the Hub hangs up too after `finishAnswersMs`.
 */
export function meteredStream(
  source: ReadableStream<Uint8Array>,
  acc: UsageAccumulator,
  opts: {
    finishAnswersMs: number;
    hideUsage?: boolean | undefined;
    sanitizeSseEvent?: ((eventText: string) => string) | undefined;
    onFirstByte: () => void;
    onEnd: () => void;
    onCancel?: () => void;
  },
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const tap = sseUsageTap((v) => accumulateUsage(acc, v));
  const reader = source.getReader();
  let client: ReadableStreamDefaultController<Uint8Array> | null = null;
  let hangUp: ReturnType<typeof setTimeout> | undefined;
  const pump = async () => {
    let failed: { err: unknown } | undefined;
    let first = true;
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        if (first) opts.onFirstByte();
        first = false;
        client?.enqueue(chunk.value);
        tap.push(decoder.decode(chunk.value, { stream: true }));
      }
    } catch (err) {
      failed = { err };
    }
    clearTimeout(hangUp);
    tap.push(decoder.decode());
    tap.end();
    // Logged before the client sees the end, so that its next request meets the new total.
    opts.onEnd();
    if (failed) client?.error(failed.err);
    else client?.close();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { client = controller; },
    cancel() {
      client = null;
      opts.onCancel?.();
      hangUp = setTimeout(() => void reader.cancel().catch(() => undefined), opts.finishAnswersMs);
    },
  });
  void pump();
  let out = opts.hideUsage ? withoutUsageEvent(stream) : stream;
  if (opts.sanitizeSseEvent) out = transformSseEvents(out, opts.sanitizeSseEvent);
  return out;
}

/** Apply a per-SSE-event transform (e.g. sanitizing in-stream error events) on `\r?\n\r?\n` boundaries. */
function transformSseEvents(
  stream: ReadableStream<Uint8Array>,
  transformEvent: (eventText: string) => string,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        const events = buffer.split(/(?<=\r?\n\r?\n)/);
        buffer = /\r?\n\r?\n$/.test(buffer) ? "" : (events.pop() ?? "");
        const out = events.map(transformEvent).join("");
        if (out) controller.enqueue(encoder.encode(out));
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) {
          const out = transformEvent(buffer);
          if (out) controller.enqueue(encoder.encode(out));
        }
      },
    }),
  );
}

/** Leaves out the usage event that only the Hub asked for. It has no `choices`, and many clients read `choices[0]` of each. */
function withoutUsageEvent(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let buffer = "";
  const isUsage = (event: string): boolean => {
    let found = false;
    const tap = sseUsageTap((v) => { const o = obj(v); found = Array.isArray(o?.choices) && o.choices.length === 0 && !!obj(o.usage); });
    tap.push(event);
    tap.end();
    return found;
  };
  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const events = buffer.split(/(?<=\r?\n\r?\n)/);
      buffer = /\r?\n\r?\n$/.test(buffer) ? "" : events.pop() ?? "";
      const out = events.filter((event) => !isUsage(event)).join("");
      if (out) controller.enqueue(encoder.encode(out));
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer && !isUsage(buffer)) controller.enqueue(encoder.encode(buffer));
    },
  }));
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

/** Service tier some upstreams echo as a response header. */
export const headerServiceTier = (headers: Headers): string =>
  normalizeServiceTier(headers.get("x-service-tier") ?? headers.get("anthropic-service-tier") ?? headers.get("openai-service-tier"));

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Per-request facts recorded next to token usage. */
interface RequestTelemetry {
  upstream: "direct";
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

  async function forward(c: Context<HubEnv>, ...[kind, provider]: ["llm", ProxyProvider] | ["dictation", DictationVendor]): Promise<Response> {
    const user = requireUser(c);
    if (user instanceof Response) return user;

    const incoming = new URL(c.req.url);
    const rest = incoming.pathname.slice(`/proxy/${kind}/${provider}`.length) || "/";
    // Only speech to text is free of the account and budget rules. Everything else is a model, whatever the address.
    const speech = kind === "dictation" && dictationUse(provider, c.req.method, rest) === "speech";

    if (!vendorAllowed(user, kind, provider)) return c.json({ error: `provider '${provider}' is not allowed for this user` }, 403);
    if (!speech && !mayUseKeys(user)) return c.json({ error: "You may not use the Hub's API keys" }, 403);
    const budgetCheck = speech ? null : ctx.store.checkUserRollingBudget(user);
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

    const upstreamKey = ctx.upstreamKeys[provider];
    if (!upstreamKey) return c.json({ error: `hub has no upstream key configured for '${provider}'` }, 503);
    const base = (ctx.upstreamBases[provider] ?? DEFAULT_UPSTREAM_BASES[provider]).replace(/\/+$/, "");

    const search = new URLSearchParams(incoming.search);
    search.delete("key"); // Gemini SDKs may pass the (hub) key as ?key=
    const qs = search.toString();
    const target = `${base}${rest}${qs ? `?${qs}` : ""}`;

    const req = c.req.raw;
    const headers = stripIncomingRequestHeaders(new Headers(req.headers));
    setUpstreamAuth(headers, provider, upstreamKey);

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? await req.arrayBuffer() : null;
    let sent: ArrayBuffer | string | null, hideUsage: boolean;
    try {
      if (kind === "llm") assertMetered(provider, req.method, rest, body);
      else if (!dictationUse(provider, req.method, rest)) throw new Error(notServed(req.method, rest));
      ({ body: sent, hideUsage } = askForUsage(req.method, rest, body));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const requested = await inspectRequest(provider, rest, req, body);
    const stopped = stoppedMeanwhile(c);
    if (stopped) return stopped;
    const acc = newUsageAccumulator(requested.model, requested.serviceTier);
    const telemetry: RequestTelemetry = { upstream: "direct", statusCode: 0, startedAt: Date.now(), ttftMs: null };

    let upstream: Response;
    try {
      upstream = await ctx.fetch(new Request(target, { method: req.method, headers, body: sent, redirect: "manual" }));
    } catch (err) {
      ctx.log(`upstream request for ${kind}/${provider} failed: ${err instanceof Error ? err.message : String(err)}`);
      telemetry.statusCode = 502;
      logUsage(user, kind, provider, acc, telemetry);
      return c.json({ error: "upstream request failed", type: "hub_upstream_unreachable" }, 502);
    }
    telemetry.statusCode = upstream.status;
    acc.serviceTier = headerServiceTier(upstream.headers) || acc.serviceTier;

    const outHeaders = new Headers(upstream.headers);
    for (const h of STRIPPED_RESPONSE_HEADERS) outHeaders.delete(h);
    outHeaders.set("x-helm-hub-provider", provider);
    outHeaders.set("x-helm-hub-upstream", telemetry.upstream);
    if (budgetCheck) setBudgetHeaders(outHeaders, budgetCheck.status);

    const vendorType =
      provider === "anthropic" ? "claude" : provider === "gemini" ? "antigravity" : "openai_compatible";
    const knownAccountTokens = ctx.store.listAllAccountIdentityTokens();
    const viewerIsAdmin = isAdmin(c.get("principal"));

    // Admins get 400/404/413/422/request-429 unchanged; members go through the allow-list + second belt.
    if (upstream.status >= 400) {
      const rawErr = await upstream.text().catch(() => "");
      telemetry.ttftMs = Date.now() - telemetry.startedAt;
      ctx.log(`direct proxy ${provider} returned HTTP ${upstream.status}: ${briefVendorError(rawErr)}`);
      logUsage(user, kind, provider, acc, telemetry);
      const retryHdr = upstream.headers.get("retry-after")?.trim();
      const retrySec = retryHdr && /^\d+(?:\.\d+)?$/.test(retryHdr) ? Number(retryHdr) : undefined;
      return buildSafeVendorErrorResponse({
        providerType: vendorType,
        providerLabel: provider,
        upstreamStatus: upstream.status,
        rawBody: rawErr,
        knownAccountTokens,
        viewerIsAdmin,
        retryAfterSec: retrySec,
        headers: outHeaders,
      });
    }

    const contentType = upstream.headers.get("content-type") ?? "";

    if (contentType.includes("text/event-stream") && upstream.body) {
      const stream = meteredStream(upstream.body, acc, {
        finishAnswersMs: ctx.finishAnswersMs,
        hideUsage,
        sanitizeSseEvent: (ev) =>
          sanitizeVendorSseEvent(ev, {
            providerType: vendorType,
            providerLabel: provider,
            knownAccountTokens,
            viewerIsAdmin,
            onAccountError: (brief) => ctx.log(`direct proxy ${provider} stream error redacted: ${brief}`),
          }),
        onFirstByte: () => { telemetry.ttftMs = Date.now() - telemetry.startedAt; },
        onEnd: () => logUsage(user, kind, provider, acc, telemetry),
      });
      outHeaders.set("cache-control", "no-cache");
      outHeaders.set("x-accel-buffering", "no");
      return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
    }

    // Non-streaming: "first byte" is when the upstream's headers arrived.
    telemetry.ttftMs = Date.now() - telemetry.startedAt;
    if (contentType.includes("json")) {
      let text = await upstream.text();
      try {
        accumulateUsage(acc, JSON.parse(text));
      } catch {
        // non-JSON body despite the header
      }
      if (text.includes('"error"')) {
        text = sanitizeVendorErrorJsonPayload(text, {
          providerType: vendorType,
          providerLabel: provider,
          knownAccountTokens,
          viewerIsAdmin,
          onAccountError: (brief) => ctx.log(`direct proxy ${provider} json error redacted: ${brief}`),
        });
      }
      logUsage(user, kind, provider, acc, telemetry);
      return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
    }

    // Anything else (audio, binary): pass through untouched; count the request.
    logUsage(user, kind, provider, acc, telemetry);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
  }

  const signedIn = ctx.auth.requireAuth({ queryParam: "key" });
  for (const vendor of LLM_VENDORS) app.all(`/proxy/llm/${vendor}/*`, signedIn, (c) => forward(c, "llm", vendor));
  for (const vendor of DICTATION_VENDORS) app.all(`/proxy/dictation/${vendor}/*`, signedIn, (c) => forward(c, "dictation", vendor));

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
    const admin = isAdmin(c.get("principal"));
    const since = isoParam(c.req.query("since")) ?? monthStart();
    const { userId } = scopedUser(c);
    const rows = ctx.store.usageSummary(since, userId);
    const totals = ctx.store.usageTotals(since, userId);
    return c.json(redactAccountDetailsForViewer({ since, rows, totals, ...quotaFor(c) }, admin));
  });

  /**
   * Usage analytics for the dashboard: totals, a gap-filled timeseries, hourly points for a
   * local time-of-day chart, and breakdowns by user / model / service tier / upstream.
   * Query: since, until (ISO), bucket (hour|day, auto), tz (minutes east of UTC),
   * userId (admins only), provider, model, kind, serviceTier ("unspecified" = unknown), upstream.
   */
  app.get("/api/usage/analytics", ctx.auth.requireAuth(), (c) => {
    const admin = isAdmin(c.get("principal"));
    const f = parseFilter(c);
    if (Date.parse(f.since) > Date.parse(f.until)) return c.json({ error: "since must be before until" }, 400);
    const bucketParam = c.req.query("bucket");
    const bucket = bucketParam === "hour" || bucketParam === "day" ? bucketParam : undefined;
    const analytics = usageAnalytics(ctx.store.raw, f, {
      bucket,
      tzOffsetMinutes: normalizeTzOffset(c.req.query("tz")),
      userScope: f.scope,
    });
    return c.json(redactAccountDetailsForViewer({ ...analytics, ...quotaFor(c) }, admin));
  });

  /** Individual proxied requests, newest first. Same filters as analytics, plus limit (≤ 200) / offset. */
  app.get("/api/usage/logs", ctx.auth.requireAuth(), (c) => {
    const admin = isAdmin(c.get("principal"));
    const f = parseFilter(c);
    const limit = Math.max(1, intParam(c.req.query("limit"), 50, 200));
    const offset = intParam(c.req.query("offset"), 0);
    return c.json(redactAccountDetailsForViewer(usageLogs(ctx.store.raw, f, limit, offset, { includeAccountId: admin }), admin));
  });

  return app;
}
