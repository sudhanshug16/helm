import { createHmac, randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { constantTimeEquals, isAdmin, type HubEnv, type Principal } from "../auth";
import { parseJsonBody, type HubContext } from "../context";
import {
  HUB_WEBHOOK_SLUG_RE,
  toPublicWebhookSource,
  type HubWebhookSourceRecord,
} from "../db";

/**
 * Durable named webhook sources & public ingress:
 *
 * Authenticated CRUD:
 *   GET    /api/webhook-sources
 *   POST   /api/webhook-sources
 *   PATCH  /api/webhook-sources/:id
 *   DELETE /api/webhook-sources/:id
 *
 * Public Durable Ingress (verified on Hub, queued in `hub_events` until pods claim):
 *   POST   /webhooks/:slug
 *   POST   /webhooks/:slug/*
 */

const SLACK_MAX_TIMESTAMP_SKEW_SEC = 300;
const TOPIC_SEGMENT_RE = /^[A-Za-z0-9._:@-]+$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** Headers that must never be persisted into `hub_events.headers_json`. */
const DROPPED_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-subscription-key",
  "x-webhook-secret",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
]);

const WebhookKindSchema = z.enum(["github", "slack", "generic"]);
const WebhookScopeSchema = z.enum(["personal", "shared"]);

const OptionalTrimmedSlug = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z
    .string()
    .trim()
    .toLowerCase()
    .regex(HUB_WEBHOOK_SLUG_RE, "slug must match /^[a-z0-9][a-z0-9_-]{1,63}$/")
    .optional(),
);

const SafeExternalIdPathSchema = z
  .string()
  .trim()
  .max(200)
  .refine((p) => p === "" || isSafeExternalIdPath(p), "externalIdPath contains an invalid or forbidden segment");

const SafeSignatureHeaderSchema = z
  .string()
  .trim()
  .max(120)
  .refine((h) => h === "" || HEADER_NAME_RE.test(h), "signatureHeader must be a valid HTTP header name");

const CreateWebhookSourceBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: OptionalTrimmedSlug,
  kind: WebhookKindSchema,
  scope: WebhookScopeSchema.optional(),
  secret: z.string().max(512).optional(),
  generateSecret: z.boolean().optional(),
  signatureHeader: SafeSignatureHeaderSchema.optional(),
  defaultTopic: z.string().trim().max(200).optional(),
  linkKind: z.string().trim().max(64).optional(),
  externalIdPath: SafeExternalIdPathSchema.optional(),
  enabled: z.boolean().default(true),
});

const PatchWebhookSourceBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  secret: z.string().max(512).nullable().optional(),
  signatureHeader: SafeSignatureHeaderSchema.nullable().optional(),
  defaultTopic: z.string().trim().max(200).optional(),
  linkKind: z.string().trim().max(64).nullable().optional(),
  externalIdPath: SafeExternalIdPathSchema.nullable().optional(),
});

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

/** Auto-generate a valid webhook slug (`HUB_WEBHOOK_SLUG_RE`) from a human name. */
export function slugifyWebhookName(name: string): string {
  let base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .replace(/-{2,}/g, "-");
  if (!base || !/^[a-z0-9]/.test(base)) {
    base = `wh-${base.replace(/^[-_]+/, "")}`;
  }
  base = base.slice(0, 64).replace(/[-_]+$/g, "");
  if (base.length < 2) {
    base = `${base || "w"}-${randomBytes(3).toString("hex")}`;
  }
  return base;
}

/** Generate a cryptographically strong signing secret for a webhook source. */
export const generateWebhookSecret = (): string => `whsec_${randomBytes(24).toString("base64url")}`;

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
    if (!DROPPED_HEADERS.has(key)) out[key] = value;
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

