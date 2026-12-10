import type { HubUsageKind } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { isAdmin, requireUser, type HubEnv } from "../auth";
import { monthStart, type HubUser } from "../db";
import { delegatesToCliProxy, type HubContext, type ProxyProvider } from "../context";
import { estimateCostUsd } from "../pricing";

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
const STRIPPED_RESPONSE_HEADERS = ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie"];

// ---------------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------------

export interface UsageAccumulator {
  model: string;
  inputTokens: number;
  outputTokens: number;
  audioSeconds: number;
  reportedCostUsd: number | undefined;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * Fold one provider JSON object (a full response or one SSE chunk) into the
 * accumulator. Token counts take the max seen, which is right for every
 * provider's cumulative streaming usage (Anthropic `message_delta`, Gemini
 * per-chunk `usageMetadata`, OpenAI's final `usage` chunk).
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

  for (const usage of [obj(o.usage), obj(message?.usage), obj(response?.usage), obj(obj(o.x_groq)?.usage)]) {
    if (!usage) continue;
    const input = num(usage.input_tokens) ?? num(usage.prompt_tokens);
    const output = num(usage.output_tokens) ?? num(usage.completion_tokens);
    if (input !== undefined) {
      const cached = (num(usage.cache_read_input_tokens) ?? 0) + (num(usage.cache_creation_input_tokens) ?? 0);
      acc.inputTokens = Math.max(acc.inputTokens, input + cached);
    }
    if (output !== undefined) acc.outputTokens = Math.max(acc.outputTokens, output);
    const cost = num(usage.cost);
    if (cost !== undefined) acc.reportedCostUsd = Math.max(acc.reportedCostUsd ?? 0, cost);
  }
  const gem = obj(o.usageMetadata);
  if (gem) {
    const input = num(gem.promptTokenCount);
    const output = (num(gem.candidatesTokenCount) ?? 0) + (num(gem.thoughtsTokenCount) ?? 0);
    if (input !== undefined) acc.inputTokens = Math.max(acc.inputTokens, input);
    acc.outputTokens = Math.max(acc.outputTokens, output);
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
// Request model detection
// ---------------------------------------------------------------------------

async function detectRequestModel(provider: ProxyProvider, path: string, req: Request, body: ArrayBuffer | null): Promise<string> {
  const gemini = /models\/([^/:]+)/.exec(path);
  if (provider === "gemini" && gemini?.[1]) return decodeURIComponent(gemini[1]);
  if (!body || body.byteLength === 0) return "";
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("json")) {
    try {
      const parsed = obj(JSON.parse(new TextDecoder().decode(body)));
      return typeof parsed?.model === "string" ? parsed.model : "";
    } catch {
      return "";
    }
  }
  if (contentType.includes("multipart/form-data")) {
    try {
      const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
      const model = form.get("model");
      return typeof model === "string" ? model : "";
    } catch {
      return "";
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function proxyRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  const logUsage = (user: HubUser, kind: HubUsageKind, provider: ProxyProvider, acc: UsageAccumulator) => {
    try {
      ctx.store.logUsage({
        userId: user.id,
        kind,
        provider,
        model: acc.model,
        inputTokens: Math.round(acc.inputTokens),
        outputTokens: Math.round(acc.outputTokens),
        audioSeconds: acc.audioSeconds,
        estimatedCostUsd: estimateCostUsd({ provider, ...acc }),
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
    const acc: UsageAccumulator = {
      model: await detectRequestModel(provider, rest, req, body),
      inputTokens: 0,
      outputTokens: 0,
      audioSeconds: 0,
      reportedCostUsd: undefined,
    };

    let upstream: Response;
    try {
      upstream = await ctx.fetch(new Request(target, { method: req.method, headers, body, redirect: "manual" }));
    } catch (err) {
      const where = viaCliProxy ? "CLIProxyAPI" : "upstream";
      ctx.log(`${where} request for ${kind}/${provider} failed: ${err instanceof Error ? err.message : String(err)}`);
      return c.json({ error: `${where} request failed`, type: "hub_upstream_unreachable" }, 502);
    }

    const outHeaders = new Headers(upstream.headers);
    for (const h of STRIPPED_RESPONSE_HEADERS) outHeaders.delete(h);
    outHeaders.set("x-helm-hub-provider", provider);
    outHeaders.set("x-helm-hub-upstream", viaCliProxy ? "cliproxyapi" : "direct");
    const contentType = upstream.headers.get("content-type") ?? "";

    if (contentType.includes("text/event-stream") && upstream.body) {
      const decoder = new TextDecoder();
      const tap = sseUsageTap((v) => accumulateUsage(acc, v));
      let logged = false;
      const finish = () => {
        if (logged) return;
        logged = true;
        tap.end();
        logUsage(user, kind, provider, acc);
      };
      const stream = upstream.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            controller.enqueue(chunk);
            tap.push(decoder.decode(chunk, { stream: true }));
          },
          flush() {
            tap.push(decoder.decode());
            finish();
          },
        }),
      );
      outHeaders.set("cache-control", "no-cache");
      outHeaders.set("x-accel-buffering", "no");
      return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
    }

    if (contentType.includes("json")) {
      const text = await upstream.text();
      try {
        accumulateUsage(acc, JSON.parse(text));
      } catch {
        // non-JSON body despite the header
      }
      logUsage(user, kind, provider, acc);
      return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
    }

    // Anything else (audio, binary): pass through untouched; count the request.
    logUsage(user, kind, provider, acc);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
  }

  for (const kind of ["llm", "dictation"] as const) {
    for (const provider of ROUTES[kind]) {
      app.all(`/proxy/${kind}/${provider}/*`, ctx.auth.requireAuth({ queryParam: "key" }), (c) => forward(c, kind, provider));
    }
  }

  /** Usage report: the caller's own rows, or all users for admins (`?userId=` to filter). */
  app.get("/api/usage", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const sinceParam = c.req.query("since");
    const since = sinceParam && !Number.isNaN(Date.parse(sinceParam)) ? new Date(sinceParam).toISOString() : monthStart();
    let userId: string | undefined;
    if (isAdmin(principal)) userId = c.req.query("userId") || undefined;
    else if (principal.kind === "user") userId = principal.user.id;
    const rows = ctx.store.usageSummary(since, userId);
    const totals = ctx.store.usageTotals(since, userId);
    const self = principal.kind === "user" ? principal.user : null;
    return c.json({
      since,
      rows,
      totals,
      ...(self
        ? {
            quota: {
              monthlyTokenLimit: self.monthlyTokenLimit,
              usedThisMonth: ctx.store.tokensUsedSince(self.id, monthStart()),
            },
          }
        : {}),
    });
  });

  return app;
}
