import { hashPhoneProof, sanitizeDeviceName } from "@helm/protocol";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HubUserRole } from "@helm/protocol";
import type { Context, MiddlewareHandler } from "hono";
import type { HubApiKey, HubStore, HubUser, KeyStopReason } from "./db";
import { nowIso } from "./db";

/**
 * Hub authentication.
 *
 * Two kinds of credentials:
 * - the server's own **admin key** (env `HELM_HUB_ADMIN_KEY`, or generated on
 *   first boot into `<dataDir>/admin-key.txt`, mode 0600), compared in
 *   constant time and not tied to any user;
 * - **API keys** (`hk_<random>`), one per device of a user. The Hub makes them, shows each once, and only to its user
 *   (`accounts.ts`). Only the SHA-256 hex digest is stored; lookup is by digest.
 *
 * A key may be presented as `Authorization: Bearer`, `x-api-key`,
 * `x-goog-api-key`, `api-subscription-key` (so provider SDKs pointed at the
 * proxy work unmodified), or as the password of HTTP Basic auth (Git).
 */

export type Principal = { kind: "admin" } | { kind: "user"; user: HubUser; keyId: string; /** The user's cloud container, not one of their devices. */ cloud: boolean };

export type HubEnv = { Variables: {
  principal: Principal;
  /** Checks the key of this request, now. Null when it is good, and then `principal` is as of now. */
  checkKey: () => Response | null;
  /** This admin request is in the audit log already. */
  audited: boolean;
} };

export const API_KEY_PREFIX = "hk_";
export const ADMIN_KEY_PREFIX = "hka_";
const KEY_DISPLAY_PREFIX_LEN = 10;

export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");

/** Constant-time string equality (digests both sides so lengths always match). */
export function constantTimeEquals(a: string, b: string): boolean {
  const da = createHash("sha256").update(a).digest();
  const db = createHash("sha256").update(b).digest();
  return timingSafeEqual(da, db) && a.length === b.length;
}

/** A new key. The Hub keeps only its digest, so `key` is there this once: give it to nobody but the user (or their container). */
export function issueApiKey(
  store: HubStore,
  userId: string,
  label: string,
  kind: HubApiKey["kind"] = "device",
  meta?: {
    deviceKind?: "phone" | "computer" | null;
    clientId?: string | null;
    clientProof?: string | null;
    clientProofHash?: string | null;
    createdByKeyId?: string | null;
  },
): { record: HubApiKey; key: string } {
  const key = `${API_KEY_PREFIX}${randomToken()}`;
  const cleanLabel = sanitizeDeviceName(label, meta?.deviceKind === "phone" ? "Phone" : "Computer");
  const clientProofHash =
    meta?.clientProofHash !== undefined
      ? meta.clientProofHash
      : meta?.clientProof
        ? hashPhoneProof(meta.clientProof)
        : undefined;
  return {
    key,
    record: store.insertApiKey({
      userId,
      label: cleanLabel,
      kind,
      ...(meta?.deviceKind !== undefined ? { deviceKind: meta.deviceKind } : {}),
      ...(meta?.clientId !== undefined ? { clientId: meta.clientId } : {}),
      ...(clientProofHash !== undefined ? { clientProofHash } : {}),
      ...(meta?.createdByKeyId !== undefined ? { createdByKeyId: meta.createdByKeyId } : {}),
      prefix: key.slice(0, KEY_DISPLAY_PREFIX_LEN),
      hash: sha256Hex(key),
    }),
  };
}

