import { HubEventsDoneRequest, type HubQueuedEvent } from "@helm/protocol";
import { Hono } from "hono";
import { principalUser, requireUser, type HubEnv } from "../auth";
import type { StoredHubEvent } from "../db";
import { intParam, parseJsonBody, type HubContext } from "../context";

/**
 * What a user's webhooks took in (see `webhooks.ts`). One of their computers asks for what waits (`GET /api/events/poll`),
 * writes what follows from it, and when the Hub has that, says that the events are done (`POST /api/events/done`). If it
 * goes away before that, the next one gets them again and writes the same.
 */

export const MAX_POLL_LIMIT = 100;
const DEFAULT_POLL_LIMIT = 50;

export const toQueuedEvent = ({ userId: _user, doneAt: _done, ...event }: StoredHubEvent): HubQueuedEvent => event;

export function eventRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  app.get("/api/events/poll", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const { events, remainingCount } = ctx.store.waitingEvents(user.id, Math.max(1, intParam(c.req.query("limit"), DEFAULT_POLL_LIMIT, MAX_POLL_LIMIT)));
    return c.json({ events: events.map(toQueuedEvent), remainingCount });
  });

  app.post("/api/events/done", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, HubEventsDoneRequest);
    return body.ok ? c.json({ done: ctx.store.eventsDone(user.id, body.data.ids) }) : body.response;
  });

  /** The user's own recent events, for the dashboard. The bootstrap admin key has none. */
  app.get("/api/events/recent", ctx.auth.requireAuth(), (c) => {
    const user = principalUser(c.get("principal"));
    const limit = Math.max(1, intParam(c.req.query("limit"), 50, 200));
    return c.json({ events: user ? ctx.store.recentEvents(user.id, limit).map((e) => ({ ...toQueuedEvent(e), doneAt: e.doneAt })) : [] });
  });

  return app;
}
