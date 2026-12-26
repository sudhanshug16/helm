import { HubEventClaimRequestSchema, HubEventClaimResponseSchema, type HubQueuedEvent } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { constantTimeEquals, isAdmin, requireUser, type HubEnv } from "../auth";
import type { StoredHubEvent } from "../db";
import { intParam, parseJsonBody, type HubContext } from "../context";

/**
 * Universal webhook ingress + durable event queue.
 *
 *   POST /hooks/<webhookToken>[/<topic/path>]     → personal event for that user
 *   POST /hooks/org/<orgToken>[/<topic/path>]     → shared event for every org user
 *
 * The topic is the trailing path with `/` turned into `.` (so
 * `/hooks/<t>/noscrubs/scrubber.deactivated` → `noscrubs.scrubber.deactivated`),
 * falling back to `?topic=` and then `"default"`. `X-Helm-Dedupe-Key`
 * collapses duplicate deliveries.
 *
 * Pods poll `GET /api/events/poll`, ack with `POST /api/events/ack`, and
 * claim shared events per automation with `POST /api/events/:id/claim`.
 */

export const MAX_POLL_LIMIT = 100;
const DEFAULT_POLL_LIMIT = 50;

/** Request headers never persisted with an event. */
const DROPPED_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-subscription-key",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
]);

const TOPIC_SEGMENT_RE = /^[A-Za-z0-9._:@-]+$/;

/** Derive the event topic + source from the trailing path / query / headers. */
export function deriveTopic(trailing: string, query: URLSearchParams, headers: Headers): { topic: string; source: string } {
  const segments = trailing
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .filter((s) => s.length > 0 && TOPIC_SEGMENT_RE.test(s));
  const topic = segments.length > 0 ? segments.join(".") : query.get("topic")?.trim() || "default";
  const source =
    query.get("source")?.trim() ||
    headers.get("x-helm-source")?.trim() ||
    (segments.length > 1 ? (segments[0] as string) : "webhook");
  return { topic: topic.slice(0, 200), source: source.slice(0, 100) };
}

async function readPayload(req: Request, maxBytes: number): Promise<Record<string, unknown> | "too_large"> {
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) return "too_large";
  if (buf.byteLength === 0) return {};
  const text = new TextDecoder().decode(buf);
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = Object.fromEntries(new URLSearchParams(text));
    // GitHub / Slack style: a single `payload` field holding JSON.
    if (typeof form.payload === "string") {
      try {
        const inner = JSON.parse(form.payload) as unknown;
        if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner as Record<string, unknown>;
      } catch {
        // keep the raw form
      }
    }
    return form;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { body: parsed };
  } catch {
    return { raw: text };
  }
}

function captureHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (!DROPPED_HEADERS.has(key)) out[key] = value;
  });
  return out;
}

export const toQueuedEvent = (e: StoredHubEvent): HubQueuedEvent => ({
  seq: e.seq,
  id: e.id,
  topic: e.topic,
  source: e.source,
  scope: e.scope,
  payload: e.payload,
  headers: e.headers,
  dedupeKey: e.dedupeKey ?? null,
  receivedAt: e.receivedAt,
});

const AckSchema = z.object({ deviceId: z.string().trim().min(1), lastSeq: z.number().int().nonnegative() });

