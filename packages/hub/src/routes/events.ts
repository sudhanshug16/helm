import { HubEventClaimRequestSchema, HubEventClaimResponseSchema, type HubQueuedEvent } from "@helm/protocol";
import { Hono } from "hono";
import { z } from "zod";
import { principalUser, requireUser, type HubEnv } from "../auth";
import type { StoredHubEvent } from "../db";
import { intParam, parseJsonBody, type HubContext } from "../context";

/**
 * The queue of what a user's webhooks took in (see `webhooks.ts`). Their computers poll `GET /api/events/poll`, ack with
 * `POST /api/events/ack`, and claim an event with `POST /api/events/:id/claim`, so that it is handled once.
 */

export const MAX_POLL_LIMIT = 100;
const DEFAULT_POLL_LIMIT = 50;

export const toQueuedEvent = (e: StoredHubEvent): HubQueuedEvent => ({
  seq: e.seq,
  id: e.id,
  topic: e.topic,
  source: e.source,
  webhookId: e.webhookId,
  payload: e.payload,
  headers: e.headers,
  dedupeKey: e.dedupeKey ?? null,
  receivedAt: e.receivedAt,
});

const AckSchema = z.object({ deviceId: z.string().trim().min(1), lastSeq: z.number().int().nonnegative() });

export function eventRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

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
    const event = ctx.store.getEvent(user.id, c.req.param("eventId"));
    if (!event) return c.json({ error: "event not found" }, 404);
    return c.json(HubEventClaimResponseSchema.parse(ctx.store.claimEvent({ ...body.data, eventId: event.id })));
  });

  app.post("/api/events/:eventId/release", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, HubEventClaimRequestSchema);
    if (!body.ok) return body.response;
    const event = ctx.store.getEvent(user.id, c.req.param("eventId"));
    if (!event) return c.json({ error: "event not found" }, 404);
    return c.json({ ok: true, released: ctx.store.releaseClaim({ ...body.data, eventId: event.id }) });
  });

  /** The user's own recent events, for the dashboard. The bootstrap admin key has none. */
  app.get("/api/events/recent", ctx.auth.requireAuth(), (c) => {
    const user = principalUser(c.get("principal"));
    const limit = Math.max(1, intParam(c.req.query("limit"), 50, 200));
    return c.json({ events: user ? ctx.store.recentEvents(user.id, limit).map((e) => ({ ...toQueuedEvent(e), claims: e.claims })) : [] });
  });

  return app;
}
