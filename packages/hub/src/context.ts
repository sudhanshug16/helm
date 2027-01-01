import type { HubActiveTransfer, HubProviderType } from "@helm/protocol";
import type { Context } from "hono";
import type { z } from "zod";
import { stoppedMeanwhile, type HubAuth } from "./auth";
import type { HubBlobStore } from "./blob-store";
import type { HubStore } from "./db";
import type { RunKeepers } from "./run-keeper";
import type { EnsuredPod } from "./routes/cloud";

/** What the image was built from (`HELM_BUILD_VERSION`, see deploy/hub/README.md), such as `0.2.19`. */
export const HUB_VERSION = process.env.HELM_BUILD_VERSION?.trim().replace(/^v/, "") || "dev";

export type FetchLike = (input: Request, init?: BunFetchRequestInit) => Promise<Response>;

/**
 * For a reply that goes on with its own headers. Without it `fetch` unpacks a compressed body but leaves
 * `Content-Encoding`, so the next reader fails to unpack it.
 */
export const AS_SENT: BunFetchRequestInit = { decompress: false };

/** Upstream providers the proxy can forward to. */
export const PROXY_PROVIDERS = ["anthropic", "openai", "gemini", "openrouter", "sarvam", "groq"] as const;
export type ProxyProvider = (typeof PROXY_PROVIDERS)[number];

/** In-memory pending admin OAuth login session for connecting a native provider account. */
export interface HubOAuthSession {
  sessionId: string;
  providerId: string;
  providerSlug: string;
  providerType: HubProviderType;
  state: string;
  codeVerifier: string;
  redirectUri: string;
  callbackPort: number;
  callbackPath: string;
  authorizeUrl: string;
  label?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
}

/** Shared state every route module receives. */
export interface HubContext {
  store: HubStore;
  auth: HubAuth;
  dataDir: string;
  reposDir: string;
  /** Public base URL (no trailing slash) used in webhook / git URLs; mutable so `listen()` can fill it in. */
  publicUrl: string;
  upstreamKeys: Partial<Record<ProxyProvider, string>>;
  upstreamBases: Partial<Record<ProxyProvider, string>>;
  fetch: FetchLike;
  /** Max accepted webhook body, bytes. */
  maxWebhookBytes: number;
  /** Max accepted clip video upload (`POST /api/clips`), bytes. */
  maxClipBytes: number;
  /** Max accepted sync file upload (`PUT /api/sync/files/content`), bytes. */
  maxSyncFileBytes?: number;
  /** How long the Hub reads on in a vendor's answer that nobody gets any more, for what it used (`meteredStream`). */
  finishAnswersMs: number;
  /** Content-addressed blob store (S3 when `HELM_HUB_S3_BUCKET` is set, else local disk). */
  blobStore: HubBlobStore;
  /** Live fleet-wide in-flight transfers per user (`userId -> Map<transferId, { transfer, expiresAt }>`). */
  activeTransfers?: Map<string, Map<string, { transfer: HubActiveTransfer; expiresAt: number }>>;
  /** Decides which of a user's computers works on which turn. */
  runKeepers: RunKeepers;
  /** Cloud containers being started right now, per user. */
  ensuringPods: Map<string, Promise<EnsuredPod>>;
  /** Accounts being deleted right now. It is too late to enable one of these. */
  deletingAccounts: Map<string, Promise<void>>;
  /** Per account, what the last sweep failed on: said once in the log, not every minute. */
  sweepErrors: Map<string, string>;
  /** Per-repo serialized lock chains (`app:<id>`, `setup`) so git pushes and HTTP shares never race. */
  repoLocks?: Map<string, Promise<void>>;
  log: (message: string) => void;
  /** Pending admin OAuth sessions keyed by `sessionId`. Lazily created via `getOAuthSessions(ctx)`. */
  oauthSessions?: Map<string, HubOAuthSession>;
}

/** Return (and lazily initialize) the in-memory OAuth session map on `ctx`, pruning expired entries. */
export function getOAuthSessions(ctx: HubContext, nowMs: number = Date.now()): Map<string, HubOAuthSession> {
  if (!ctx.oauthSessions) ctx.oauthSessions = new Map();
  for (const [id, session] of ctx.oauthSessions) {
    if (session.expiresAt <= nowMs) ctx.oauthSessions.delete(id);
  }
  return ctx.oauthSessions;
}

/** Tells this Hub from any other one, at whatever address it is reached. Made the first time someone asks. */
export function hubId(ctx: HubContext): string {
  const stored = ctx.store.getSetting<string>("hub_id")?.value;
  if (stored) return stored;
  const id = `hub_${crypto.randomUUID()}`;
  ctx.store.setSetting("hub_id", id);
  return id;
}

export const gitUserRepoUrl = (ctx: HubContext, userId: string): string => `${ctx.publicUrl}/git/users/${userId}.git`;
export const gitOrgRepoUrl = (ctx: HubContext): string => `${ctx.publicUrl}/git/org/shared.git`;
export const gitAppRepoUrl = (ctx: HubContext, appId: string): string => `${ctx.publicUrl}/git/apps/${appId}.git`;
export const gitSetupRepoUrl = (ctx: HubContext): string => `${ctx.publicUrl}/git/setup.git`;

/** Serialize mutating operations for a single repository key (`app:<id>` or `setup`). */
export async function withRepoLock<T>(ctx: HubContext, key: string, fn: () => Promise<T>): Promise<T> {
  if (!ctx.repoLocks) ctx.repoLocks = new Map();
  const prev = ctx.repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => mine);
  ctx.repoLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (ctx.repoLocks.get(key) === tail) ctx.repoLocks.delete(key);
  }
}

/** Extract an idempotency request id from a JSON body field or `Idempotency-Key` header. */
export function extractRequestId(req: Request, bodyRequestId?: string): string | undefined {
  const raw = bodyRequestId?.trim() || req.headers.get("idempotency-key")?.trim() || "";
  if (!raw || raw.length > 160) return undefined;
  return raw;
}

/** Two addresses on the same server. A key saved for one of them may go to the other; no other address gets it. */
export const sameServer = (a: string, b: string): boolean => URL.canParse(a) && URL.canParse(b) && new URL(a).origin === new URL(b).origin;

/** Parse a JSON request body against `schema`, or produce the response: a 400, or a 401 when the key stopped before the body was there. */
export async function parseJsonBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; data: z.output<S> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, response: c.json({ error: "request body must be JSON" }, 400) };
  }
  const stopped = stoppedMeanwhile(c);
  if (stopped) return { ok: false, response: stopped };
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, response: c.json({ error: "invalid request body", issues: parsed.error.issues }, 400) };
  }
  return { ok: true, data: parsed.data };
}

/** Parse a non-negative integer query param with a default and an optional cap. */
export function intParam(value: string | undefined, fallback: number, max?: number): number {
  const n = value === undefined ? Number.NaN : Number.parseInt(value, 10);
  const v = Number.isFinite(n) && n >= 0 ? n : fallback;
  return max === undefined ? v : Math.min(v, max);
}
