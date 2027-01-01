import { createHmac, randomBytes } from "node:crypto";
import { HubWebhookCreateInputSchema, HubWebhookNewSecretInputSchema, HubWebhookUpdateInputSchema, type HubWebhookWithSecret } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { constantTimeEquals, isAdmin, requireUser, type HubEnv } from "../auth";
import { parseJsonBody, type HubContext } from "../context";
import { toPublicWebhook, type HubWebhookRecord } from "../db";

/**
 * Each webhook belongs to one user, who alone sees and manages it (an admin may delete one):
 *   GET    /api/webhooks
 *   POST   /api/webhooks
 *   PATCH  /api/webhooks/:id
 *   POST   /api/webhooks/:id/secret
 *   DELETE /api/webhooks/:id        (an admin may also give the address)
 *
 * What a sender posts is checked against the webhook's secret and queued for that user's computers:
 *   POST   /webhooks/<address>[/<topic/path>]
 */

const SLACK_MAX_TIMESTAMP_SKEW_SEC = 300;
const TOPIC_SEGMENT_RE = /^[A-Za-z0-9._:@-]+$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** Never kept with an event: credentials, plumbing, and our own `x-helm-*`, which only the Hub may set. */
const DROPPED_HEADERS = new Set([
  "authorization", "cookie", "proxy-authorization", "x-api-key", "x-goog-api-key", "api-subscription-key", "x-webhook-secret",
  "host", "connection", "content-length", "transfer-encoding", "keep-alive",
]);

const CreateBodySchema = z.strictObject(HubWebhookCreateInputSchema.shape)
  .superRefine((v, c) => { for (const issue of HubWebhookCreateInputSchema.safeParse(v).error?.issues ?? []) c.addIssue({ code: "custom", message: issue.message, path: issue.path as (string | number)[] }); })
  .refine((v) => !v.externalIdPath || isSafeExternalIdPath(v.externalIdPath), "externalIdPath contains an invalid or forbidden segment")
  .refine((v) => !v.signatureHeader || HEADER_NAME_RE.test(v.signatureHeader), "signatureHeader must be a valid HTTP header name")
  .refine((v) => v.kind === "generic" || !(v.defaultTopic || v.linkKind || v.externalIdPath || v.signatureHeader), "only a generic webhook takes a topic, link or signature header");
const UpdateBodySchema = z.strictObject(HubWebhookUpdateInputSchema.shape).omit({ id: true });
const NewSecretBodySchema = z.strictObject(HubWebhookNewSecretInputSchema.shape).omit({ id: true });

const makeSecret = (): string => `whsec_${randomBytes(24).toString("base64url")}`;

/** The topic of a generic webhook that was given none. It stays when the webhook is renamed. */
const topicOf = (name: string): string => `webhook.${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "event"}`;

/** Check whether a dot-path is non-empty and free of prototype-pollution segments. */
export function isSafeExternalIdPath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed) return false;
  const parts = trimmed.split(".");
  if (parts.length > 16) return false;
  for (const part of parts) {
    if (!part || FORBIDDEN_PATH_SEGMENTS.has(part)) return false;
  }
  return true;
}

function hmacSha256Hex(secret: string, data: Uint8Array | string): string {
  return createHmac("sha256", secret).update(data).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Safe dot-path extractor for JSON objects, strictly blocking prototype chain traversal. */
export function extractDotPath(obj: unknown, path: string | null | undefined): string | null {
  if (!path || !isSafeExternalIdPath(path)) return null;
  const segments = path.trim().split(".");
  let cur: unknown = obj;
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) return null;
    if (cur === null || cur === undefined || typeof cur !== "object") return null;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return null;
    cur = (cur as Record<string, unknown>)[seg];
  }
  if (typeof cur === "string") {
    const trimmed = cur.trim();
    return trimmed.length > 0 ? trimmed.slice(0, 200) : null;
  }
  if (typeof cur === "number" && Number.isFinite(cur)) {
    return String(cur);
  }
  return null;
}