/** Write a secret file atomically with mode 0600 (creating parent dirs). */
export function writeSecretFile(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${value}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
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
  resolveBootstrapSecret(explicit, join(dataDir, "admin-key.txt"), () => `${ADMIN_KEY_PREFIX}${randomToken()}`);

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

const STOPPED: Record<KeyStopReason, { code: string; text: string }> = {
  person: { code: "signed_out", text: "This device was signed out of Helm Hub from another of your devices." },
  admin: { code: "signed_out", text: "An admin signed this device out of Helm Hub." },
  reset: { code: "account_reset", text: "An admin reset your Helm Hub account, and every device was signed out. Sign in again with the new invite link. If you did not ask for this, talk to your admin." },
  disabled: { code: "account_disabled", text: "Your Helm Hub account is disabled." },
  replaced: { code: "signed_out", text: "This cloud container was replaced by a newer one." },
};

export class HubAuth {
  /** Coalesce `last_used_at` writes to at most one per key per minute. */
  private readonly lastTouched = new Map<string, number>();
  /** What is open right now, per key: how to close it. */
  private readonly open = new Map<string, Set<() => void>>();

  constructor(
    private readonly store: HubStore,
    private readonly adminKey: string,
  ) {}

  /** Resolve a presented key to a principal; null when unknown, stopped, or the user is disabled. */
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
    return { kind: "user", user, keyId: record.id, cloud: record.kind === "cloud" };
  }

  resolveRequest(req: Request): Principal | null {
    return this.resolve(extractPresentedKey(req));
  }

  /** The body of a 401. A device whose key stopped is told why: it has nothing else to learn it from. */
  refusal(key: string | null): { error: string; code?: string } {
    const hash = key ? sha256Hex(key) : "";
    const active = this.store.findActiveKeyByHash(hash);
    const why = active ? (this.store.getUser(active.userId)?.disabled ? "disabled" : null) : this.store.findStoppedKeyByHash(hash)?.revokedWhy;
    return why ? { error: STOPPED[why].text, code: STOPPED[why].code } : { error: "unauthorized" };
  }

  /** Stops keys for good, and what they have open. */
  stopKeys(keyIds: readonly string[], why: KeyStopReason): void {
    for (const id of keyIds) {
      this.store.revokeKey(id, why);
      this.lastTouched.delete(id);
      for (const close of [...this.open.get(id) ?? []]) close();
      this.open.delete(id);
    }
  }

  /** `close` runs when the key stops, or right away when it already has. Returns how to forget it. */
  whenStopped(keyId: string, close: () => void): () => void {
    if (!this.isActive(keyId)) {
      close();
      return () => {};
    }
    const mine = this.open.get(keyId) ?? new Set();
    this.open.set(keyId, mine.add(close));
    return () => {
      mine.delete(close);
      if (mine.size === 0 && this.open.get(keyId) === mine) this.open.delete(keyId);
    };
  }

  isActive(keyId: string): boolean {
    return this.store.getApiKey(keyId)?.revokedAt === null;
  }

  private checkKey(c: Context<HubEnv>, key: string | null, need: { minRole: "any" | "editor" | "admin" }): Response | null {
    const principal = this.resolve(key);
    if (!principal) return c.json(this.refusal(key), 401);
    if (need.minRole === "admin" && !isAdmin(principal)) return c.json({ error: "admin access required" }, 403);
    if (need.minRole === "editor" && !isEditor(principal)) return c.json({ error: "editor or admin access required" }, 403);
    c.set("principal", principal);
    c.set("checkKey", () => this.checkKey(c, key, need));
    return null;
  }

  /**
   * Middleware: any valid principal. `queryParam` additionally accepts the key
   * from a query parameter (Gemini SDKs send `?key=`); only the proxy uses it.
   */
  requireAuth(opts: { queryParam?: string } = {}): MiddlewareHandler<HubEnv> {
    return async (c, next) => {
      const fromQuery = opts.queryParam ? c.req.query(opts.queryParam)?.trim() : undefined;
      const refused = this.checkKey(c, extractPresentedKey(c.req.raw) ?? (fromQuery || null), { minRole: "any" });
      if (refused) return refused;
      await next();
    };
  }

  /**
   * Middleware: an editor's or admin's own device, or the server's admin key. Never a cloud container.
   * Every non-GET change is recorded in the Hub audit log.
   */
  requireEditor(opts: { changes?: boolean } = {}): MiddlewareHandler<HubEnv> {
    return async (c, next) => {
      const refused = this.checkKey(c, extractPresentedKey(c.req.raw), { minRole: "editor" });
      if (refused) return refused;
      await next();
      if (opts.changes !== false && c.req.method !== "GET" && c.res.ok && !c.get("audited")) this.audit(c, `${c.req.method} ${new URL(c.req.url).pathname}`);
    };
  }

  /**
   * Middleware: the server's admin key or the key of an admin's device. Whatever changes something ends up in the audit
   * log, in the words of its route or else as the request it was. `changes: false`: a POST that only looks.
   */
  requireAdmin(opts: { changes?: boolean } = {}): MiddlewareHandler<HubEnv> {
    return async (c, next) => {
      const refused = this.checkKey(c, extractPresentedKey(c.req.raw), { minRole: "admin" });
      if (refused) return refused;
      await next();
      if (opts.changes !== false && c.req.method !== "GET" && c.res.ok && !c.get("audited")) this.audit(c, `${c.req.method} ${new URL(c.req.url).pathname}`);
    };
  }

  /** One line of the audit log, by whoever makes this request. `user`: whose account it is about; they see it too. */
  audit(c: Context<HubEnv>, action: string, about: { user?: HubUser | null | undefined; detail?: string | undefined } = {}): void {
    const by = principalUser(c.get("principal"));
    this.store.addAudit({
      actorId: by?.id ?? null, actor: by?.email ?? "The server's admin key", action,
      userId: about.user?.id ?? null, user: about.user?.email ?? null, detail: about.detail ?? "",
    });
    c.set("audited", true);
  }
}