export function eventRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  async function ingest(c: Context, target: { userId: string | null; scope: "personal" | "shared" }, prefix: string) {
    const url = new URL(c.req.url);
    const trailing = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
    const { topic, source } = deriveTopic(trailing, url.searchParams, c.req.raw.headers);
    const payload = await readPayload(c.req.raw, ctx.maxWebhookBytes);
    if (payload === "too_large") return c.json({ error: `payload exceeds ${ctx.maxWebhookBytes} bytes` }, 413);
    const dedupe =
      (
        c.req.header("x-webhook-dedupe-key") ??
        c.req.header("x-event-dedupe-key") ??
        c.req.header("idempotency-key") ??
        c.req.header("x-helm-dedupe-key")
      )
        ?.trim()
        .slice(0, 200) || null;
    const { event, duplicate } = ctx.store.enqueueEvent({
      userId: target.userId,
      scope: target.scope,
      topic,
      source,
      payload,
      headers: captureHeaders(c.req.raw.headers),
      dedupeKey: dedupe,
    });
    return c.json({ ok: true, id: event.id, seq: event.seq, topic: event.topic, scope: event.scope, duplicate }, duplicate ? 200 : 202);
  }

  // Org routes first so `/hooks/org/...` never resolves as a personal token named "org".
  const orgHandler = (c: Context) => {
    const token = c.req.param("orgToken") ?? "";
    if (!constantTimeEquals(token, ctx.orgHookToken)) return c.json({ error: "unknown webhook" }, 404);
    return ingest(c, { userId: null, scope: "shared" }, `/hooks/org/${token}`);
  };
  app.post("/hooks/org/:orgToken", orgHandler);
  app.post("/hooks/org/:orgToken/*", orgHandler);

  const userHandler = (c: Context) => {
    const token = c.req.param("webhookToken") ?? "";
    const user = ctx.store.getUserByWebhookToken(token);
    if (!user || user.disabled) return c.json({ error: "unknown webhook" }, 404);
    return ingest(c, { userId: user.id, scope: "personal" }, `/hooks/${token}`);
  };
  app.post("/hooks/:webhookToken", userHandler);
  app.post("/hooks/:webhookToken/*", userHandler);

  // -- pod-facing queue API -------------------------------------------------

  app.get("/api/events/poll", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const deviceId = c.req.query("deviceId")?.trim();
    if (!deviceId) return c.json({ error: "deviceId is required" }, 400);
    const afterSeq = intParam(c.req.query("afterSeq") ?? c.req.query("after"), 0);
    const limit = Math.max(1, intParam(c.req.query("limit"), DEFAULT_POLL_LIMIT, MAX_POLL_LIMIT));
    const cursor = ctx.store.getCursor(user.id, deviceId);
    const effectiveAfterSeq = Math.max(afterSeq, cursor);
    const { events, remainingCount } = ctx.store.pollEvents(user.id, effectiveAfterSeq, limit);
    return c.json({
      events: events.map(toQueuedEvent),
      nextSeq: events.at(-1)?.seq ?? effectiveAfterSeq,
      remainingCount,
      cursor,
    });
  });

  app.post("/api/events/ack", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, AckSchema);
    if (!body.ok) return body.response;
    const lastAckSeq = ctx.store.ackEvents(user.id, body.data.deviceId, body.data.lastSeq);
    return c.json({ ok: true, lastAckSeq });
  });

  app.post("/api/events/:eventId/claim", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, HubEventClaimRequestSchema);
    if (!body.ok) return body.response;
    const event = ctx.store.getEvent(c.req.param("eventId"));
    if (!event || (event.scope !== "shared" && event.userId !== user.id)) return c.json({ error: "event not found" }, 404);
    const claim = ctx.store.claimEvent({ automationId: body.data.automationId, eventId: event.id, userId: user.id, deviceId: body.data.deviceId });
    return c.json(HubEventClaimResponseSchema.parse({ claimed: claim.claimed, claimedBy: claim.claimedByDeviceId }));
  });

  app.post("/api/events/:eventId/release", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, HubEventClaimRequestSchema);
    if (!body.ok) return body.response;
    const event = ctx.store.getEvent(c.req.param("eventId"));
    if (!event || (event.scope !== "shared" && event.userId !== user.id)) return c.json({ error: "event not found" }, 404);
    const released = ctx.store.releaseClaim(body.data.automationId, event.id, user.id, body.data.deviceId);
    return c.json({ ok: true, released });
  });

  /** Recent events feed (dashboard): own + shared, or everything for admins. */
  app.get("/api/events/recent", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const limit = Math.max(1, intParam(c.req.query("limit"), 50, 200));
    const userId = isAdmin(principal) ? null : principal.kind === "user" ? principal.user.id : null;
    const events = ctx.store.recentEvents(userId, limit).map((e) => ({
      ...toQueuedEvent(e),
      userId: e.userId,
      ...(e.sourceId ? { sourceId: e.sourceId } : {}),
      claims: e.claims,
    }));
    return c.json({ events });
  });

  return app;
}
