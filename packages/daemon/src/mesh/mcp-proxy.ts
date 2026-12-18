import { z } from "zod";
import type { PodNode } from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";

/**
 * Mesh peer loopback relay for remote HTTP MCP servers.
 *
 * T3 Code (and many other local MCP servers) bind `127.0.0.1` only. When this
 * pod's direct request to `http://<peer-host>:<port>/…` is refused, and a paired
 * Helm pod runs on that host, the request is relayed over the authenticated
 * mesh to that pod's `127.0.0.1:<port>`, keeping the original `Host` header so
 * OAuth tokens / resource audiences issued for the remote URL keep working.
 */

export const MESH_MCP_PROXY_PATH = "/api/mesh/mcp/proxy";

const noCrLf = (v: string) => !/[\r\n]/.test(v);

export const MeshMcpProxyRequest = z.object({
  method: z.enum(["GET", "POST", "DELETE"]),
  port: z.number().int().min(1024).max(65535),
  path: z.string().min(1).max(4096)
    .refine((p) => p.startsWith("/"), "path must start with /")
    .refine(noCrLf, "path must not contain CR/LF")
    .refine((p) => !p.includes(".."), "path must not contain .."),
  headers: z.record(z.string(), z.string()).default({}),
  hostHeader: z.string().min(1).max(255).refine(noCrLf, "hostHeader must not contain CR/LF").optional(),
  body: z.string().max(8 * 1024 * 1024).optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
});
export type MeshMcpProxyRequest = z.infer<typeof MeshMcpProxyRequest>;

export interface MeshMcpProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** Thrown for a request the relay refuses (maps to HTTP 400). */
export class MeshMcpProxyRejected extends Error {}

const FORWARD_REQUEST_HEADERS = ["content-type", "accept", "authorization", "mcp-session-id", "mcp-protocol-version", "last-event-id", "user-agent"] as const;
const FORWARD_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "www-authenticate", "cache-control", "location"] as const;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function pickHeaders(source: Record<string, string> | Headers, allow: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const get = (name: string): string | undefined => {
    if (source instanceof Headers) return source.get(name) ?? undefined;
    for (const [k, v] of Object.entries(source)) if (k.toLowerCase() === name) return v;
    return undefined;
  };
  for (const name of allow) {
    const value = get(name);
    if (value !== undefined && noCrLf(value)) out[name] = value;
  }
  return out;
}

async function readCapped(res: Response, cap: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`MCP response exceeds ${cap} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Server side of `POST /api/mesh/mcp/proxy`: performs the request against this
 * pod's own `127.0.0.1:<port>` only (never helmd's own listeners).
 */
export async function handleMeshMcpProxy(
  rawBody: unknown,
  opts: { ownPorts: readonly number[]; fetchImpl?: typeof fetch; logger?: Logger },
): Promise<MeshMcpProxyResponse> {
  const parsed = MeshMcpProxyRequest.safeParse(rawBody);
  if (!parsed.success) throw new MeshMcpProxyRejected(parsed.error.issues.map((i) => i.message).join("; "));
  const req = parsed.data;
  if (opts.ownPorts.includes(req.port)) throw new MeshMcpProxyRejected("refusing to proxy to helmd's own port");
  const headers = pickHeaders(req.headers, FORWARD_REQUEST_HEADERS);
  if (req.hostHeader) headers.host = req.hostHeader;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const res = await fetchImpl(`http://127.0.0.1:${req.port}${req.path}`, {
    method: req.method,
    headers,
    ...(req.body !== undefined && req.method !== "GET" ? { body: req.body } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  const body = await readCapped(res, MAX_RESPONSE_BYTES);
  opts.logger?.debug("mesh mcp proxy request served", { area: "mesh", port: req.port, method: req.method, status: res.status });
  return { status: res.status, headers: pickHeaders(res.headers, FORWARD_RESPONSE_HEADERS), body };
}

/* ------------------------------ peer matching ------------------------------ */

/** The slice of a mesh peer state the matcher needs. */
export interface MeshPeerLike {
  baseUrl: string;
  podId?: string;
  podName?: string;
  lastOkAt?: string;
  failures?: number;
}

export interface MeshPeerMatch {
  podId: string;
  podName: string;
  baseUrl: string;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0"]);

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}
const stripLocal = (name: string) => normalizeHost(name).replace(/\.local$/, "");
const firstLabel = (name: string) => stripLocal(name).split(".")[0] ?? "";
const urlHost = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return undefined;
  }
};

