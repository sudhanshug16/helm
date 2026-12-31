import { randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { issueApiKey, requireUser, type HubEnv } from "../auth";
import { allowCloudPod, isCloudPodOff, keepCloudPodOff, revokeContainerKeys } from "../cloud-start";
import { parseJsonBody, type HubContext } from "../context";
import type { HubUser } from "../db";
import type { StoredCloudHost, StoredCloudPod } from "../sync-cloud-store";

/**
 * Multi-region AWS Cloud Pod orchestration + Hub reverse proxy (`/pods/me/*`).
 *
 * - Admins register one or more regional EC2 hosts (`hub_cloud_hosts`, e.g. `ap-south-1`, `us-east-1`).
 * - On user login / `POST /api/cloud/pod/ensure`, Hub picks the nearest enabled host with free capacity
 *   (from user preference → IANA timezone → Cloudflare country header → least-loaded fallback) and asks
 *   that regional host's Cloud Pod Agent to ensure the user's container.
 * - Mobile and Desktop reach the user's Cloud Pod at `https://<hub>/pods/me/...` using their normal Hub
 *   API key (no Tailscale required). Hub authenticates the Hub key and injects the pod's `ownerToken`.
 */

export const CLOUD_AGENT_TOKEN_HEADER = "x-helm-agent-token";

interface LatLon {
  lat: number;
  lon: number;
}

/** Approximate geographic coordinates for major AWS regions (used for nearest-region placement). */
const AWS_REGION_COORDS: Record<string, LatLon> = {
  "us-east-1": { lat: 39.04, lon: -77.49 }, // N. Virginia
  "us-east-2": { lat: 39.96, lon: -82.99 }, // Ohio
  "us-west-1": { lat: 37.35, lon: -121.96 }, // N. California
  "us-west-2": { lat: 45.84, lon: -119.70 }, // Oregon
  "ca-central-1": { lat: 45.50, lon: -73.57 }, // Montreal
  "sa-east-1": { lat: -23.55, lon: -46.63 }, // Sao Paulo
  "eu-west-1": { lat: 53.35, lon: -6.26 }, // Ireland
  "eu-west-2": { lat: 51.51, lon: -0.13 }, // London
  "eu-west-3": { lat: 48.86, lon: 2.35 }, // Paris
  "eu-central-1": { lat: 50.11, lon: 8.68 }, // Frankfurt
  "eu-north-1": { lat: 59.33, lon: 18.07 }, // Stockholm
  "me-south-1": { lat: 26.07, lon: 50.56 }, // Bahrain
  "me-central-1": { lat: 24.45, lon: 54.38 }, // UAE
  "af-south-1": { lat: -33.92, lon: 18.42 }, // Cape Town
  "ap-south-1": { lat: 19.08, lon: 72.88 }, // Mumbai
  "ap-south-2": { lat: 17.38, lon: 78.49 }, // Hyderabad
  "ap-southeast-1": { lat: 1.35, lon: 103.82 }, // Singapore
  "ap-southeast-2": { lat: -33.87, lon: 151.21 }, // Sydney
  "ap-northeast-1": { lat: 35.68, lon: 139.69 }, // Tokyo
  "ap-northeast-2": { lat: 37.57, lon: 126.98 }, // Seoul
};

/** Approximate coordinates for ISO-2 country codes (Cloudflare `CF-IPCountry`). */
const COUNTRY_COORDS: Record<string, LatLon> = {
  IN: { lat: 20.59, lon: 78.96 },
  US: { lat: 39.83, lon: -98.58 },
  CA: { lat: 56.13, lon: -106.35 },
  GB: { lat: 55.38, lon: -3.44 },
  IE: { lat: 53.41, lon: -8.24 },
  DE: { lat: 51.17, lon: 10.45 },
  FR: { lat: 46.23, lon: 2.21 },
  NL: { lat: 52.13, lon: 5.29 },
  SG: { lat: 1.35, lon: 103.82 },
  JP: { lat: 36.20, lon: 138.25 },
  KR: { lat: 35.91, lon: 127.77 },
  AU: { lat: -25.27, lon: 133.78 },
  AE: { lat: 23.42, lon: 53.85 },
  BR: { lat: -14.24, lon: -51.93 },
  ZA: { lat: -30.56, lon: 22.94 },
};

/** Approximate coordinates from IANA timezone prefixes/cities. */
function coordsFromTimezone(tz?: string | null): LatLon | null {
  if (!tz) return null;
  const clean = tz.trim();
  if (!clean) return null;
  const exact: Record<string, LatLon> = {
    "Asia/Kolkata": { lat: 19.08, lon: 72.88 },
    "Asia/Calcutta": { lat: 19.08, lon: 72.88 },
    "Asia/Singapore": { lat: 1.35, lon: 103.82 },
    "Asia/Tokyo": { lat: 35.68, lon: 139.69 },
    "Asia/Seoul": { lat: 37.57, lon: 126.98 },
    "Asia/Dubai": { lat: 25.20, lon: 55.27 },
    "America/New_York": { lat: 40.71, lon: -74.01 },
    "America/Chicago": { lat: 41.88, lon: -87.63 },
    "America/Denver": { lat: 39.74, lon: -104.99 },
    "America/Los_Angeles": { lat: 34.05, lon: -118.24 },
    "America/Toronto": { lat: 43.65, lon: -79.38 },
    "America/Sao_Paulo": { lat: -23.55, lon: -46.63 },
    "Europe/London": { lat: 51.51, lon: -0.13 },
    "Europe/Dublin": { lat: 53.35, lon: -6.26 },
    "Europe/Berlin": { lat: 52.52, lon: 13.40 },
    "Europe/Paris": { lat: 48.86, lon: 2.35 },
    "Europe/Amsterdam": { lat: 52.37, lon: 4.90 },
    "Europe/Stockholm": { lat: 59.33, lon: 18.07 },
    "Australia/Sydney": { lat: -33.87, lon: 151.21 },
  };
  if (exact[clean]) return exact[clean]!;
  if (clean.startsWith("Asia/")) return { lat: 19.08, lon: 72.88 };
  if (clean.startsWith("Europe/")) return { lat: 50.11, lon: 8.68 };
  if (clean.startsWith("America/")) return { lat: 39.04, lon: -77.49 };
  if (clean.startsWith("Australia/") || clean.startsWith("Pacific/")) return { lat: -33.87, lon: 151.21 };
  if (clean.startsWith("Africa/")) return { lat: -33.92, lon: 18.42 };
  return null;
}

function haversineKm(a: LatLon, b: LatLon): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Pick the best enabled Cloud Pod host with available capacity for a user:
 * 1. Exact preferred/requested region match (least-loaded host in that region).
 * 2. Nearest geographic host using timezone or `CF-IPCountry` hint.
 * 3. Least-loaded enabled host globally as fallback.
 */
export function selectBestCloudHost(
  hosts: readonly StoredCloudHost[],
  podCounts: ReadonlyMap<string, number>,
  hints: { requestedRegion?: string | null; preferredRegion?: string | null; timezone?: string | null; countryCode?: string | null } = {},
): StoredCloudHost | null {
  const eligible = hosts.filter((h) => h.enabled && (podCounts.get(h.id) ?? 0) < h.maxPods);
  if (eligible.length === 0) return null;

  const loadRatio = (h: StoredCloudHost) => (podCounts.get(h.id) ?? 0) / Math.max(1, h.maxPods);
  const wantRegion = (hints.requestedRegion || hints.preferredRegion || "").trim().toLowerCase();
  if (wantRegion) {
    const inRegion = eligible.filter((h) => h.region.toLowerCase() === wantRegion);
    if (inRegion.length > 0) {
      inRegion.sort((a, b) => loadRatio(a) - loadRatio(b));
      return inRegion[0]!;
    }
  }

  const userCoords =
    (wantRegion ? AWS_REGION_COORDS[wantRegion] ?? null : null) ??
    coordsFromTimezone(hints.timezone) ??
    (hints.countryCode ? COUNTRY_COORDS[hints.countryCode.trim().toUpperCase()] ?? null : null);

  if (userCoords) {
    const scored = eligible.map((h) => {
      const coords = AWS_REGION_COORDS[h.region.toLowerCase()];
      const distKm = coords ? haversineKm(userCoords, coords) : 20_000;
      return { host: h, distKm, load: loadRatio(h) };
    });
    scored.sort((a, b) => (Math.abs(a.distKm - b.distKm) > 150 ? a.distKm - b.distKm : a.load - b.load));
    return scored[0]!.host;
  }

  const byLoad = [...eligible].sort((a, b) => loadRatio(a) - loadRatio(b));
  return byLoad[0]!;
}

export function containerNameForUser(userId: string): string {
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase();
  return `helm-pod-${safe}`;
}

const CreateHostSchema = z.object({
  region: z.string().trim().min(2).max(64).regex(/^[a-z0-9-]+$/i, "region must be letters, digits, or hyphens (e.g. ap-south-1)"),
  label: z.string().trim().min(1).max(120),
  endpointUrl: z.string().trim().url(),
  agentToken: z.string().trim().min(8).max(512),
  maxPods: z.number().int().min(1).max(500).default(40),
  enabled: z.boolean().default(true),
});

const PatchHostSchema = z.object({
  region: z.string().trim().min(2).max(64).regex(/^[a-z0-9-]+$/i).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  endpointUrl: z.string().trim().url().optional(),
  agentToken: z.string().trim().min(8).max(512).optional(),
  maxPods: z.number().int().min(1).max(500).optional(),
  enabled: z.boolean().optional(),
});

const EnsurePodSchema = z.object({
  region: z.string().trim().min(2).max(64).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
});

/** Strip hop-by-hop headers before proxying HTTP requests/responses. */
const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

async function callCloudAgent(
  ctx: HubContext,
  host: StoredCloudHost,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; text: string }> {
  const url = `${host.endpointUrl.replace(/\/+$/, "")}${path}`;
  const req = new Request(url, {
    method,
    headers: {
      [CLOUD_AGENT_TOKEN_HEADER]: host.agentToken,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await ctx.fetch(req);
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    /* ignore non-JSON body */
  }
  return { ok: res.ok, status: res.status, json, text };
}

/** Takes a person's container off a host, with the keys it had. Their files stay. Throws when it may still be there. */
async function removeContainer(ctx: HubContext, host: StoredCloudHost, userId: string): Promise<void> {
  const removed = await callCloudAgent(ctx, host, "DELETE", `/agent/pods/${encodeURIComponent(userId)}`);
  if (!removed.ok && removed.status !== 404) throw new Error(`Cloud host ${host.region} could not remove the container: ${String(removed.json.error ?? `HTTP ${removed.status}`).slice(0, 400)}`);
  revokeContainerKeys(ctx, userId);
}

export interface EnsuredPod { pod: StoredCloudPod; provisioned: boolean; host: StoredCloudHost }

interface EnsureOptions {
  requestedRegion?: string | null;
  timezone?: string | null;
  countryCode?: string | null;
  forceEnsure?: boolean;
}

/**
 * Ensure a user has a provisioned Cloud Pod on the nearest available regional host.
 * Idempotent: returns the existing pod if already running (unless `forceEnsure` asks the agent to reconcile).
 * Once at a time per user: who asks meanwhile waits for the same start.
 */
export function ensureUserCloudPod(ctx: HubContext, user: HubUser, opts: EnsureOptions = {}): Promise<EnsuredPod> {
  const running = ctx.ensuringPods.get(user.id);
  if (running) return running;
  const mine = provisionCloudPod(ctx, user, opts).finally(() => ctx.ensuringPods.delete(user.id));
  ctx.ensuringPods.set(user.id, mine);
  return mine;
}

async function provisionCloudPod(ctx: HubContext, user: HubUser, opts: EnsureOptions): Promise<EnsuredPod> {
  const existing = ctx.store.syncCloud.getCloudPodByUser(user.id);
  if (existing && !opts.forceEnsure && existing.status === "running") {
    const host = ctx.store.syncCloud.getCloudHost(existing.hostId);
    if (host) return { pod: existing, provisioned: false, host };
  }

  let host: StoredCloudHost | null = existing ? ctx.store.syncCloud.getCloudHost(existing.hostId) : null;
  if (!host || !host.enabled) {
    const hosts = ctx.store.syncCloud.listCloudHosts({ enabledOnly: true });
    const counts = ctx.store.syncCloud.countPodsByHost();
    host = selectBestCloudHost(hosts, counts, {
      requestedRegion: opts.requestedRegion,
      preferredRegion: ctx.store.syncCloud.getUserPreferredRegion(user.id),
      timezone: opts.timezone,
      countryCode: opts.countryCode,
    });
  }
  if (!host) {
    throw new Error("No enabled Cloud Pod host has available capacity. Register a regional host in Hub Dashboard → Cloud Pods.");
  }

  const ownerToken = existing?.ownerToken ?? `hcp_${randomBytes(24).toString("base64url")}`;
  const containerName = existing?.containerName ?? containerNameForUser(user.id);
  const syncKey = ctx.store.syncCloud.ensureUserSyncKey(user.id);

  // Record provisioning state before calling the agent so concurrent calls see it cleanly.
  ctx.store.syncCloud.upsertCloudPod({
    userId: user.id,
    hostId: host.id,
    region: host.region,
    containerName,
    ownerToken,
    status: "provisioning",
    lastError: null,
  });

  // Collect enabled built-in `/p/<slug>` providers so the Cloud Pod pre-wires CLIs cleanly.
  const providers = ctx.store
    .listProviders()
    .filter((p) => p.enabled)
    .map((p) => ({ slug: p.slug, type: p.type, name: p.name }));

  try {
    // The host keeps a container it already has, with the key that one was made with. Unless the Hub knows that container
    // is good, it goes first: a try that failed, a host that was given up or an earlier removal can have left it there.
    const good = existing?.hostId === host.id && (existing.status === "running" || existing.status === "stopped");
    if (!good) await removeContainer(ctx, host, user.id);
    // The container has a key of its own, so it can sync and call Hub `/p/<slug>` by itself.
    const { key: podHubApiKey } = issueApiKey(ctx.store, user.id, `cloud-pod-${host.region}`, undefined, {
      isAdminKey: (candidate) => ctx.auth.isAdminKey(candidate),
    });
    const resp = await callCloudAgent(ctx, host, "POST", "/agent/pods/ensure", {
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      containerName,
      ownerToken,
      syncKey,
      hubUrl: ctx.publicUrl,
      hubApiKey: podHubApiKey,
      providers,
    });
    if (!resp.ok) {
      const msg = String(resp.json.error ?? resp.text ?? `agent HTTP ${resp.status}`).slice(0, 400);
      ctx.store.syncCloud.updateCloudPodStatus(user.id, "error", { lastError: msg });
      throw new Error(`Cloud host ${host.region} failed to provision pod: ${msg}`);
    }
    const saved = ctx.store.syncCloud.upsertCloudPod({
      userId: user.id,
      hostId: host.id,
      region: host.region,
      containerName,
      ownerToken,
      status: "running",
      lastError: null,
      lastSeenAt: new Date().toISOString(),
    });
    return { pod: saved, provisioned: !existing, host };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.store.syncCloud.updateCloudPodStatus(user.id, "error", { lastError: msg });
    throw err;
  }
}

/** The user's Cloud Pod and its host. */
function resolveProxyTarget(ctx: HubContext, userId: string): { pod: StoredCloudPod; host: StoredCloudHost } | null {
  const pod = ctx.store.syncCloud.getCloudPodByUser(userId);
  if (!pod) return null;
  const host = ctx.store.syncCloud.getCloudHost(pod.hostId);
  if (!host) return null;
  return { pod, host };
}

/** Where a request for the user's pod goes. One that isn't there is made, but not one an admin removed: phones ask all day. */
export async function proxyTarget(ctx: HubContext, user: HubUser, headers: Headers): Promise<{ pod: StoredCloudPod; host: StoredCloudHost }> {
  const target = resolveProxyTarget(ctx, user.id);
  if (target) return target;
  if (isCloudPodOff(ctx, user.id)) throw new Error("An admin removed your always-on container.");
  return ensureUserCloudPod(ctx, user, { timezone: headers.get("x-helm-timezone"), countryCode: headers.get("cf-ipcountry") });
}

/** Extract bearer/query Hub key from a request (supports `?token=` for SSE/WebSocket/browser downloads). */
export function extractProxyHubKey(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth) {
    const m = /^bearer\s+(.+)$/i.exec(auth.trim());
    if (m?.[1]) return m[1].trim();
  }
  const apiKey = req.headers.get("x-api-key")?.trim();
  if (apiKey) return apiKey;
  try {
    const url = new URL(req.url);
    const q = url.searchParams.get("token")?.trim();
    if (q) return q;
  } catch {
    /* ignore */
  }
  return null;
}

export function cloudRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const admin = ctx.auth.requireAdmin();
  const auth = ctx.auth.requireAuth();

  // -- Admin: regional Cloud Pod Hosts -------------------------------------

  app.get("/api/admin/cloud/hosts", admin, (c) => {
    const counts = ctx.store.syncCloud.countPodsByHost();
    const hosts = ctx.store.syncCloud.listCloudHosts().map((h) => ctx.store.syncCloud.sanitizeCloudHost(h, counts.get(h.id) ?? 0));
    return c.json({ hosts, regions: ctx.store.syncCloud.listAvailableRegions() });
  });

  app.post("/api/admin/cloud/hosts", admin, async (c) => {
    const body = await parseJsonBody(c, CreateHostSchema);
    if (!body.ok) return body.response;
    try {
      const host = ctx.store.syncCloud.createCloudHost(body.data);
      return c.json({ host: ctx.store.syncCloud.sanitizeCloudHost(host, 0) }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE")) return c.json({ error: "A cloud host with that endpointUrl already exists" }, 409);
      throw err;
    }
  });

  app.patch("/api/admin/cloud/hosts/:hostId", admin, async (c) => {
    const body = await parseJsonBody(c, PatchHostSchema);
    if (!body.ok) return body.response;
    const updated = ctx.store.syncCloud.updateCloudHost(c.req.param("hostId"), body.data);
    if (!updated) return c.json({ error: "cloud host not found" }, 404);
    return c.json({ host: ctx.store.syncCloud.sanitizeCloudHost(updated) });
  });

  app.delete("/api/admin/cloud/hosts/:hostId", admin, (c) => {
    const id = c.req.param("hostId");
    const counts = ctx.store.syncCloud.countPodsByHost();
    if ((counts.get(id) ?? 0) > 0) {
      return c.json({ error: "Cannot delete a cloud host that still has provisioned pods. Delete or migrate those pods first." }, 409);
    }
    const deleted = ctx.store.syncCloud.deleteCloudHost(id);
    if (!deleted) return c.json({ error: "cloud host not found" }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/admin/cloud/hosts/:hostId/health", admin, async (c) => {
    const host = ctx.store.syncCloud.getCloudHost(c.req.param("hostId"));
    if (!host) return c.json({ error: "cloud host not found" }, 404);
    const now = new Date().toISOString();
    try {
      const resp = await callCloudAgent(ctx, host, "GET", "/agent/health");
      if (!resp.ok) {
        const errMsg = String(resp.json.error ?? `HTTP ${resp.status}`);
        const updated = ctx.store.syncCloud.updateCloudHost(host.id, { lastHealthAt: now, lastHealthError: errMsg })!;
        return c.json({ ok: false, error: errMsg, host: ctx.store.syncCloud.sanitizeCloudHost(updated) }, 502);
      }
      const updated = ctx.store.syncCloud.updateCloudHost(host.id, { lastHealthAt: now, lastHealthError: null })!;
      return c.json({ ok: true, agent: resp.json, host: ctx.store.syncCloud.sanitizeCloudHost(updated) });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const updated = ctx.store.syncCloud.updateCloudHost(host.id, { lastHealthAt: now, lastHealthError: errMsg })!;
      return c.json({ ok: false, error: errMsg, host: ctx.store.syncCloud.sanitizeCloudHost(updated) }, 502);
    }
  });

  // -- Admin: manage per-user Cloud Pods -----------------------------------

  app.get("/api/admin/cloud/pods", admin, (c) => {
    const pods = ctx.store.syncCloud.listCloudPods().map((p) => ctx.store.syncCloud.sanitizeCloudPod(p, ctx.publicUrl));
    return c.json({ pods });
  });

  app.post("/api/admin/cloud/pods/:userId/provision", admin, async (c) => {
    const user = ctx.store.getUser(c.req.param("userId"));
    if (!user) return c.json({ error: "user not found" }, 404);
    let region: string | undefined;
    try {
      const raw = (await c.req.json()) as { region?: unknown };
      if (typeof raw?.region === "string" && raw.region.trim()) region = raw.region.trim();
    } catch {
      /* empty body allowed */
    }
    allowCloudPod(ctx, user.id);
    try {
      const { pod, provisioned } = await ensureUserCloudPod(ctx, user, { requestedRegion: region, forceEnsure: true });
      return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(pod, ctx.publicUrl), provisioned }, provisioned ? 201 : 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  app.post("/api/admin/cloud/pods/:userId/restart", admin, async (c) => {
    const target = resolveProxyTarget(ctx, c.req.param("userId"));
    if (!target) return c.json({ error: "cloud pod not found" }, 404);
    const resp = await callCloudAgent(ctx, target.host, "POST", `/agent/pods/${encodeURIComponent(target.pod.userId)}/restart`, {});
    if (!resp.ok) {
      const msg = String(resp.json.error ?? `HTTP ${resp.status}`);
      ctx.store.syncCloud.updateCloudPodStatus(target.pod.userId, "error", { lastError: msg });
      return c.json({ error: msg }, 502);
    }
    const updated = ctx.store.syncCloud.updateCloudPodStatus(target.pod.userId, "running", { lastError: null, lastSeenAt: new Date().toISOString() })!;
    return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(updated, ctx.publicUrl) });
  });

  app.post("/api/admin/cloud/pods/:userId/stop", admin, async (c) => {
    const target = resolveProxyTarget(ctx, c.req.param("userId"));
    if (!target) return c.json({ error: "cloud pod not found" }, 404);
    const resp = await callCloudAgent(ctx, target.host, "POST", `/agent/pods/${encodeURIComponent(target.pod.userId)}/stop`, {});
    if (!resp.ok) {
      return c.json({ error: String(resp.json.error ?? `HTTP ${resp.status}`) }, 502);
    }
    const updated = ctx.store.syncCloud.updateCloudPodStatus(target.pod.userId, "stopped", { lastError: null })!;
    return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(updated, ctx.publicUrl) });
  });

  app.delete("/api/admin/cloud/pods/:userId", admin, async (c) => {
    const userId = c.req.param("userId");
    // Off before the wait below, so that nothing starts it again. A start under way ends first, or it would bring it back.
    if (resolveProxyTarget(ctx, userId)) keepCloudPodOff(ctx, userId);
    await ctx.ensuringPods.get(userId)?.catch(() => undefined);
    const target = resolveProxyTarget(ctx, userId);
    if (!target) return c.json({ error: "cloud pod not found" }, 404);
    try {
      await removeContainer(ctx, target.host, userId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.log(`container of ${userId} was not removed: ${msg}`);
      // It may still run, so it stays on the list with a key that works. A server that is gone for good would keep it
      // there forever: once an admin has disabled that server, the container is given up and its keys end.
      if (target.host.enabled) {
        const error = `The container was not removed and may still run. Try again, or disable the server first if it is gone for good. (${msg})`;
        ctx.store.syncCloud.updateCloudPodStatus(userId, "error", { lastError: error });
        return c.json({ error }, 502);
      }
      revokeContainerKeys(ctx, userId);
    }
    ctx.store.syncCloud.deleteCloudPodByUser(userId);
    return c.json({ ok: true });
  });

  // -- User self-service Cloud Pod routes ----------------------------------

  app.get("/api/cloud/pod", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const pod = ctx.store.syncCloud.getCloudPodByUser(user.id);
    return c.json({
      pod: pod ? ctx.store.syncCloud.sanitizeCloudPod(pod, ctx.publicUrl) : null,
      regions: ctx.store.syncCloud.listAvailableRegions(),
      preferredRegion: ctx.store.syncCloud.getUserPreferredRegion(user.id),
    });
  });

  app.post("/api/cloud/pod/ensure", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    let parsed: z.infer<typeof EnsurePodSchema> = {};
    const text = await c.req.text();
    if (text.trim()) {
      try {
        const res = EnsurePodSchema.safeParse(JSON.parse(text));
        if (!res.success) return c.json({ error: "invalid request body", issues: res.error.issues }, 400);
        parsed = res.data;
      } catch {
        return c.json({ error: "request body must be JSON" }, 400);
      }
    }
    if (parsed.region) ctx.store.syncCloud.setUserPreferredRegion(user.id, parsed.region);
    allowCloudPod(ctx, user.id);
    try {
      const { pod, provisioned } = await ensureUserCloudPod(ctx, user, {
        requestedRegion: parsed.region,
        timezone: parsed.timezone ?? c.req.header("x-helm-timezone") ?? undefined,
        countryCode: c.req.header("cf-ipcountry") ?? undefined,
      });
      return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(pod, ctx.publicUrl), provisioned }, provisioned ? 201 : 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  app.post("/api/cloud/pod/restart", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const target = resolveProxyTarget(ctx, user.id);
    if (!target) return c.json({ error: "cloud pod not provisioned yet" }, 404);
    const resp = await callCloudAgent(ctx, target.host, "POST", `/agent/pods/${encodeURIComponent(user.id)}/restart`, {});
    if (!resp.ok) return c.json({ error: String(resp.json.error ?? `HTTP ${resp.status}`) }, 502);
    const updated = ctx.store.syncCloud.updateCloudPodStatus(user.id, "running", { lastError: null, lastSeenAt: new Date().toISOString() })!;
    return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(updated, ctx.publicUrl) });
  });

  // -- Authenticated reverse proxy: `/pods/me/*` → user's Cloud Pod --------

  const proxyHandler = async (c: Context<HubEnv>) => {
    const rawKey = extractProxyHubKey(c.req.raw);
    if (!rawKey) return c.json({ error: "unauthorized" }, 401);
    const principal = ctx.auth.resolve(rawKey);
    if (!principal || principal.kind !== "user") {
      return c.json({ error: "a user Hub API key is required for /pods/me" }, 401);
    }
    const user = principal.user;
    let target: { pod: StoredCloudPod; host: StoredCloudHost };
    try {
      target = await proxyTarget(ctx, user, c.req.raw.headers);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "cloud pod unavailable" }, 503);
    }

    const reqUrl = new URL(c.req.url);
    const suffix = reqUrl.pathname.replace(/^\/pods\/me/, "") || "/";
    // Strip Hub query token before forwarding so it never leaks to pod logs.
    const fwdSearch = new URLSearchParams(reqUrl.search);
    fwdSearch.delete("token");
    const qs = fwdSearch.toString();
    const upstreamUrl = `${target.host.endpointUrl.replace(/\/+$/, "")}/agent/proxy/${encodeURIComponent(user.id)}${suffix}${qs ? `?${qs}` : ""}`;

    const headers = new Headers();
    c.req.raw.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (HOP_HEADERS.has(lower) || lower === "authorization" || lower === "x-api-key") return;
      headers.set(key, value);
    });
    headers.set(CLOUD_AGENT_TOKEN_HEADER, target.host.agentToken);
    headers.set("authorization", `Bearer ${target.pod.ownerToken}`);
    headers.set("x-forwarded-host", reqUrl.host);
    headers.set("x-forwarded-proto", reqUrl.protocol.replace(/:$/, ""));

    const hasBody = !["GET", "HEAD"].includes(c.req.method.toUpperCase());
    const upstreamReq = new Request(upstreamUrl, {
      method: c.req.method,
      headers,
      body: hasBody ? c.req.raw.body : undefined,
      duplex: hasBody ? "half" : undefined,
    } as RequestInit);

    try {
      const upstreamRes = await ctx.fetch(upstreamReq);
      const outHeaders = new Headers();
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_HEADERS.has(key.toLowerCase())) outHeaders.set(key, value);
      });
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: outHeaders,
      });
    } catch (err) {
      return c.json({ error: `Cloud pod unreachable (${target.pod.region}): ${err instanceof Error ? err.message : String(err)}` }, 502);
    }
  };

  app.all("/pods/me", proxyHandler);
  app.all("/pods/me/*", proxyHandler);

  return app;
}
