import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Context, MiddlewareHandler } from "hono";
import type { HubApiKey, HubStore, HubUser } from "./db";
import { nowIso } from "./db";

/**
 * Hub authentication.
 *
 * Two kinds of credentials:
 * - the bootstrap **admin key** (env `HELM_HUB_ADMIN_KEY`, or generated on
 *   first boot into `<dataDir>/admin-key.txt`, mode 0600) — compared in
 *   constant time and not tied to any user;
 * - per-user **API keys** (`hk_<random>`) — only their SHA-256 hex digest is
 *   stored; lookup is by digest.
 *
 * A key may be presented as `Authorization: Bearer`, `x-api-key`,
 * `x-goog-api-key`, `api-subscription-key` (so provider SDKs pointed at the
 * proxy work unmodified), or as the password of HTTP Basic auth (Git).
 */

export type Principal = { kind: "admin" } | { kind: "user"; user: HubUser; keyId: string };

export type HubEnv = { Variables: { principal: Principal } };

export const API_KEY_PREFIX = "hk_";
const ADMIN_KEY_PREFIX = "hka_";
const KEY_DISPLAY_PREFIX_LEN = 10;

export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

const randomToken = (bytes = 24): string => randomBytes(bytes).toString("base64url");

export const generateApiKey = (): string => `${API_KEY_PREFIX}${randomToken(32)}`;
export const generateWebhookToken = (): string => `wh_${randomToken(24)}`;
export const generateOrgHookToken = (): string => `whorg_${randomToken(24)}`;
export const keyDisplayPrefix = (key: string): string => key.slice(0, KEY_DISPLAY_PREFIX_LEN);

/** Constant-time string equality (digests both sides so lengths always match). */
export function constantTimeEquals(a: string, b: string): boolean {
  const da = createHash("sha256").update(a).digest();
  const db = createHash("sha256").update(b).digest();
  return timingSafeEqual(da, db) && a.length === b.length;
}

/** Issue a fresh API key for `userId`; the raw key is returned once and never stored. */
export function issueApiKey(store: HubStore, userId: string, label: string): { record: HubApiKey; key: string } {
  const key = generateApiKey();
  const record = store.insertApiKey({ userId, label, prefix: keyDisplayPrefix(key), hash: sha256Hex(key) });
  return { record, key };
}

/** Write a secret file with mode 0600 (creating parent dirs). */
export function writeSecretFile(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function readSecretFile(path: string): string | null {
  if (!existsSync(path)) return null;
  const value = readFileSync(path, "utf8").trim();
  return value.length > 0 ? value : null;
}

export interface BootstrapSecret {
  value: string;
  /** True when this boot generated (and wrote) the value. */
  generated: boolean;
  /** File the value lives in, or null when it came from the environment / options. */
  path: string | null;
}

/** Resolve a hub-level secret: explicit value → existing file → newly generated file. */
export function resolveBootstrapSecret(explicit: string | undefined, path: string, generate: () => string): BootstrapSecret {
  const fromOpt = explicit?.trim();
  if (fromOpt) return { value: fromOpt, generated: false, path: null };
  const existing = readSecretFile(path);
  if (existing) return { value: existing, generated: false, path };
  const value = generate();
  writeSecretFile(path, value);
  return { value, generated: true, path };
}

export const resolveAdminKey = (explicit: string | undefined, dataDir: string): BootstrapSecret =>
  resolveBootstrapSecret(explicit, join(dataDir, "admin-key.txt"), () => `${ADMIN_KEY_PREFIX}${randomToken(32)}`);

export const resolveOrgHookToken = (explicit: string | undefined, dataDir: string): BootstrapSecret =>
  resolveBootstrapSecret(explicit, join(dataDir, "org-hook-token.txt"), generateOrgHookToken);

/** Pull a presented key out of a request's headers (first match wins). */
export function extractPresentedKey(req: Request): string | null {
  const h = req.headers;
  const authz = h.get("authorization");
  if (authz) {
    const [scheme, ...rest] = authz.trim().split(/\s+/);
    const value = rest.join(" ");
    if (scheme?.toLowerCase() === "bearer" && value) return value;
    if (scheme?.toLowerCase() === "basic" && value) {
      try {
        const decoded = Buffer.from(value, "base64").toString("utf8");
        const idx = decoded.indexOf(":");
        const password = idx >= 0 ? decoded.slice(idx + 1) : decoded;
        if (password) return password;
      } catch {
        // fall through to other headers
      }
    }
  }
  for (const name of ["x-api-key", "x-goog-api-key", "api-subscription-key"]) {
    const v = h.get(name)?.trim();
    if (v) return v;
  }
  return null;
}

export class HubAuth {
  /** Coalesce `last_used_at` writes to at most one per key per minute. */
  private readonly lastTouched = new Map<string, number>();

  constructor(
    private readonly store: HubStore,
    private readonly adminKey: string,
  ) {}

  /** Resolve a presented key to a principal; null when unknown, revoked, or the user is disabled. */
  resolve(key: string | null): Principal | null {
    if (!key) return null;
    if (constantTimeEquals(key, this.adminKey)) return { kind: "admin" };
    if (!key.startsWith(API_KEY_PREFIX)) return null;
    const record = this.store.findActiveKeyByHash(sha256Hex(key));
    if (!record) return null;
    const user = this.store.getUser(record.userId);
    if (!user || user.disabled) return null;
    const now = Date.now();
    if ((this.lastTouched.get(record.id) ?? 0) < now - 60_000) {
      this.lastTouched.set(record.id, now);
      this.store.touchKey(record.id, nowIso());
    }
    return { kind: "user", user, keyId: record.id };
  }

  resolveRequest(req: Request): Principal | null {
    return this.resolve(extractPresentedKey(req));
  }

  /**
   * Middleware: any valid principal. `queryParam` additionally accepts the key
   * from a query parameter (Gemini SDKs send `?key=`); only the proxy uses it.
   */
  requireAuth(opts: { queryParam?: string } = {}): MiddlewareHandler<HubEnv> {
    return async (c, next) => {
      const fromQuery = opts.queryParam ? c.req.query(opts.queryParam)?.trim() : undefined;
      const principal = this.resolve(extractPresentedKey(c.req.raw) ?? (fromQuery || null));
      if (!principal) return c.json({ error: "unauthorized" }, 401);
      c.set("principal", principal);
      await next();
    };
  }

  /** Middleware: the admin key or an admin-role user key. */
  requireAdmin(): MiddlewareHandler<HubEnv> {
    return async (c, next) => {
      const principal = this.resolveRequest(c.req.raw);
      if (!principal) return c.json({ error: "unauthorized" }, 401);
      if (!isAdmin(principal)) return c.json({ error: "admin access required" }, 403);
      c.set("principal", principal);
      await next();
    };
  }
}

export const isAdmin = (p: Principal): boolean => p.kind === "admin" || p.user.role === "admin";

/** The authenticated user, or null for the (user-less) bootstrap admin key. */
export const principalUser = (p: Principal): HubUser | null => (p.kind === "user" ? p.user : null);

export const principalLabel = (p: Principal): string => (p.kind === "admin" ? "admin" : p.user.id);

/** Handler guard for routes that need a real user (not the bootstrap admin key). */
export function requireUser(c: Context<HubEnv>): HubUser | Response {
  const user = principalUser(c.get("principal"));
  if (!user) return c.json({ error: "this endpoint needs a user API key (the bootstrap admin key has no user identity)" }, 403);
  return user;
}
