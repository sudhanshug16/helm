import type { DaemonSystemMethod, RpcMethod } from "@helm/protocol";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { isLoopbackAddress, isLoopbackHost } from "../auth";

const gzipAsync = promisify(gzip);

/** Replies that fit in one network packet gain nothing. */
export const MIN_GZIP_BYTES = 1400;

/**
 * Replies worth compressing: the large lists and pages clients load.
 *
 * This is an allowlist on purpose. Compressed size leaks a little about content (BREACH), so replies whose
 * job is to carry a credential or connection settings (`mesh.join_info`, `browser.pairing`, `mcp.*`,
 * `connectors.*`, `hub.*`, `secrets.*`, `debug.*`, `tools.call`, …) are never compressed, and neither is a
 * method added later until someone decides it is safe.
 */
const COMPRESSIBLE: ReadonlySet<string> = new Set<RpcMethod | DaemonSystemMethod>([
  "tasks.list", "tasks.get", "threads.list", "threads.messages", "threads.message", "threads.search",
  "runs.list", "agents.list", "projects.list", "skills.list", "skills.get", "activity.list",
  "memory.blocks.list", "memory.episodes.list", "memory.episodes.get", "memory.facts.list", "memory.facts.history",
  "memory.matters.list", "memory.matters.get", "memory.matters.search", "memory.search",
  "studio.list", "studio.get", "studio.history", "studio.live.page",
]);

/** Headers a reverse proxy adds (`tailscale serve`, cloudflared, ngrok, Caddy): the real client is elsewhere. */
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "via"];

/**
 * Whether the reply stays on this machine, where compressing only costs time.
 * `ownIp` is the pod's own Tailscale address: a local app using that URL connects from it.
 */
export function isLocalCaller(headers: Headers, ip: string | undefined, ownIp?: string): boolean {
  if (ip && ip === ownIp) return true;
  return isLoopbackAddress(ip) && isLoopbackHost(headers.get("host")) && !PROXY_HEADERS.some((name) => headers.has(name));
}

/** True when `Accept-Encoding` lists gzip without refusing it (`q=0`). */
export function acceptsGzip(header: string | null): boolean {
  return (header ?? "").split(",").some((part) => {
    const [coding, ...params] = part.split(";").map((s) => s.trim().toLowerCase());
    return (coding === "gzip" || coding === "x-gzip") && !params.some((p) => /^q\s*=\s*0(\.0*)?$/.test(p));
  });
}

export const isCompressible = (method: unknown): boolean => typeof method === "string" && COMPRESSIBLE.has(method);

/**
 * JSON reply for a remote caller of a compressible method. gzip runs on a worker thread, so a large reply
 * does not hold up streaming. Level 3 is within 4% of level 6 on typical replies for about 70% of the CPU;
 * level 1 leaves tool output about 50% larger.
 */
export async function gzipJson(body: unknown, status: number, acceptEncoding: string | null): Promise<Response> {
  const text = JSON.stringify(body);
  const headers = new Headers({ "content-type": "application/json" });
  if (text.length < MIN_GZIP_BYTES) return new Response(text, { status, headers });
  headers.set("vary", "accept-encoding");
  if (!acceptsGzip(acceptEncoding)) return new Response(text, { status, headers });
  const raw = Buffer.from(text);
  const packed = await gzipAsync(raw, { level: 3 }).catch(() => undefined);
  if (!packed || packed.length >= raw.length) return new Response(raw, { status, headers });
  headers.set("content-encoding", "gzip");
  return new Response(packed, { status, headers });
}
