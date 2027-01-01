import { HubInviteAcceptInputSchema, HubInviteReadInputSchema, type HubInvite, type HubPerson, type HubTemplateCommand, type HubUserRole } from "@helm/protocol";
import { Hono } from "hono";
import { acceptInvite, openInvite } from "../accounts";
import type { HubEnv } from "../auth";
import { getCompanyProfile, hubId, parseJsonBody, type HubContext } from "../context";
import { createDownloads, systemOf } from "../downloads";
import { JOIN_PAGE_CSP, renderJoinPage } from "../join-page";
import { filterSetupForRole, getCurrentSetupDoc } from "../setup-git";
import { publicKey } from "./admin";

/** Extract local stdio commands from the Company Setup items visible to the invited person's role. */
function setupCommands(ctx: HubContext, role: HubUserRole): HubTemplateCommand[] {
  const state = getCurrentSetupDoc(ctx);
  const out: HubTemplateCommand[] = [];
  for (const item of filterSetupForRole(state.doc, role)) {
    if (item.kind !== "connection") continue;
    const data = item.data as { transport?: unknown; command?: unknown; args?: unknown };
    if (data.transport === "stdio" && typeof data.command === "string" && data.command.trim()) {
      const args = Array.isArray(data.args) ? data.args.map((a) => String(a)) : [];
      out.push({
        name: item.label,
        command: [data.command.trim(), ...args].join(" "),
      });
    }
  }
  return out;
}

/** What an invite link opens, before anybody is signed in, and who has joined. The links are made in `accounts.ts`. */
export function joinRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  app.get("/join", (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Frame-Options", "DENY");
    c.header("X-Robots-Tag", "noindex");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", JOIN_PAGE_CSP);
    const company = getCompanyProfile(ctx);
    return c.html(renderJoinPage(company.name, systemOf(c.req.header("user-agent") ?? ""), company.icon));
  });

  const download = createDownloads(ctx.fetch);
  app.get("/download/:system", async (c) => c.redirect(await download(c.req.param("system"))));

  /** Who a link is for. Does not use it up. */
  app.post("/api/invites/read", async (c) => {
    const body = await parseJsonBody(c, HubInviteReadInputSchema);
    if (!body.ok) return body.response;
    c.header("Cache-Control", "no-store");
    const opened = openInvite(ctx, body.data.token);
    if ("error" in opened) return c.json(opened, 410);
    const company = getCompanyProfile(ctx);
    const inviteRole: HubUserRole =
      opened.user.role === "admin" ? "admin" : opened.user.role === "editor" ? "editor" : "person";
    return c.json({
      hubId: hubId(ctx),
      hubName: company.name,
      ...(company.icon ? { hubIcon: company.icon } : {}),
      email: opened.user.email,
      name: opened.user.name,
      expiresAt: opened.invite.expiresAt,
      commands: setupCommands(ctx, inviteRole),
    } satisfies HubInvite);
  });

  app.post("/api/invites/accept", async (c) => {
    const body = await parseJsonBody(c, HubInviteAcceptInputSchema);
    if (!body.ok) return body.response;
    c.header("Cache-Control", "no-store");
    const accepted = acceptInvite(ctx, body.data.token, body.data.deviceName);
    if ("error" in accepted) return c.json(accepted, 410);
    return c.json({ hubUrl: ctx.publicUrl, email: accepted.user.email, name: accepted.user.name, apiKey: { ...publicKey(accepted.record), key: accepted.key } }, 201);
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
    const keys = ctx.store.listKeys().filter((key) => key.lastUsedAt && key.kind === "device");
    const pods = new Map(ctx.store.syncCloud.listCloudPods().map((pod) => [pod.userId, pod.status]));
    const allApps = ctx.store.listHubApps({ includeHidden: true, limit: 1000 });
    const appNames = new Map(allApps.map((a) => [a.id, a.name]));
    const ownedByUser = new Map<string, { hubAppId: string; name: string; state: string; release: number }[]>();
    for (const a of allApps) {
      if (!a.ownerId) continue;
      const list = ownedByUser.get(a.ownerId) ?? [];
      list.push({ hubAppId: a.id, name: a.name, state: a.state, release: a.release });
      ownedByUser.set(a.ownerId, list);
    }
    const people = ctx.store.listUsers().map((user): HubPerson & {
      apps: { hubAppId: string; name: string; release: number }[];
      ownedApps: { hubAppId: string; name: string; state: string; release: number }[];
    } => {
      const own = keys.filter((key) => key.userId === user.id);
      const used = usage.get(user.id);
      const installs = ctx.store.listUserHubInstalls(user.id).map((i) => ({
        hubAppId: i.appId,
        name: appNames.get(i.appId) ?? i.appId,
        release: i.release,
      }));
      return {
        userId: user.id, name: user.name, email: user.email, role: user.role, disabled: user.disabled,
        joinedAt: own.map((key) => key.createdAt).sort()[0] ?? null,
        lastSeenAt: own.map((key) => key.lastUsedAt!).sort().at(-1) ?? null,
        lastAgentUseAt: used?.last ?? null,
        requests30d: used?.requests ?? 0, spend7dUsd: used?.spend7 ?? 0, spend30dUsd: used?.spend30 ?? 0,
        cloudPod: pods.get(user.id) ?? null,
        apps: installs,
        ownedApps: ownedByUser.get(user.id) ?? [],
      };
    });
    return c.json({ people });
  });

  return app;
}
