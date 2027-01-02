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
export function isAllowedOrigin(origin: string | null, config: Pick<DaemonConfig, "allowedOrigins">): boolean {
  if (!origin) return true;
  if (LOCAL_ORIGIN.test(origin)) return true;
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

export interface DeviceTokenMatch {
  id: string;
  name: string;
  kind: "phone" | "computer";
}

export interface OwnerAuthOptions {
  allowQueryToken?: boolean;
  requireBearer?: boolean;
  verifyDeviceToken?: (token: string) => DeviceTokenMatch | null;
}

export interface OwnerAuthResult {
  ok: boolean;
  callerKind?: CallerKind;
  device?: DeviceTokenMatch;
}

/**
 * Owner authentication with caller kind and optional matched per-device metadata:
 * - `owner`: this computer's person (`ownerToken` or loopback no-auth);
 * - `computer`: another computer of the person (`meshToken` or paired computer token);
 * - `phone`: a paired phone (`hp_...` token with `kind === "phone"`).
 */
export function authenticateOwnerInfo(
  req: Request,
  ip: string | undefined,
  config: DaemonConfig,
  opts: OwnerAuthOptions = {},
): OwnerAuthResult {
  const checkToken = (token: string): OwnerAuthResult => {
    if (safeEqual(token, config.ownerToken)) return { ok: true, callerKind: "owner" };
    if (config.meshToken && safeEqual(token, config.meshToken)) return { ok: true, callerKind: "computer" };
    const device = opts.verifyDeviceToken?.(token) ?? null;
    if (device) return { ok: true, callerKind: device.kind, device };
    return { ok: false };
  };
  const bearer = bearerOf(req);
  if (bearer) return checkToken(bearer);
  if (opts.allowQueryToken) {
    const t = new URL(req.url).searchParams.get("token");
    if (t) return checkToken(t);
  }
  if (opts.requireBearer) return { ok: false };
  const origin = req.headers.get("origin");
  const ok =
    config.allowLoopbackNoAuth &&
    isLoopbackAddress(ip) &&
    isLoopbackHost(req.headers.get("host")) &&
    (!origin || LOCAL_ORIGIN.test(origin));
  return ok ? { ok: true, callerKind: "owner" } : { ok: false };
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
