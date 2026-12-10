import type { Context } from "hono";
import type { z } from "zod";
import type { HubAuth } from "./auth";
import type { HubStore, HubUser } from "./db";

export const HUB_VERSION = "0.1.0";

export type FetchLike = (input: Request) => Promise<Response>;

/** Upstream providers the proxy can forward to. */
export const PROXY_PROVIDERS = ["anthropic", "openai", "gemini", "openrouter", "sarvam", "groq"] as const;
export type ProxyProvider = (typeof PROXY_PROVIDERS)[number];

/** Shared state every route module receives. */
export interface HubContext {
  store: HubStore;
  auth: HubAuth;
  dataDir: string;
  reposDir: string;
  /** Public base URL (no trailing slash) used in webhook / git URLs; mutable so `listen()` can fill it in. */
  publicUrl: string;
  orgHookToken: string;
  upstreamKeys: Partial<Record<ProxyProvider, string>>;
  upstreamBases: Partial<Record<ProxyProvider, string>>;
  fetch: FetchLike;
  gitBinary: string;
  /** Whether non-admin users may push to `org/shared.git`. */
  orgRepoWritable: boolean;
  /** Max accepted webhook body, bytes. */
  maxWebhookBytes: number;
  log: (message: string) => void;
}

export const webhookBaseUrl = (ctx: HubContext, user: HubUser): string => `${ctx.publicUrl}/hooks/${user.webhookToken}`;
export const orgWebhookBaseUrl = (ctx: HubContext): string => `${ctx.publicUrl}/hooks/org/${ctx.orgHookToken}`;
export const gitUserRepoUrl = (ctx: HubContext, userId: string): string => `${ctx.publicUrl}/git/users/${userId}.git`;
export const gitOrgRepoUrl = (ctx: HubContext): string => `${ctx.publicUrl}/git/org/shared.git`;

/** Parse a JSON request body against `schema`, or produce a 400 response. */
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
