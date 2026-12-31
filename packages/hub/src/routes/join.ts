import { randomBytes } from "node:crypto";
import { HubInviteAcceptInputSchema, HubInviteSchema, helmJoinUri, type HubInvite, type HubInviteAccepted, type HubPerson } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { issueApiKey, requireUser, sha256Hex, type HubEnv } from "../auth";
import { CONTAINER_KEY } from "../cloud-start";
import { hubId, parseJsonBody, type HubContext } from "../context";
import { createDownloads, systemOf } from "../downloads";
import { joinPageHtml } from "../join-page";

/** How long the QR code on a signed-in computer works. */
const DEVICE_LINK_MS = 10 * 60_000;

/** Shown to someone who joins. */
const hubName = (ctx: HubContext): string => new URL(ctx.publicUrl).host;

/**
 * The page an invite link opens, links that add another device of a person who is signed in, and who has joined.
 * `ask` calls the Hub's own API: the page reads an invite the way the apps do.
 */
export function joinRoutes(ctx: HubContext, ask: (req: Request) => Response | Promise<Response>): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  /* The page. Opening it never uses the link up, since chat apps open links to preview them. */
  const page = async (c: Context<HubEnv>, api: "invites" | "device-links", path: string) => {
    const token = c.req.param("token") ?? "";
    // The caller's headers go along, so limits per address still see the caller.
    const res = await ask(new Request(`${ctx.publicUrl}/api/${api}/${encodeURIComponent(token)}`, { headers: c.req.raw.headers }));
    const parsed = res.ok ? HubInviteSchema.safeParse(await res.json().catch(() => undefined)) : undefined;
    const invite = parsed?.success ? parsed.data : undefined;
    c.header("Cache-Control", "no-store");
    c.header("X-Frame-Options", "DENY");
    c.header("X-Robots-Tag", "noindex");
    // The address holds the token, so no other site may see it.
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (!invite) return c.html(joinPageHtml(), res.status >= 500 ? 503 : 404);
    const link = `${ctx.publicUrl}/join/${path}${token}`;
    return c.html(joinPageHtml({ invite, link, helmUri: helmJoinUri(link), system: systemOf(c.req.header("user-agent") ?? "") }));
  };
  app.get("/join/:token", (c) => page(c, "invites", ""));
  app.get("/join/device/:token", (c) => page(c, "device-links", "device/"));

  const download = createDownloads(ctx.fetch);
  app.get("/download/:system", async (c) => c.redirect(await download(c.req.param("system"))));

  /* Another device of the same person. Kept in memory: a link lives for minutes, and a person has one at a time. */
  const links = new Map<string, { userId: string; keyId: string; expiresAt: number }>();
  const linkFor = (token: string) => {
    const hash = sha256Hex(token);
    const found = links.get(hash);
    const user = found && found.expiresAt > Date.now() ? ctx.store.getUser(found.userId) : null;
    // The link ends with the device that made it.
    const signedOut = !found || ctx.store.getApiKey(found.keyId)?.revokedAt !== null;
    return found && !signedOut && user && !user.disabled ? { hash, user, expiresAt: found.expiresAt } : undefined;
  };
  const gone = (c: Context) => c.json({ error: "this link no longer works" }, 404);

  app.post("/api/me/device-links", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c), principal = c.get("principal");
    if (user instanceof Response || principal.kind !== "user") return user as Response;
    for (const [hash, link] of links) if (link.userId === user.id || link.expiresAt <= Date.now()) links.delete(hash);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + DEVICE_LINK_MS;
    links.set(sha256Hex(token), { userId: user.id, keyId: principal.keyId, expiresAt });
    c.header("Cache-Control", "no-store");
    return c.json({ url: `${ctx.publicUrl}/join/device/${token}`, expiresAt: new Date(expiresAt).toISOString() }, 201);
  });

  app.get("/api/device-links/:token", (c) => {
    const link = linkFor(c.req.param("token"));
    c.header("Cache-Control", "no-store");
    if (!link) return gone(c);
    return c.json({ hubId: hubId(ctx), hubName: hubName(ctx), name: link.user.name, email: link.user.email, expiresAt: new Date(link.expiresAt).toISOString() } satisfies HubInvite);
  });

  app.post("/api/device-links/:token/accept", async (c) => {
    const body = await parseJsonBody(c, HubInviteAcceptInputSchema);
    if (!body.ok) return body.response;
    const link = linkFor(c.req.param("token"));
    c.header("Cache-Control", "no-store");
    if (!link) return gone(c);
    links.delete(link.hash);
    const { key } = issueApiKey(ctx.store, link.user.id, body.data.deviceName);
    return c.json({ hubUrl: ctx.publicUrl, key } satisfies HubInviteAccepted);
  });

  /* Who has joined, who is active and what each person spends. Counts and times only. */
  app.get("/api/admin/people", ctx.auth.requireAdmin(), (c) => {
    c.header("Cache-Control", "no-store");
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const usage = new Map((ctx.store.raw.query(
      `SELECT user_id, MAX(created_at) AS last, SUM(requests) AS requests, SUM(estimated_cost_usd) AS spend30,
         SUM(CASE WHEN created_at >= ? THEN estimated_cost_usd ELSE 0 END) AS spend7
       FROM hub_usage_logs WHERE created_at >= ? GROUP BY user_id`,
    ).all(ago(7), ago(30)) as { user_id: string; last: string; requests: number; spend30: number; spend7: number }[]).map((row) => [row.user_id, row]));
    const keys = ctx.store.listKeys().filter((key) => key.lastUsedAt && !key.label.startsWith(CONTAINER_KEY));
    const pods = new Map(ctx.store.syncCloud.listCloudPods().map((pod) => [pod.userId, pod.status]));
    const people = ctx.store.listUsers().map((user): HubPerson => {
      const own = keys.filter((key) => key.userId === user.id);
      const used = usage.get(user.id);
      return {
        userId: user.id, name: user.name, email: user.email, role: user.role, disabled: user.disabled,
        joinedAt: own.map((key) => key.createdAt).sort()[0] ?? null,
        lastSeenAt: own.map((key) => key.lastUsedAt!).sort().at(-1) ?? null,
        lastAgentUseAt: used?.last ?? null,
        requests30d: used?.requests ?? 0, spend7dUsd: used?.spend7 ?? 0, spend30dUsd: used?.spend30 ?? 0,
        cloudPod: pods.get(user.id) ?? null,
      };
    });
    return c.json({ people });
  });

  return app;
}
