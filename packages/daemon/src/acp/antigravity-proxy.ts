/**
 * Loopback-only, per-process Gemini API proxy for `agy acp` (Antigravity CLI).
 *
 * `agy` has no setting to hide `GEMINI_API_KEY` from shell commands the agent executes, so `helmd`
 * never puts the computer's Helm Hub key into `agy`'s environment. Instead, each `agy` launch gets
 * its own 32-byte in-memory token and a loopback URL on `helmd`. This proxy verifies the token in
 * constant time, restricts callers to loopback and the exact Gemini API calls `agy` needs, and
 * forwards to the Hub's Antigravity provider with the real Hub key — streaming both ways and
 * propagating cancellation and idle/body limits.
 */
import { bearerOf, isLoopbackAddress, isOwnHelmdHost } from "../auth";
import { DEFAULT_MAX_BODY_BYTES } from "../util/body-limit";
import { randomToken, safeEqual } from "../util/crypto";
import { errorMessage, type Logger } from "../util/log";

export const ANTIGRAVITY_PROXY_PREFIX = "/api/internal/antigravity-proxy";
/** As long as the Hub keeps a silent answer open: a model may think for minutes before its first word. Starts again with every piece that arrives. */
export const ANTIGRAVITY_PROXY_IDLE_MS = 255_000;
export const ANTIGRAVITY_PROXY_MAX_BODY_BYTES = DEFAULT_MAX_BODY_BYTES;

const MODELS_LIST_RE = /^(?:\/v1beta|\/v1)?\/models$/;
const MODEL_ACTION_RE = /^(?:\/v1beta|\/v1)?\/models\/([A-Za-z0-9._-]{1,128}):(generateContent|streamGenerateContent|countTokens)$/;
const FORBIDDEN_RAW_PATH_RE = /%2f|%5c|%00|\.\.|\/\/|\\|[\x00-\x1f\x7f]/i;

const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "retry-after",
  "x-should-retry",
  "x-request-id",
] as const;

export interface AntigravityProxyGrant {
  token: string;
  baseUrl: string;
  revoke: () => void;
}

export interface AntigravityHubProxyOptions {
  /** Base loopback URL of this proxy (e.g. `http://127.0.0.1:4242/api/internal/antigravity-proxy`). */
  baseUrl: () => string;
  /** Exact bound ports of this helmd listener (defaults to the port in `baseUrl()`). */
  ownPorts?: () => readonly number[];
  fetch?: typeof fetch;
  idleTimeoutMs?: number;
  maxBodyBytes?: number;
  /** Optional live check that the Hub key is still active (e.g. company not left, key not deleted/rotated). */
  isHubKeyValid?: (upstreamApiKey: string) => boolean;
  logger?: Pick<Logger, "debug" | "warn">;
}

interface StoredGrant {
  token: string;
  upstreamUrl: string;
  upstreamApiKey: string;
  controllers: Set<AbortController>;
  revoked: boolean;
}

function rawPathname(url: string): string {
  const schemeEnd = url.indexOf("://");
  const pathStart = schemeEnd >= 0 ? url.indexOf("/", schemeEnd + 3) : url.indexOf("/");
  if (pathStart < 0) return "/";
  const q = url.indexOf("?", pathStart);
  const h = url.indexOf("#", pathStart);
  const end = Math.min(q < 0 ? url.length : q, h < 0 ? url.length : h);
  return url.slice(pathStart, end);
}

function validateGeminiTarget(
  method: string,
  rawPath: string,
  searchParams: URLSearchParams,
): { ok: true; subpath: string; query: string } | { ok: false; status: 400 | 403 | 405; error: string } {
  if (!rawPath.startsWith(`${ANTIGRAVITY_PROXY_PREFIX}/`) || FORBIDDEN_RAW_PATH_RE.test(rawPath)) {
    return { ok: false, status: 403, error: "path not allowed" };
  }
  const subpath = rawPath.slice(ANTIGRAVITY_PROXY_PREFIX.length);
  const isModelsList = MODELS_LIST_RE.test(subpath);
  const actionMatch = MODEL_ACTION_RE.exec(subpath);
  const isAction = !!actionMatch && actionMatch[1] !== ".";

  if (!isModelsList && !isAction) {
    return { ok: false, status: 403, error: "path not allowed" };
  }
  if (method !== "GET" && method !== "POST") {
    return { ok: false, status: 405, error: "method not allowed" };
  }
  if (isModelsList && method !== "GET") {
    return { ok: false, status: 405, error: "method not allowed" };
  }
  if (isAction && method !== "POST") {
    return { ok: false, status: 405, error: "method not allowed" };
  }

  // Reconstruct the upstream query string from allowlisted Gemini parameters only (never forwarding `key`).
  const out = new URLSearchParams();
  for (const [k, v] of searchParams.entries()) {
    if (k === "key") continue;
    if (k === "alt") {
      if (v !== "sse" && v !== "json") return { ok: false, status: 400, error: "invalid alt parameter" };
      out.set("alt", v);
      continue;
    }
    if (isModelsList && (k === "pageSize" || k === "pageToken")) {
      out.set(k, v);
      continue;
    }
    return { ok: false, status: 400, error: "query parameter not allowed" };
  }
  const qs = out.toString();
  return { ok: true, subpath, query: qs ? `?${qs}` : "" };
}

