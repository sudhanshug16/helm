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

const OWN_LOOPBACK_HOSTS = new Set(["helm.localhost", "localhost", "127.0.0.1", "[::1]"]);

function parseHttpPort(u: URL): number {
  if (u.port) return Number(u.port);
  return u.protocol === "https:" ? 443 : 80;
}

/**
 * True ONLY when `host` names this helmd's own loopback hostname (`helm.localhost`, `localhost`,
 * `127.0.0.1`, or `[::1]`) on one of the exact ports this helmd is listening on.
 */
export function isOwnHelmdHost(host: string | null, ownPorts: readonly number[]): boolean {
  if (!host || ownPorts.length === 0) return false;
  try {
    const u = new URL(`http://${host}`);
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return false;
    if (!OWN_LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return false;
    return ownPorts.includes(parseHttpPort(u));
  } catch {
    return false;
  }
}

/**
 * True ONLY when `origin` is helmd's own served web origin: exact scheme (`http:`),
 * own loopback hostname (`helm.localhost`, `localhost`, `127.0.0.1`, `[::1]`), and exact bound port.
 */
export function isOwnHelmdOrigin(origin: string | null, ownPorts: readonly number[]): boolean {
  if (!origin || ownPorts.length === 0) return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:") return false;
    if (u.origin.toLowerCase() !== origin.toLowerCase()) return false;
    if (!OWN_LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return false;
    return ownPorts.includes(parseHttpPort(u));
  } catch {
    return false;
  }
}

/**
 * Browser origins allowed for CORS and WebSocket upgrades:
 * - No `Origin` header (non-browser callers — auth still requires a bearer/query token),
 * - This helmd's exact own origin (`http://(helm.localhost|localhost|127.0.0.1|[::1]):<ownPort>`), or
 * - Explicitly configured `config.allowedOrigins`.
 */
export function isAllowedOrigin(
  origin: string | null,
  config: Pick<DaemonConfig, "allowedOrigins">,
  ownPorts: readonly number[] = [],
): boolean {
  if (!origin) return true;
  if (isOwnHelmdOrigin(origin, ownPorts)) return true;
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
 * to pods they pair themselves (one-time pairing code / `helmd join`), so every holder is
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

export type CallerKind = "owner" | "computer" | "phone";

/** How the caller authenticated on this request / socket. */
export type AuthSource = "owner_token" | "mesh_token" | "device_token" | "loopback_page";

export interface DeviceTokenMatch {
  id: string;
  name: string;
  kind: "phone" | "computer";
}

export interface OwnerAuthOptions {
  allowQueryToken?: boolean;
  requireBearer?: boolean;
  /** Exact bound ports of this helmd instance (required for tokenless own-page access). */
  ownPorts?: readonly number[];
  verifyDeviceToken?: (token: string) => DeviceTokenMatch | null;
}

export interface OwnerAuthResult {
  ok: boolean;
  callerKind?: CallerKind;
  authSource?: AuthSource;
  device?: DeviceTokenMatch;
}

/**
 * Owner authentication with caller kind and optional matched per-device metadata:
 * - `owner`: this computer's person (`ownerToken` or tokenless own-page loopback access);
 * - `computer`: another computer of the person (`meshToken` or paired computer token);
 * - `phone`: a paired phone (`hp_...` token with `kind === "phone"`).
 *
 * Tokenless access is granted ONLY for helmd's own served web page on loopback: exact scheme (`http:`),
 * own loopback host and bound port (`Origin: http://<host>` matching `Host` and `ownPorts`),
 * or same-origin browser subresource/navigation without `Origin` carrying `Sec-Fetch-Site: same-origin`.
 * Requests with neither a valid token nor own-page headers are rejected (401).
 */
export function authenticateOwnerInfo(
  req: Request,
  ip: string | undefined,
  config: DaemonConfig,
  opts: OwnerAuthOptions = {},
): OwnerAuthResult {
  const checkToken = (token: string): OwnerAuthResult => {
    if (safeEqual(token, config.ownerToken)) return { ok: true, callerKind: "owner", authSource: "owner_token" };
    if (config.meshToken && safeEqual(token, config.meshToken)) return { ok: true, callerKind: "computer", authSource: "mesh_token" };
    const device = opts.verifyDeviceToken?.(token) ?? null;
    if (device) return { ok: true, callerKind: device.kind, authSource: "device_token", device };
    return { ok: false };
  };
  const bearer = bearerOf(req);
  if (bearer) return checkToken(bearer);
  if (opts.allowQueryToken) {
    const t = new URL(req.url).searchParams.get("token");
    if (t) return checkToken(t);
  }
  if (opts.requireBearer || !config.allowLoopbackNoAuth) return { ok: false };
  if (!isLoopbackAddress(ip)) return { ok: false };

  const ownPorts = opts.ownPorts ?? (config.port > 0 ? [config.port] : []);
  const host = req.headers.get("host");
  if (!isOwnHelmdHost(host, ownPorts)) return { ok: false };

  const origin = req.headers.get("origin");
  if (origin) {
    const exactMatch =
      isOwnHelmdOrigin(origin, ownPorts) &&
      origin.toLowerCase() === `http://${host!.toLowerCase()}`;
    return exactMatch ? { ok: true, callerKind: "owner", authSource: "loopback_page" } : { ok: false };
  }
  // No Origin header: allow without a token ONLY for browser same-origin subresources/navigations.
  const fetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  return fetchSite === "same-origin" ? { ok: true, callerKind: "owner", authSource: "loopback_page" } : { ok: false };
}

export function authenticateOwner(
  req: Request,
  ip: string | undefined,
  config: DaemonConfig,
  opts: OwnerAuthOptions = {},
): boolean {
  return authenticateOwnerInfo(req, ip, config, opts).ok;
}

/** Mesh peers present the shared mesh token (owner token also accepted). */
export function authenticateMesh(req: Request, config: DaemonConfig): boolean {
  const token = req.headers.get("x-helm-mesh-token") ?? bearerOf(req);
  if (!token) return false;
  return safeEqual(token, config.meshToken) || safeEqual(token, config.ownerToken);
}