/** Extract `${repo.full_name}#${prNumber}` from any PR-related GitHub webhook payload. */
export function extractGithubPrExternalId(payload: Record<string, unknown>): string | null {
  const repo = asRecord(payload.repository);
  const fullName = typeof repo?.full_name === "string" ? repo.full_name.trim() : "";
  if (!fullName) return null;

  const pr = asRecord(payload.pull_request);
  if (typeof pr?.number === "number" && Number.isInteger(pr.number) && pr.number > 0) {
    return `${fullName}#${pr.number}`;
  }

  const issue = asRecord(payload.issue);
  if (issue && issue.pull_request && typeof issue.number === "number" && Number.isInteger(issue.number) && issue.number > 0) {
    return `${fullName}#${issue.number}`;
  }

  for (const key of ["check_run", "check_suite", "workflow_run"] as const) {
    const container = asRecord(payload[key]);
    const prs = container?.pull_requests;
    if (Array.isArray(prs) && prs.length > 0) {
      const first = asRecord(prs[0]);
      if (typeof first?.number === "number" && Number.isInteger(first.number) && first.number > 0) {
        return `${fullName}#${first.number}`;
      }
    }
  }

  return null;
}

/** Extract `${channel}:${thread_ts || ts}` from a Slack Events API payload when present. */
export function extractSlackExternalId(payload: Record<string, unknown>): string | null {
  const ev = asRecord(payload.event);
  if (!ev) return null;
  const item = asRecord(ev.item);
  const channel =
    typeof ev.channel === "string" && ev.channel.trim()
      ? ev.channel.trim()
      : typeof item?.channel === "string" && item.channel.trim()
        ? item.channel.trim()
        : "";
  const threadTs =
    typeof ev.thread_ts === "string" && ev.thread_ts.trim()
      ? ev.thread_ts.trim()
      : typeof ev.ts === "string" && ev.ts.trim()
        ? ev.ts.trim()
        : typeof item?.ts === "string" && item.ts.trim()
          ? item.ts.trim()
          : "";
  if (!channel || !threadTs) return null;
  return `${channel}:${threadTs}`;
}

/** Read raw request body bytes once, rejecting payloads over `maxBytes`. */
async function readRawBody(req: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const clHeader = req.headers.get("content-length");
  if (clHeader) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) return "too_large";
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function captureSafeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (!DROPPED_HEADERS.has(key) && !key.startsWith("x-helm-")) out[key] = value;
  });
  return out;
}

function parseStrictJsonObject(rawText: string, contentType: string): Record<string, unknown> | null {
  if (!rawText.trim()) return {};
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(rawText);
    const wrapped = form.get("payload");
    if (typeof wrapped === "string") {
      try {
        return asRecord(JSON.parse(wrapped));
      } catch {
        return null;
      }
    }
    return Object.fromEntries(form);
  }
  try {
    return asRecord(JSON.parse(rawText));
  } catch {
    return null;
  }
}

function parseGenericPayload(rawText: string, contentType: string): Record<string, unknown> {
  if (rawText.length === 0) return {};
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = Object.fromEntries(new URLSearchParams(rawText));
    if (typeof form.payload === "string") {
      try {
        const inner = asRecord(JSON.parse(form.payload));
        if (inner) return inner;
      } catch {
        // fall back to form fields
      }
    }
    return form;
  }
  try {
    const parsed = JSON.parse(rawText) as unknown;
    const rec = asRecord(parsed);
    return rec ?? { body: parsed };
  } catch {
    return { raw: rawText };
  }
}

/** The secret as a bearer token, or as the password of `https://any:<secret>@hub/...`. */
function hasSecret(authorization: string | null, secret: string): boolean {
  const [scheme, value] = (authorization ?? "").trim().split(/\s+/, 2);
  if (!scheme || !value) return false;
  if (scheme.toLowerCase() === "bearer") return constantTimeEquals(value, secret);
  if (scheme.toLowerCase() !== "basic") return false;
  const pair = Buffer.from(value, "base64").toString("utf8");
  return constantTimeEquals(pair.slice(pair.indexOf(":") + 1), secret);
}

function verifyHmacHeader(headerValue: string | null, secret: string, rawBytes: Uint8Array, requireSha256Prefix: boolean): boolean {
  const sig = headerValue?.trim() ?? "";
  if (!sig) return false;
  const expectedHex = hmacSha256Hex(secret, rawBytes).toLowerCase();
  const normalizedSig = sig.toLowerCase();
  if (requireSha256Prefix) {
    return constantTimeEquals(normalizedSig, `sha256=${expectedHex}`);
  }
  return constantTimeEquals(normalizedSig, `sha256=${expectedHex}`) || constantTimeEquals(normalizedSig, expectedHex);
}

