import type { DaemonConfig } from "./config";
import { safeEqual } from "./util/crypto";

export function isLoopbackAddress(ip: string | undefined | null): boolean {
  if (!ip) return false;
  return ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127.");
}

/**
 * Host header names a loopback interface (blocks DNS-rebinding against the no-auth loopback path).
 * `helm.localhost` is one too: browsers resolve `.localhost` themselves and never ask DNS for it.
 */
export function isLoopbackHost(host: string | null): boolean {
  return !!host && /^((?:helm\.)?localhost|\[::1\]|127(?:\.\d{1,3}){3})(:\d{1,5})?$/i.test(host);
}

const LOCAL_ORIGIN = /^(https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]|(?:tauri|helm)\.localhost)(:\d+)?|tauri:\/\/localhost)$/i;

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

/**
 * True when `token` is one of the owner's credentials: this pod's own
 * `ownerToken`, or the shared `meshToken`.
 *
 * Why the mesh token counts as an owner credential: it is the owner's
 * personal 256-bit mesh secret, generated on their first pod and handed only
 * to pods they pair themselves (join code / `helmd join`), so every holder is
 * already an owner-controlled machine that can sync the full op log. Accepting
 * it here lets a paired machine's Desktop act as a thin client for any paired
 * remote pod (e.g. the laptop's app talking to `jalebi` after the laptop's own
 * helmd stops) without copying each pod's separate `ownerToken` around.
 * Both comparisons are constant-time.
 */
export function isOwnerToken(token: string, config: Pick<DaemonConfig, "ownerToken" | "meshToken">): boolean {
  const owner = safeEqual(token, config.ownerToken);
  const mesh = !!config.meshToken && safeEqual(token, config.meshToken);
  return owner || mesh;
}

/**
 * Owner authentication:
 * - `Authorization: Bearer <ownerToken | meshToken>` (mobile, remote desktop, MCP clients);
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
  if (bearer) return isOwnerToken(bearer, config);
  if (opts.allowQueryToken) {
    const t = new URL(req.url).searchParams.get("token");
    if (t) return isOwnerToken(t, config);
  }
  if (opts.requireBearer) return false;
  const origin = req.headers.get("origin");
  return (
    config.allowLoopbackNoAuth &&
    isLoopbackAddress(ip) &&
    isLoopbackHost(req.headers.get("host")) &&
    (!origin || LOCAL_ORIGIN.test(origin))
  );
}

/** Mesh peers present the shared mesh token (owner token also accepted). */
export function authenticateMesh(req: Request, config: DaemonConfig): boolean {
  const token = req.headers.get("x-helm-mesh-token") ?? bearerOf(req);
  if (!token) return false;
  return safeEqual(token, config.meshToken) || safeEqual(token, config.ownerToken);
}