function verifyBearerSecret(authHeader: string | null, secret: string): boolean {
  if (!authHeader) return false;
  const trimmed = authHeader.trim();
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx <= 0) return false;
  const scheme = trimmed.slice(0, spaceIdx).toLowerCase();
  const token = trimmed.slice(spaceIdx).trim();
  if (scheme !== "bearer" || !token) return false;
  return constantTimeEquals(token, secret);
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

function canManageSource(principal: Principal, source: HubWebhookSourceRecord): boolean {
  if (isAdmin(principal)) return true;
  return source.scope === "personal" && principal.kind === "user" && source.userId === principal.user.id;
}

export function webhookRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  // -- authenticated CRUD ---------------------------------------------------

  app.get("/api/webhook-sources", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const rows = isAdmin(principal)
      ? ctx.store.listWebhookSources({ includeAll: true })
      : ctx.store.listWebhookSources({ userId: principal.kind === "user" ? principal.user.id : null });
    return c.json({ sources: rows.map((s) => toPublicWebhookSource(s, ctx.publicUrl)) });
  });

  app.post("/api/webhook-sources", ctx.auth.requireAuth(), async (c) => {
    const principal = c.get("principal");
    const body = await parseJsonBody(c, CreateWebhookSourceBodySchema);
    if (!body.ok) return body.response;
    const input = body.data;

    const scope = input.scope ?? (principal.kind === "admin" ? "shared" : "personal");
    if (scope === "shared" && !isAdmin(principal)) {
      return c.json({ error: "admin access required for shared webhook sources" }, 403);
    }
    if (scope === "personal" && principal.kind === "admin") {
      return c.json({ error: "personal webhook sources require a user API key (use scope 'shared' for the bootstrap admin key)" }, 403);
    }

    let slug: string;
    if (input.slug) {
      slug = input.slug;
      if (ctx.store.getWebhookSourceBySlug(slug)) {
        return c.json({ error: `a webhook source with slug '${slug}' already exists` }, 409);
      }
    } else {
      const base = slugifyWebhookName(input.name);
      slug = base;
      if (ctx.store.getWebhookSourceBySlug(slug)) {
        const suffix = randomBytes(3).toString("hex");
        const trimmedBase = base.slice(0, Math.max(2, 64 - suffix.length - 1)).replace(/[-_]+$/g, "");
        slug = `${trimmedBase || "wh"}-${suffix}`;
      }
    }

    const rawSecret =
      input.secret && input.secret.length > 0
        ? input.secret
        : input.generateSecret
          ? generateWebhookSecret()
          : null;

    const created = ctx.store.createWebhookSource({
      slug,
      name: input.name,
      kind: input.kind,
      scope,
      userId: scope === "personal" && principal.kind === "user" ? principal.user.id : null,
      secret: rawSecret,
      signatureHeader: input.signatureHeader || null,
      defaultTopic: input.defaultTopic ?? "",
      linkKind: input.linkKind || null,
      externalIdPath: input.externalIdPath || null,
      enabled: input.enabled,
    });

    return c.json(
      {
        source: toPublicWebhookSource(created, ctx.publicUrl),
        ...(rawSecret ? { secret: rawSecret } : {}),
      },
      201,
    );
  });

  app.patch("/api/webhook-sources/:id", ctx.auth.requireAuth(), async (c) => {
    const principal = c.get("principal");
    const existing = ctx.store.getWebhookSourceById(c.req.param("id"));
    if (!existing) return c.json({ error: "webhook source not found" }, 404);
    if (!canManageSource(principal, existing)) return c.json({ error: "forbidden" }, 403);

    const body = await parseJsonBody(c, PatchWebhookSourceBodySchema);
    if (!body.ok) return body.response;
    const patch = body.data;

    const updated = ctx.store.updateWebhookSource(existing.id, {
      name: patch.name,
      enabled: patch.enabled,
      secret: patch.secret,
      signatureHeader: patch.signatureHeader,
      defaultTopic: patch.defaultTopic,
      linkKind: patch.linkKind,
      externalIdPath: patch.externalIdPath,
    });
    return c.json({ source: updated ? toPublicWebhookSource(updated, ctx.publicUrl) : null });
  });

  app.delete("/api/webhook-sources/:id", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const existing = ctx.store.getWebhookSourceById(c.req.param("id"));
    if (!existing) return c.json({ error: "webhook source not found" }, 404);
    if (!canManageSource(principal, existing)) return c.json({ error: "forbidden" }, 403);

    ctx.store.deleteWebhookSource(existing.id);
    return c.json({ ok: true });
  });

  // -- public durable ingress -----------------------------------------------

  async function handleIngress(c: Context<HubEnv>) {
    const rawSlugParam = c.req.param("slug") ?? "";
    const slug = rawSlugParam.trim().toLowerCase();
    const source = slug ? ctx.store.getWebhookSourceBySlug(slug) : null;
    if (!source || !source.enabled) {
      return c.json({ error: "unknown webhook" }, 404);
    }

    if (source.scope === "personal") {
      const owner = source.userId ? ctx.store.getUser(source.userId) : null;
      if (!owner || owner.disabled) {
        return c.json({ error: "unknown webhook" }, 404);
      }
    }

    const rawBytes = await readRawBody(c.req.raw, ctx.maxWebhookBytes);
    if (rawBytes === "too_large") {
      return c.json({ error: `payload exceeds ${ctx.maxWebhookBytes} bytes` }, 413);
    }
    const rawText = new TextDecoder().decode(rawBytes);
    const contentType = c.req.header("content-type") ?? "";
    const targetUserId = source.scope === "shared" ? null : source.userId;

    // 1. GitHub
    if (source.kind === "github") {
      if (source.secret && !verifyHmacHeader(c.req.header("x-hub-signature-256") ?? null, source.secret, rawBytes, true)) {
        return c.json({ error: "invalid github webhook signature" }, 401);
      }

      const ghEvent = (c.req.header("x-github-event") ?? "").trim().toLowerCase();
      const ghDelivery = (c.req.header("x-github-delivery") ?? "").trim();

      if (ghEvent === "ping") {
        return c.json({ ok: true, pong: true }, 200);
      }

      const payload = parseStrictJsonObject(rawText, contentType);
      if (!payload) {
        return c.json({ error: "invalid JSON payload" }, 400);
      }

      const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
      const pr = asRecord(payload.pull_request);
      const eventName = ghEvent || "event";
      const topic =
        eventName === "pull_request" && action === "closed" && pr?.merged === true
          ? "github.pull_request.merged"
          : action
            ? `github.${eventName}.${action}`
            : `github.${eventName}`;

      const externalId = extractGithubPrExternalId(payload);
      const headers = captureSafeHeaders(c.req.raw.headers);
      headers["x-helm-webhook-slug"] = source.slug;
      headers["x-helm-webhook-kind"] = "github";
      headers["x-helm-link-kind"] = source.linkKind || "github_pr";
      if (externalId) headers["x-helm-external-id"] = externalId;
      if (ghEvent) headers["x-github-event"] = ghEvent;
      if (ghDelivery) headers["x-github-delivery"] = ghDelivery;

      const { event, duplicate } = ctx.store.enqueueEvent({
        userId: targetUserId,
        scope: source.scope,
        topic: topic.slice(0, 200),
        source: "github",
        sourceId: source.id,
        payload,
        headers,
        dedupeKey: ghDelivery ? ghDelivery.slice(0, 200) : null,
      });

      return c.json({ ok: true, queued: true, deduped: duplicate, eventId: event.id, seq: event.seq, topic: event.topic }, 202);
    }

    // 2. Slack Events API
    if (source.kind === "slack") {
      if (source.secret && !verifySlackSignature(c.req.raw.headers, source.secret, rawBytes)) {
        return c.json({ error: "invalid slack webhook signature" }, 401);
      }

      const payload = parseStrictJsonObject(rawText, contentType);
      if (!payload) {
        return c.json({ error: "invalid JSON payload" }, 400);
      }

      if (payload.type === "url_verification" && typeof payload.challenge === "string") {
        return c.json({ challenge: payload.challenge }, 200);
      }

      const evObj = asRecord(payload.event);
      const eventType =
        typeof evObj?.type === "string" && evObj.type.trim()
          ? evObj.type.trim()
          : typeof payload.type === "string" && payload.type.trim()
            ? payload.type.trim()
            : "event";
      const topic = `slack.${eventType}`.slice(0, 200);
      const externalId = extractSlackExternalId(payload);

      const headers = captureSafeHeaders(c.req.raw.headers);
      headers["x-helm-webhook-slug"] = source.slug;
      headers["x-helm-webhook-kind"] = "slack";
      headers["x-helm-link-kind"] = source.linkKind || "slack_thread";
      if (externalId) headers["x-helm-external-id"] = externalId;

      const dedupeKey =
        typeof payload.event_id === "string" && payload.event_id.trim()
          ? payload.event_id.trim().slice(0, 200)
          : null;

      const { event, duplicate } = ctx.store.enqueueEvent({
        userId: targetUserId,
        scope: source.scope,
        topic,
        source: "slack",
        sourceId: source.id,
        payload,
        headers,
        dedupeKey,
      });

      return c.json({ ok: true, queued: true, deduped: duplicate, eventId: event.id, seq: event.seq, topic: event.topic }, 200);
    }

    // 3. Generic Webhook Source
    if (source.secret) {
      const sigHeader = source.signatureHeader || "x-helm-signature";
      const bearerOk = verifyBearerSecret(c.req.header("authorization") ?? null, source.secret);
      const hmacOk = verifyHmacHeader(c.req.header(sigHeader) ?? null, source.secret, rawBytes, false);
      if (!bearerOk && !hmacOk) {
        return c.json({ error: "invalid webhook signature or authorization" }, 401);
      }
    }

    const payload = parseGenericPayload(rawText, contentType);

    const url = new URL(c.req.url);
    const segmentsAfterWebhooks = url.pathname.replace(/^\/webhooks\//, "").split("/");
    const subSegments = segmentsAfterWebhooks
      .slice(1)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      })
      .filter((s) => s.length > 0 && TOPIC_SEGMENT_RE.test(s));

    const baseTopic = source.defaultTopic || `webhook.${source.slug}`;
    const topic = (subSegments.length > 0 ? `${baseTopic}.${subSegments.join(".")}` : baseTopic).slice(0, 200);

    const extracted = extractDotPath(payload, source.externalIdPath);
    const headers = captureSafeHeaders(c.req.raw.headers);
    headers["x-helm-webhook-slug"] = source.slug;
    headers["x-helm-webhook-kind"] = "generic";
    headers["x-helm-link-kind"] = source.linkKind || "webhook";
    headers["x-helm-external-id"] = extracted || source.slug;

    const dedupeKey =
      (
        c.req.header("idempotency-key") ??
        c.req.header("x-delivery-id") ??
        c.req.header("x-webhook-dedupe-key") ??
        c.req.header("x-event-dedupe-key") ??
        c.req.header("x-helm-dedupe-key")
      )
        ?.trim()
        .slice(0, 200) || null;

    const { event, duplicate } = ctx.store.enqueueEvent({
      userId: targetUserId,
      scope: source.scope,
      topic,
      source: source.slug,
      sourceId: source.id,
      payload,
      headers,
      dedupeKey,
    });

    return c.json({ ok: true, queued: true, deduped: duplicate, eventId: event.id, seq: event.seq, topic: event.topic }, 202);
  }

  app.post("/webhooks/:slug", handleIngress);
  app.post("/webhooks/:slug/*", handleIngress);

  return app;
}