/**
 * Find the paired, reachable Helm pod that runs on `hostname` (by Tailscale IP,
 * peer URL host, pod name, or first DNS label: `jalebi.tailnet.ts.net` → pod `jalebi`).
 */
export function matchMeshPeerForHost(
  hostname: string,
  pods: readonly Pick<PodNode, "id" | "name" | "tailscaleIp" | "baseUrl" | "status">[],
  peers: readonly MeshPeerLike[],
  selfPodId: string,
): MeshPeerMatch | undefined {
  const host = normalizeHost(hostname);
  if (!host || LOOPBACK.has(host) || host.startsWith("127.")) return undefined;
  type Candidate = { podId: string; podName: string; tailscaleIp?: string; peerUrl?: string; podUrl?: string };
  const candidates: Candidate[] = [];
  const reachable = (p: MeshPeerLike) => !!p.lastOkAt || !p.failures;
  for (const peer of peers) {
    if (!reachable(peer) || peer.podId === selfPodId) continue;
    const pod = peer.podId ? pods.find((p) => p.id === peer.podId) : undefined;
    if (pod?.status === "offline") continue;
    const podName = pod?.name ?? peer.podName;
    const podId = pod?.id ?? peer.podId;
    if (!podId || !podName) continue;
    candidates.push({ podId, podName, tailscaleIp: pod?.tailscaleIp, peerUrl: peer.baseUrl, podUrl: pod?.baseUrl });
  }
  const ip = (c: Candidate) => c.tailscaleIp ? normalizeHost(c.tailscaleIp) : undefined;
  const label = firstLabel(host);
  const found =
    candidates.find((c) => ip(c) === host || urlHost(c.peerUrl) === host || urlHost(c.podUrl) === host)
    ?? candidates.find((c) => c.podName.toLowerCase() === host || stripLocal(c.podName) === stripLocal(host))
    ?? (label && !/^\d+$/.test(label) ? candidates.find((c) => firstLabel(c.podName) === label) : undefined);
  if (!found) return undefined;
  const baseUrl = found.peerUrl ?? found.podUrl ?? `http://${found.tailscaleIp}:4242`;
  return { podId: found.podId, podName: found.podName, baseUrl };
}

/* ---------------------------- error classifying ---------------------------- */

const CONNECTION_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ConnectionRefused", "ConnectionClosed", "FailedToOpenSocket"]);
const CONNECTION_TEXT = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ConnectionRefused|FailedToOpenSocket|Unable to connect|fetch failed|connection refused|socket connection was closed|getaddrinfo/i;

/** True for a refused / unreachable / DNS / reset connection, false for an abort or an HTTP status error. */
export function isMcpConnectionError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error || (typeof current === "object" && current !== null)) {
      const e = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
      if (e.name === "AbortError") return false;
      if (typeof e.code === "string" && CONNECTION_CODES.has(e.code)) return true;
      if (typeof e.message === "string") {
        if (/\bMCP HTTP \d{3}\b/.test(e.message)) return false;
        if (CONNECTION_TEXT.test(e.message)) return true;
      }
      current = e.cause;
    } else if (typeof current === "string") {
      return CONNECTION_TEXT.test(current) && !/\bMCP HTTP \d{3}\b/.test(current);
    } else {
      return false;
    }
  }
  return false;
}

/* ------------------------------ client wrapper ----------------------------- */

export interface MeshMcpPeerAccess {
  selfPodId: string;
  pods: readonly Pick<PodNode, "id" | "name" | "tailscaleIp" | "baseUrl" | "status">[];
  peers: readonly MeshPeerLike[];
  postToPeer(baseUrl: string, path: string, body: unknown, timeoutMs?: number): Promise<Response>;
}

function normalizeInitHeaders(headers: RequestInit["headers"]): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers.map(([k, v]) => [k, v] as [string, string]));
  return { ...(headers as Record<string, string>) };
}