export class AntigravityHubProxy {
  private readonly grants = new Set<StoredGrant>();
  private readonly fetchImpl: typeof fetch;
  private readonly idleTimeoutMs: number;
  private readonly maxBodyBytes: number;

  constructor(private readonly opts: AntigravityHubProxyOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.idleTimeoutMs = opts.idleTimeoutMs ?? ANTIGRAVITY_PROXY_IDLE_MS;
    this.maxBodyBytes = opts.maxBodyBytes ?? ANTIGRAVITY_PROXY_MAX_BODY_BYTES;
  }

  /** Mint a 32-byte in-memory token bound to one `agy` process launch. */
  issue(upstreamUrl: string, upstreamApiKey: string): AntigravityProxyGrant {
    const grant: StoredGrant = {
      token: randomToken(32),
      upstreamUrl: upstreamUrl.replace(/\/+$/, ""),
      upstreamApiKey,
      controllers: new Set(),
      revoked: false,
    };
    this.grants.add(grant);
    return {
      token: grant.token,
      baseUrl: this.opts.baseUrl().replace(/\/+$/, ""),
      revoke: () => this.revokeGrant(grant),
    };
  }

  /** Number of currently active launch grants (diagnostics / tests). */
  activeCount(): number {
    return this.grants.size;
  }

  /** Revoke every active grant and abort all in-flight upstream requests. */
  revokeAll(): void {
    for (const grant of [...this.grants]) this.revokeGrant(grant);
  }

  /** Revoke every grant whose Hub key does not match `currentHubKey` (or all if `undefined`). */
  revokeExceptKey(currentHubKey: string | undefined): void {
    for (const grant of [...this.grants]) {
      if (!currentHubKey || !safeEqual(grant.upstreamApiKey, currentHubKey)) {
        this.revokeGrant(grant);
      }
    }
  }

  private revokeGrant(grant: StoredGrant): void {
    if (grant.revoked) return;
    grant.revoked = true;
    this.grants.delete(grant);
    for (const ac of grant.controllers) {
      try {
        ac.abort(new Error("Antigravity Hub proxy grant revoked"));
      } catch {
        // already aborted
      }
    }
    grant.controllers.clear();
  }

  private matchToken(presented: string | undefined): StoredGrant | undefined {
    if (!presented) return undefined;
    let matched: StoredGrant | undefined;
    for (const grant of this.grants) {
      if (safeEqual(presented, grant.token) && !grant.revoked) {
        matched = grant;
      }
    }
    return matched;
  }

  private allowedPorts(): readonly number[] {
    if (this.opts.ownPorts) return this.opts.ownPorts();
    try {
      const u = new URL(this.opts.baseUrl());
      const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
      return Number.isFinite(port) && port > 0 ? [port] : [];
    } catch {
      return [];
    }
  }