function verifySlackSignature(headers: Headers, secret: string, rawBytes: Uint8Array, nowSec: number = Math.floor(Date.now() / 1000)): boolean {
  const tsHeader = headers.get("x-slack-request-timestamp")?.trim() ?? "";
  const sigHeader = headers.get("x-slack-signature")?.trim() ?? "";
  if (!tsHeader || !sigHeader || !/^\d+$/.test(tsHeader)) return false;
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > SLACK_MAX_TIMESTAMP_SKEW_SEC) return false;
  const digest = createHmac("sha256", secret).update(`v0:${tsHeader}:`).update(rawBytes).digest("hex");
  return constantTimeEquals(sigHeader.toLowerCase(), `v0=${digest.toLowerCase()}`);
}

/** What one delivery means: an answer to give right away, or an event to queue. */
type Taken = Response | { topic: string; source: string; linkKind: string; externalId: string | null; dedupeKey: string | null; payload: Record<string, unknown>; status: 200 | 202; /** The dedupe key of the same thing under another topic. */ otherCopy?: string };

function takeGithub(c: Context, webhook: HubWebhookRecord, body: Uint8Array): Taken {
  if (!verifyHmacHeader(c.req.header("x-hub-signature-256") ?? null, webhook.secret, body, true)) return c.json({ error: "invalid github webhook signature" }, 401);
  const name = (c.req.header("x-github-event") ?? "").trim().toLowerCase() || "event";
  if (name === "ping") return c.json({ ok: true, pong: true });
  const payload = parseStrictJsonObject(new TextDecoder().decode(body), c.req.header("content-type") ?? "");
  if (!payload) return c.json({ error: "invalid JSON payload" }, 400);
  const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
  const merged = name === "pull_request" && action === "closed" && asRecord(payload.pull_request)?.merged === true;
  return {
    topic: ["github", name, merged ? "merged" : action].filter(Boolean).join("."), source: "github", linkKind: "github_pr",
    externalId: extractGithubPrExternalId(payload), dedupeKey: c.req.header("x-github-delivery") ?? null, payload, status: 202,
  };
}

function takeSlack(c: Context, webhook: HubWebhookRecord, body: Uint8Array): Taken {
  if (!verifySlackSignature(c.req.raw.headers, webhook.secret, body)) return c.json({ error: "invalid slack webhook signature" }, 401);
  const payload = parseStrictJsonObject(new TextDecoder().decode(body), c.req.header("content-type") ?? "");
  if (!payload) return c.json({ error: "invalid JSON payload" }, 400);
  if (payload.type === "url_verification" && typeof payload.challenge === "string") return c.json({ challenge: payload.challenge });
  const message = asRecord(payload.event);
  const type = [message?.type, payload.type].find((v): v is string => typeof v === "string" && !!v.trim())?.trim() ?? "event";
  // Slack sends a mention twice, as `message` and as `app_mention`, each with an id of its own. Both have their topic, and
  // the second one names the first, so that one computer answers the two.
  const twice = (type === "message" || type === "app_mention") && !message?.subtype && typeof message?.channel === "string" && typeof message.ts === "string";
  const key = (of: string) => `${of}:${message!.channel}:${message!.ts}`;
  return {
    topic: `slack.${type}`, source: "slack", linkKind: "slack_thread", externalId: extractSlackExternalId(payload),
    dedupeKey: twice ? key(type) : typeof payload.event_id === "string" ? payload.event_id : null, payload, status: 200,
    ...(twice && { otherCopy: key(type === "message" ? "app_mention" : "message") }),
  };
}

function takeGeneric(c: Context, webhook: HubWebhookRecord, body: Uint8Array): Taken {
  const signature = c.req.header(webhook.signatureHeader ?? "x-helm-signature") ?? null;
  if (!hasSecret(c.req.header("authorization") ?? null, webhook.secret) && !verifyHmacHeader(signature, webhook.secret, body, false)) {
    return c.json({ error: "invalid webhook signature or authorization" }, 401);
  }
  const payload = parseGenericPayload(new TextDecoder().decode(body), c.req.header("content-type") ?? "");
  const tail = new URL(c.req.url).pathname.split("/").slice(3).map((s) => { try { return decodeURIComponent(s); } catch { return s; } }).filter((s) => TOPIC_SEGMENT_RE.test(s));
  const dedupeKey = ["idempotency-key", "x-delivery-id", "x-webhook-dedupe-key", "x-event-dedupe-key", "x-helm-dedupe-key"].map((name) => c.req.header(name)).find(Boolean) ?? null;
  return {
    topic: [webhook.defaultTopic, ...tail].join("."), source: "webhook", linkKind: webhook.linkKind ?? "webhook",
    externalId: extractDotPath(payload, webhook.externalIdPath), dedupeKey, payload, status: 202,
  };
}