/** Effective Apps/Setup role (`person`, `editor`, `admin`). A user's cloud container is NEVER an editor or admin. */
export function effectiveAppRole(p: Principal): HubUserRole {
  if (p.kind === "admin") return "admin";
  if (p.cloud) return "person";
  if (p.user.role === "admin") return "admin";
  if (p.user.role === "editor") return "editor";
  return "person";
}

/** A container is no admin, also when its user is: agents run in it. */
export const isAdmin = (p: Principal): boolean => effectiveAppRole(p) === "admin";

/** An editor or admin on their own device, or the server's admin key. Never a cloud container. */
export const isEditor = (p: Principal): boolean => {
  const r = effectiveAppRole(p);
  return r === "editor" || r === "admin";
};

/** The authenticated user, or null for the server's own admin key. */
export const principalUser = (p: Principal): HubUser | null => (p.kind === "user" ? p.user : null);

export const principalLabel = (p: Principal): string => (p.kind === "admin" ? "admin" : p.user.id);

/**
 * The answer when this request's key stopped since the request began, else null. A client can hold a request open for as
 * long as it likes, so ask this after every wait for a body, right before what the request changes.
 */
export const stoppedMeanwhile = (c: Context): Response | null => (c as Context<HubEnv>).get("checkKey")?.() ?? null;

/** Handler guard for routes that need a real user (not the server's admin key). */
export function requireUser(c: Context<HubEnv>): HubUser | Response {
  const user = principalUser(c.get("principal"));
  if (!user) return c.json({ error: "this endpoint needs a user API key (the server's admin key belongs to no user)" }, 403);
  return user;
}

/** Handler guard for what makes or stops keys. The container of an admin could else make itself a key that has admin rights. */
export function requireOwnDevice(c: Context<HubEnv>): HubUser | Response {
  const principal = c.get("principal");
  if (principal.kind === "user" && principal.cloud) return c.json({ error: "The cloud container can't add or sign out devices. Do it on one of your own devices, or in the Hub's dashboard." }, 403);
  return requireUser(c);
}

/** The key of this request, after `requireUser`. */
export function requireKeyId(c: Context<HubEnv>): string {
  const principal = c.get("principal");
  if (principal.kind !== "user") throw new Error("no user key on this request");
  return principal.keyId;
}
