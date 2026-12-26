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
 * - per-user **API keys** (auto-generated `hk_<random>` or custom exact strings)
 *   — only their SHA-256 hex digest is stored; lookup is by digest.
 *
 * A key may be presented as `Authorization: Bearer`, `x-api-key`,
 * `x-goog-api-key`, `api-subscription-key` (so provider SDKs pointed at the
 * proxy work unmodified), or as the password of HTTP Basic auth (Git).
 */

export type Principal = { kind: "admin" } | { kind: "user"; user: HubUser; keyId: string };

export type HubEnv = { Variables: { principal: Principal } };

export const API_KEY_PREFIX = "hk_";
export const ADMIN_KEY_PREFIX = "hka_";
const KEY_DISPLAY_PREFIX_LEN = 10;
/** Printable non-whitespace ASCII, 4..256 chars. */
export const CUSTOM_API_KEY_RE = /^[\x21-\x7e]{4,256}$/;
export const DUPLICATE_API_KEY_ERROR = "An active API key with that exact value already exists";

export class ApiKeyError extends Error {
  constructor(
    readonly status: 400 | 409,
    message: string,
  ) {
    super(message);
    this.name = "ApiKeyError";
  }
}

export interface IssueApiKeyOptions {
  /** Bootstrap admin key value (if known) that user keys must never match. */
  adminKey?: string | undefined;
  /** Constant-time matcher against the Hub bootstrap admin key. */
  isAdminKey?: ((candidate: string) => boolean) | undefined;
}

export interface PreparedApiKey {
  key: string;
  prefix: string;
  hash: string;
}

export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

const randomToken = (bytes = 24): string => randomBytes(bytes).toString("base64url");

export const generateApiKey = (): string => `${API_KEY_PREFIX}${randomToken(32)}`;
export const generateWebhookToken = (): string => `wh_${randomToken(24)}`;
export const generateOrgHookToken = (): string => `whorg_${randomToken(24)}`;

/**
 * Readable prefix stored for list views without ever leaking the full key.
 * Generated `hk_…` keys (46 chars) keep the first 10 chars; shorter custom keys
 * expose at most half their characters (minimum 2 for 4-char keys).
 */
export const keyDisplayPrefix = (key: string): string => {
  if (key.length <= 2) return key.slice(0, 1);
  const maxVisible = key.length >= 20 ? KEY_DISPLAY_PREFIX_LEN : Math.min(KEY_DISPLAY_PREFIX_LEN, Math.max(2, Math.floor(key.length / 2)));
  return key.slice(0, maxVisible);
};

/** Constant-time string equality (digests both sides so lengths always match). */
export function constantTimeEquals(a: string, b: string): boolean {
  const da = createHash("sha256").update(a).digest();
  const db = createHash("sha256").update(b).digest();
  return timingSafeEqual(da, db) && a.length === b.length;
}

/** True when a SQLite error came from a duplicate `hub_api_keys.key_hash` unique constraint. */
export function isUniqueKeyHashError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("UNIQUE constraint failed") && msg.includes("hub_api_keys.key_hash");
}

/**
 * Validate an optional custom API key (or generate a random `hk_…` key when omitted/blank)
 * and verify it does not collide with the bootstrap admin key or an existing active key.
 */
export function prepareApiKey(store: HubStore, customKey?: string, opts?: IssueApiKeyOptions): PreparedApiKey {
  const trimmed = customKey?.trim();
  let key: string;
  if (!trimmed) {
    key = generateApiKey();
  } else {
    if (!CUSTOM_API_KEY_RE.test(trimmed)) {
      throw new ApiKeyError(400, "API key must be 4-256 printable non-whitespace ASCII characters");
    }
    if (trimmed.startsWith(ADMIN_KEY_PREFIX)) {
      throw new ApiKeyError(400, `API key cannot start with the reserved '${ADMIN_KEY_PREFIX}' prefix`);
    }
    if ((opts?.adminKey !== undefined && constantTimeEquals(trimmed, opts.adminKey)) || opts?.isAdminKey?.(trimmed)) {
      throw new ApiKeyError(400, "API key cannot match the Hub bootstrap admin key");
    }
    key = trimmed;
  }
  const hash = sha256Hex(key);
  if (store.findActiveKeyByHash(hash)) {
    throw new ApiKeyError(409, DUPLICATE_API_KEY_ERROR);
  }
  return { key, prefix: keyDisplayPrefix(key), hash };
}

/** Issue a fresh API key for `userId` (auto-generated `hk_…` or an exact custom key); the raw key is returned once and never stored. */
export function issueApiKey(
  store: HubStore,
  userId: string,
  label: string,
  customKey?: string,
  opts?: IssueApiKeyOptions,
): { record: HubApiKey; key: string } {
  const prepared = prepareApiKey(store, customKey, opts);
  try {
    const record = store.insertApiKey({ userId, label, prefix: prepared.prefix, hash: prepared.hash });
    return { record, key: prepared.key };
  } catch (err) {
    if (isUniqueKeyHashError(err)) throw new ApiKeyError(409, DUPLICATE_API_KEY_ERROR);
    throw err;
  }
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
        const decoded = Buffer.from(value, "base64").toString("utf8");
        const idx = decoded.indexOf(":");
        const password = idx >= 0 ? decoded.slice(idx + 1) : decoded;
        if (password) return password;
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

  /** True when `key` matches the Hub bootstrap admin key (constant-time). */
  isAdminKey(key: string): boolean {
    return constantTimeEquals(key, this.adminKey);
  }

  /** Resolve a presented key to a principal; null when unknown, revoked, or the user is disabled. */
  resolve(key: string | null): Principal | null {
    if (!key) return null;
    if (constantTimeEquals(key, this.adminKey)) return { kind: "admin" };
    if (key.startsWith(ADMIN_KEY_PREFIX)) return null;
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