export function webhookRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const missing = (c: Context) => c.json({ error: "webhook not found" }, 404);
  const reveal = (webhook: HubWebhookRecord): HubWebhookWithSecret =>
    ({ webhook: toPublicWebhook(webhook, ctx.publicUrl), ...(webhook.kind !== "slack" && { secret: webhook.secret }) });

  app.use("/api/webhooks/*", async (c, next) => { await next(); c.header("Cache-Control", "no-store"); });

  app.get("/api/webhooks", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    return c.json({ webhooks: ctx.store.listWebhooks(user.id).map((w) => toPublicWebhook(w, ctx.publicUrl)) });
  });

  app.post("/api/webhooks", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, CreateBodySchema);
    if (!body.ok) return body.response;
    const { slackSecret, ...input } = body.data;
    return c.json(reveal(ctx.store.createWebhook({
      ...input, userId: user.id, secret: slackSecret ?? makeSecret(),
      signatureHeader: input.signatureHeader?.toLowerCase(),
      ...(input.kind === "generic" && { defaultTopic: input.defaultTopic || topicOf(input.name) }),
    })), 201);
  });

  app.patch("/api/webhooks/:id", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, UpdateBodySchema);
    if (!body.ok) return body.response;
    const webhook = ctx.store.updateWebhook(user.id, c.req.param("id"), body.data);
    return webhook ? c.json({ webhook: toPublicWebhook(webhook, ctx.publicUrl) }) : missing(c);
  });

  app.post("/api/webhooks/:id/secret", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, NewSecretBodySchema);
    if (!body.ok) return body.response;
    const current = ctx.store.getWebhook(user.id, c.req.param("id"));
    if (!current) return missing(c);
    if ((current.kind === "slack") !== (body.data.slackSecret !== undefined)) return c.json({ error: "a Slack webhook, and only that, takes Slack's signing secret" }, 400);
    return c.json(reveal(ctx.store.updateWebhook(user.id, current.id, { secret: body.data.slackSecret ?? makeSecret() })!));
  });

  app.delete("/api/webhooks/:id", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const id = c.req.param("id");
    if (principal.kind === "user" && ctx.store.deleteWebhook(principal.user.id, id)) return c.json({ ok: true });
    const deleted = isAdmin(principal) ? ctx.store.deleteAnyWebhook(id) : null;
    if (!deleted) return missing(c);
    ctx.auth.audit(c, "Deleted a webhook", { user: ctx.store.getUser(deleted.userId), detail: deleted.name });
    return c.json({ ok: true });
  });

  const receive = async (c: Context<HubEnv>) => {
    const webhook = ctx.store.getWebhookByAddress(c.req.param("address") ?? "");
    if (!webhook) return c.json({ error: "unknown webhook" }, 404);
    const body = await readRawBody(c.req.raw, ctx.maxWebhookBytes);
    if (body === "too_large") return c.json({ error: `payload exceeds ${ctx.maxWebhookBytes} bytes` }, 413);
    const taken = { github: takeGithub, slack: takeSlack, generic: takeGeneric }[webhook.kind](c, webhook, body);
    if (taken instanceof Response) return taken;
    const other = taken.otherCopy && ctx.store.findEvent(webhook.id, taken.otherCopy);
    const { event, duplicate } = ctx.store.enqueueEvent({
      userId: webhook.userId,
      webhookId: webhook.id,
      topic: taken.topic.slice(0, 200),
      source: taken.source,
      payload: taken.payload,
      headers: {
        ...captureSafeHeaders(c.req.raw.headers),
        "x-helm-webhook-id": webhook.id,
        "x-helm-webhook-name": webhook.name,
        "x-helm-webhook-kind": webhook.kind,
        "x-helm-link-kind": taken.linkKind,
        ...(taken.externalId && { "x-helm-external-id": taken.externalId }),
        ...(other && { "x-helm-same-as": other.id }),
      },
      dedupeKey: taken.dedupeKey?.trim().slice(0, 200) || null,
    });
    return c.json({ ok: true, deduped: duplicate, eventId: event.id, topic: event.topic }, taken.status);
  };
  app.post("/webhooks/:address", receive);
  app.post("/webhooks/:address/*", receive);

  return app;
}
