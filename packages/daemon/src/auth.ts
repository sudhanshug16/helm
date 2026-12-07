import type { DaemonConfig } from "./config";
import { safeEqual } from "./util/crypto";

export function isLoopbackAddress(ip: string | undefined | null): boolean {
  if (!ip) return false;
  return ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127.");
}

function hostOnly(host: string): string {
  if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1);
  return host.split(":")[0] ?? host;
}

/** Host header names a loopback interface (blocks DNS-rebinding against the no-auth loopback path). */
export function isLoopbackHost(host: string | null): boolean {
  if (!host) return false;
  const h = hostOnly(host.toLowerCase());
  return h === "localhost" || h === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

const LOCAL_ORIGIN = /^(https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]|tauri\.localhost)(:\d+)?|tauri:\/\/localhost)$/i;

/** Browser origins allowed for CORS and WebSocket upgrades. */
export function isAllowedOrigin(origin: string | null, config: Pick<DaemonConfig, "allowedOrigins">, opts: { chromeExtension?: boolean } = {}): boolean {
  if (!origin) return true;
  if (LOCAL_ORIGIN.test(origin)) return true;
  if (opts.chromeExtension && origin.startsWith("chrome-extension://")) return true;
  return config.allowedOrigins.includes(origin);
}

export function bearerOf(req: Request): string | undefined {
  const h = req.headers.get("authorization");
  if (!h) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1];
}

export type Principal = "owner" | "mesh";

/**
 * Owner authentication:
 * - `Authorization: Bearer <ownerToken>` (mobile, remote desktop, MCP clients);
 * - `?token=` on WebSocket upgrades (browsers cannot set headers);
 * - unauthenticated loopback requests from a local Host/Origin (the desktop
 *   app on the same machine), unless `allowLoopbackNoAuth` is off or
 *   `requireBearer` is set (device routes).
 */
export function authenticateOwner(
  req: Request,
  ip: string | undefined,
  config: DaemonConfig,
  opts: { allowQueryToken?: boolean; requireBearer?: boolean } = {},
): boolean {
  const bearer = bearerOf(req);
  if (bearer) return safeEqual(bearer, config.ownerToken);
  if (opts.allowQueryToken) {
    const t = new URL(req.url).searchParams.get("token");
    if (t) return safeEqual(t, config.ownerToken);
  }
  if (opts.requireBearer) return false;
  return (
    config.allowLoopbackNoAuth &&
    isLoopbackAddress(ip) &&
    isLoopbackHost(req.headers.get("host")) &&
    isAllowedOrigin(req.headers.get("origin"), config)
  );
}

/** Mesh peers present the shared mesh token (owner token also accepted). */
export function authenticateMesh(req: Request, config: DaemonConfig): boolean {
  const token = req.headers.get("x-helm-mesh-token") ?? bearerOf(req);
  if (!token) return false;
  return safeEqual(token, config.meshToken) || safeEqual(token, config.ownerToken);
}