/** A relayable target: plain `http://` to a non-loopback host with an explicit, unprivileged port. */
function relayTarget(url: string): URL | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" || !u.port) return undefined;
  const port = Number(u.port);
  if (port < 1024 || port > 65535) return undefined;
  const host = normalizeHost(u.hostname);
  if (LOOPBACK.has(host) || host.startsWith("127.")) return undefined;
  return u;
}

/**
 * Wrap `baseFetch` for MCP / MCP-OAuth traffic: when a remote `http://host:port`
 * request fails to connect and a paired Helm pod runs on that host, relay it via
 * that pod's loopback. Remembers the working relay per host for `cacheTtlMs`.
 */
export function createMeshAwareMcpFetch(opts: {
  baseFetch: typeof fetch;
  getPeers: () => MeshMcpPeerAccess | undefined;
  logger?: Logger;
  cacheTtlMs?: number;
  now?: () => number;
}): { fetch: typeof fetch; relayPeerFor: (url: string) => string | undefined } {
  const ttl = opts.cacheTtlMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { peer: MeshPeerMatch; expiresAt: number }>();

  const cached = (host: string) => {
    const hit = cache.get(host);
    if (hit && hit.expiresAt > now()) return hit;
    if (hit) cache.delete(host);
    return undefined;
  };

  const relay = async (peer: MeshPeerMatch, access: MeshMcpPeerAccess, u: URL, method: string, headers: Record<string, string>, body: string | undefined): Promise<Response> => {
    const payload: MeshMcpProxyRequest = {
      method: method as MeshMcpProxyRequest["method"],
      port: Number(u.port),
      path: `${u.pathname}${u.search}`,
      headers,
      hostHeader: u.host,
      ...(body !== undefined ? { body } : {}),
      timeoutMs: 60_000,
    };
    const res = await access.postToPeer(peer.baseUrl, MESH_MCP_PROXY_PATH, payload, 65_000);
    const text = await res.text();
    if (!res.ok) throw new Error(`mesh MCP relay via ${peer.podName} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    const proxied = JSON.parse(text) as MeshMcpProxyResponse;
    // A null-body status (204/304) can't carry a body in a Response.
    const nullBody = proxied.status === 204 || proxied.status === 304 || proxied.status === 205;
    return new Response(nullBody ? null : proxied.body, { status: proxied.status, headers: proxied.headers });
  };

  const meshFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = relayTarget(url);
    if (!u) return opts.baseFetch(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const relayable = (method === "GET" || method === "POST" || method === "DELETE")
      && (init?.body === undefined || init.body === null || typeof init.body === "string")
      && !(input instanceof Request && !init);
    if (!relayable) return opts.baseFetch(input, init);
    const headers = normalizeInitHeaders(init?.headers);
    const body = typeof init?.body === "string" ? init.body : undefined;
    const host = u.host;

    const hit = cached(host);
    if (hit) {
      const access = opts.getPeers();
      if (access) {
        try {
          return await relay(hit.peer, access, u, method, headers, body);
        } catch (error) {
          cache.delete(host);
          opts.logger?.warn("mcp mesh relay failed; retrying direct", { area: "mcp", host, peer: hit.peer.podName, error: errorMessage(error) });
        }
      }
    }

    try {
      return await opts.baseFetch(input, init);
    } catch (error) {
      if (!isMcpConnectionError(error) || init?.signal?.aborted) throw error;
      const access = opts.getPeers();
      if (!access) throw error;
      const peer = matchMeshPeerForHost(u.hostname, access.pods, access.peers, access.selfPodId);
      if (!peer) throw error;
      let res: Response;
      try {
        res = await relay(peer, access, u, method, headers, body);
      } catch (relayError) {
        opts.logger?.warn("mcp mesh relay failed", { area: "mcp", host, peer: peer.podName, error: errorMessage(relayError) });
        throw error;
      }
      cache.set(host, { peer, expiresAt: now() + ttl });
      opts.logger?.info("mcp request relayed via mesh peer loopback", { area: "mcp", host, peer: peer.podName, method, status: res.status });
      return res;
    }
  }) as typeof fetch;

  const relayPeerFor = (url: string): string | undefined => {
    const u = relayTarget(url);
    return u ? cached(u.host)?.peer.podName : undefined;
  };

  return { fetch: meshFetch, relayPeerFor };
}