  async handle(req: Request, ip: string | undefined, opts: { onActivity?: () => void } = {}): Promise<Response> {
    // Strictly loopback: peer TCP address, exact own loopback Host+port, no browser Origin/Cookie/Sec-Fetch-Site (other than absent or "none"), no proxy forwarding headers.
    const secFetchSite = req.headers.get("sec-fetch-site");
    const badFetchSite = secFetchSite !== null && secFetchSite.trim().toLowerCase() !== "none";
    if (
      !isLoopbackAddress(ip)
      || !isOwnHelmdHost(req.headers.get("host"), this.allowedPorts())
      || badFetchSite
      || req.headers.has("origin")
      || req.headers.has("cookie")
      || req.headers.has("x-forwarded-for")
      || req.headers.has("forwarded")
    ) {
      return Response.json({ error: "loopback only" }, { status: 403 });
    }

    const url = new URL(req.url);
    const presented = req.headers.get("x-goog-api-key") ?? bearerOf(req) ?? url.searchParams.get("key") ?? undefined;
    const grant = this.matchToken(presented);
    if (!grant) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (this.opts.isHubKeyValid && !this.opts.isHubKeyValid(grant.upstreamApiKey)) {
      this.revokeGrant(grant);
      return Response.json({ error: "Hub key no longer active" }, { status: 401 });
    }

    const method = req.method.toUpperCase();
    const target = validateGeminiTarget(method, rawPathname(req.url), url.searchParams);
    if (!target.ok) {
      return Response.json({ error: target.error }, { status: target.status });
    }

    // Enforce body limit on declared length up front, and stream-count chunked bodies while forwarding.
    let requestBody: ReadableStream<Uint8Array> | undefined;
    let bodyTooLarge = false;
    if (method === "POST" && req.body) {
      const declared = req.headers.has("transfer-encoding") ? undefined : req.headers.get("content-length");
      if (declared !== null && declared !== undefined) {
        const bytes = Number(declared);
        if (!Number.isFinite(bytes) || bytes < 0) return Response.json({ error: "invalid content-length" }, { status: 400 });
        if (bytes > this.maxBodyBytes) {
          return Response.json({ error: `request body too large (max ${Math.floor(this.maxBodyBytes / (1024 * 1024))} MB)` }, { status: 413 });
        }
      }
    }

    const upstreamAbort = new AbortController();
    grant.controllers.add(upstreamAbort);

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const resetIdle = () => {
      opts.onActivity?.();
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        upstreamAbort.abort(new Error("upstream idle timeout"));
      }, this.idleTimeoutMs);
      (idleTimer as { unref?: () => void }).unref?.();
    };

    const onDownstreamAbort = () => upstreamAbort.abort(req.signal.reason ?? new Error("client disconnected"));
    if (req.signal.aborted) {
      onDownstreamAbort();
    } else {
      req.signal.addEventListener("abort", onDownstreamAbort, { once: true });
    }

    const cleanup = () => {
      clearTimeout(idleTimer);
      idleTimer = undefined;
      req.signal.removeEventListener("abort", onDownstreamAbort);
      grant.controllers.delete(upstreamAbort);
    };

    if (method === "POST" && req.body) {
      let received = 0;
      const maxBytes = this.maxBodyBytes;
      requestBody = req.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > maxBytes) {
            bodyTooLarge = true;
            const err = new Error("request body too large");
            upstreamAbort.abort(err);
            controller.error(err);
            return;
          }
          resetIdle();
          controller.enqueue(chunk);
        },
      }));
    }

    const headers = new Headers();
    headers.set("x-goog-api-key", grant.upstreamApiKey);
    for (const name of ["content-type", "accept", "user-agent"] as const) {
      const value = req.headers.get(name);
      if (value) headers.set(name, value);
    }

    const upstreamUrl = `${grant.upstreamUrl}${target.subpath}${target.query}`;
    resetIdle();

    let upstreamRes: Response;
    try {
      upstreamRes = await this.fetchImpl(upstreamUrl, {
        method,
        headers,
        ...(requestBody ? { body: requestBody, duplex: "half" } : {}),
        signal: upstreamAbort.signal,
        redirect: "manual",
      } as RequestInit);
    } catch (e) {
      cleanup();
      if (bodyTooLarge) {
        return Response.json({ error: `request body too large (max ${Math.floor(this.maxBodyBytes / (1024 * 1024))} MB)` }, { status: 413 });
      }
      if (timedOut) {
        return Response.json({ error: "Hub upstream timed out" }, { status: 504 });
      }
      if (grant.revoked) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (req.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      this.opts.logger?.debug("antigravity loopback proxy upstream failed", { area: "harness", error: errorMessage(e) });
      return Response.json({ error: "Hub upstream request failed" }, { status: 502 });
    }

    const outHeaders = new Headers();
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstreamRes.headers.get(name);
      if (value) outHeaders.set(name, value);
    }
    if ((outHeaders.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
      outHeaders.set("cache-control", "no-cache");
    }

    if (!upstreamRes.body) {
      cleanup();
      return new Response(null, { status: upstreamRes.status, statusText: upstreamRes.statusText, headers: outHeaders });
    }

    resetIdle();
    const reader = upstreamRes.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanup();
            controller.close();
            return;
          }
          resetIdle();
          controller.enqueue(value);
        } catch (e) {
          cleanup();
          controller.error(e);
        }
      },
      async cancel(reason) {
        upstreamAbort.abort(reason ?? new Error("downstream stream cancelled"));
        cleanup();
        try {
          await reader.cancel(reason);
        } catch {
          // already cancelled
        }
      },
    });

    return new Response(stream, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: outHeaders,
    });
  }
}
