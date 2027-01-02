import { randomBytes } from "node:crypto";
import { formatComputerFacts, resolveComputerFacts } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { issueApiKey, requireUser, sha256Hex, stoppedMeanwhile, type HubEnv } from "../auth";
import { allowCloudPod, isCloudPodOff, keepCloudPodOff } from "../cloud-start";
import { AS_SENT, parseJsonBody, sameServer, type HubContext } from "../context";
import type { HubUser } from "../db";
import type { StoredCloudHost, StoredCloudPod } from "../sync-cloud-store";

/**
 * Multi-region Cloud Pod orchestration + Hub reverse proxy (`/pods/me/*`).
 *
 * - Admins register one or more machines (`hub_cloud_hosts`). Their region is an AWS one, or any name (e.g. `office`).
 * - On user login / `POST /api/cloud/pod/ensure`, Hub picks the nearest enabled host with free capacity
 *   (from user preference → IANA timezone → Cloudflare country header → least-loaded fallback) and asks
 *   that regional host's Cloud Pod Agent to ensure the user's container.
 * - Mobile and Desktop reach the user's Cloud Pod at `https://<hub>/pods/me/...` using their normal Hub
 *   API key (no Tailscale required). Hub authenticates the Hub key and injects the pod's `ownerToken`.
 */

export const CLOUD_AGENT_TOKEN_HEADER = "x-helm-agent-token";
/** On the agent's answer when it has no such pod, to tell that from a 404 of the pod's own. */
export const CLOUD_AGENT_NO_POD_HEADER = "x-helm-agent-no-pod";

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
 * 2. Nearest geographic host using timezone or `CF-IPCountry` hint. One whose region is not a known AWS one comes last.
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
  region: z.string().trim().min(2).max(64).regex(/^[a-z0-9-]+$/i, "region must be letters, digits, or hyphens (e.g. office or ap-south-1)"),
  label: z.string().trim().min(1).max(120),
  endpointUrl: z.string().trim().url(),
  agentToken: z.string().trim().min(8).max(512),
  enabled: z.boolean().default(true),
});

const PatchHostSchema = z.object({
  region: z.string().trim().min(2).max(64).regex(/^[a-z0-9-]+$/i).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  endpointUrl: z.string().trim().url().optional(),
  agentToken: z.string().trim().min(8).max(512).optional(),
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
  timeoutMs?: number,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; text: string }> {
  const url = `${host.endpointUrl.replace(/\/+$/, "")}${path}`;
  const req = new Request(url, {
    method,
    headers: {
      [CLOUD_AGENT_TOKEN_HEADER]: host.agentToken,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }),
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

/** Asks a host how it is, and keeps what it says: how many pods it has room for, and what is wrong with it. */
async function checkCloudHost(ctx: HubContext, host: StoredCloudHost): Promise<StoredCloudHost> {
  const patch = await callCloudAgent(ctx, host, "GET", "/agent/health", undefined, 10_000).then(
    ({ ok, status, json }) => ok
      ? { maxPods: Number(json.maxPods) || 0, lastHealthError: typeof json.problem === "string" ? json.problem : null }
      : { lastHealthError: String(json.error ?? `HTTP ${status}`) },
    (err) => ({ lastHealthError: err instanceof Error ? err.message : String(err) }),
  );
  return ctx.store.syncCloud.updateCloudHost(host.id, { ...patch, lastHealthAt: new Date().toISOString() }) ?? host;
}

/** Longer than Podman waits before it kills a container. */
const STOP_TIMEOUT_MS = 45_000;
/** That, and the time a container may take to answer after its start. */
const RESTART_TIMEOUT_MS = 120_000;

/** A container from before the Hub kept its key is marked as stopped to have it set up again, but it may well run. */
const isStopped = (pod: StoredCloudPod): boolean => pod.status === "stopped" && pod.hubApiKey !== "";

/** Has a user's container stopped, if they have one that runs. Throws, and keeps the reason, when its host does not do it. */
export async function stopCloudPod(ctx: HubContext, userId: string): Promise<void> {
  const target = resolveProxyTarget(ctx, userId);
  if (!target || isStopped(target.pod)) return;
  await askHost(ctx, target.host, userId, "POST", "/stop");
  ctx.store.syncCloud.updateCloudPodStatus(userId, "stopped", { lastError: null });
}

/** Restarts a user's container, with the files it has. Throws when that does not work, or when the account was signed out meanwhile. */
async function restartCloudPod(ctx: HubContext, user: HubUser): Promise<StoredCloudPod> {
  allowCloudPod(ctx, user.id);
  const { host, pod: before } = resolveProxyTarget(ctx, user.id)!;
  // With a key that has stopped it would come up signed out, and one from before the Hub kept its key has to be set up again.
  if (cloudKeys(ctx, user.id).length === 0 || !before.hubApiKey) return (await ensureUserCloudPod(ctx, user)).pod;
  if ((await askHost(ctx, host, user.id, "POST", "/restart", RESTART_TIMEOUT_MS)).ok !== true) throw new Error(`The cloud host ${host.region} has no such container.`);
  const pod = ctx.store.syncCloud.updateCloudPodStatus(user.id, "running", { lastError: null, lastSeenAt: new Date().toISOString() });
  if (!pod || cloudKeys(ctx, user.id).length === 0) {
    // A stop that came while it restarted may have been too early.
    await askHost(ctx, host, user.id, "POST", "/stop");
    ctx.store.syncCloud.updateCloudPodStatus(user.id, "stopped");
    throw new Error("The container was signed out meanwhile.");
  }
  return pod;
}

/**
 * Whoever had a device could read the container's key, in the container itself. So when a device is signed out, that key
 * stops too, at once, and the container is made anew with another one: what still runs in it ends.
 */
export async function renewCloudPod(ctx: HubContext, userId: string): Promise<void> {
  const user = ctx.store.getUser(userId), pod = ctx.store.syncCloud.getCloudPodByUser(userId);
  if (!user || !pod) return;
  ctx.auth.stopKeys(cloudKeys(ctx, userId), "replaced");
  if (isStopped(pod)) return;
  // With no device left it stays off until the person signs in again, and one that an admin could not remove stays off too.
  if (ctx.store.activeKeys(userId).length === 0 || isCloudPodOff(ctx, userId)) await stopCloudPod(ctx, userId);
  else await ensureUserCloudPod(ctx, user);
}

/** Stops the containers that hosts still had when the Hub was told to forget them, once those hosts answer. */
export async function stopForgottenPods(ctx: HubContext, failed: (id: string, err: unknown) => void): Promise<void> {
  const { syncCloud } = ctx.store;
  await Promise.all(syncCloud.forgottenPods().map(async ({ userId, host }) => {
    try {
      await askHost(ctx, host, userId, "POST", "/stop");
      syncCloud.setPodForgotten(userId, host.id, false);
    } catch (err) {
      failed(`${userId}, a forgotten container`, err);
    }
  }));
}

/** Removes a user's container and stops its key. Its files stay on the host. Throws when the host does not do it. */
async function deleteCloudPod(ctx: HubContext, userId: string): Promise<void> {
  const target = resolveProxyTarget(ctx, userId);
  if (!target) return;
  await askHost(ctx, target.host, userId, "DELETE", "");
  forgetCloudPod(ctx, userId);
}

/**
 * Removes a user's container, and their files from every host that has some, also of a container they no longer have.
 * Throws when a host does not do it; the Hub still knows then which one has files.
 */
export async function deleteCloudFiles(ctx: HubContext, userId: string): Promise<void> {
  const { syncCloud } = ctx.store;
  const results = await Promise.allSettled(syncCloud.hostsWithFiles(userId).map(async (host) => {
    const json = await askHost(ctx, host, userId, "DELETE", "?data=1");
    if (json.dataDeleted !== true) throw new Error(`The cloud host ${host.region} runs a cloud agent that can't delete the container's files. Update it.`);
    syncCloud.cloudFilesDeleted(userId, host.id);
    if (syncCloud.getCloudPodByUser(userId)?.hostId === host.id) forgetCloudPod(ctx, userId);
  }));
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

function forgetCloudPod(ctx: HubContext, userId: string): void {
  ctx.auth.stopKeys(cloudKeys(ctx, userId), "replaced");
  ctx.store.syncCloud.deleteCloudPodByUser(userId);
}

/** The keys of a user's container that work. */
export const cloudKeys = (ctx: HubContext, userId: string, except?: string): string[] =>
  ctx.store.activeKeys(userId).filter((k) => k.kind === "cloud" && k.id !== except).map((k) => k.id);

/**
 * A user's container is without a key that works. One that has not been set up since the Hub gives containers a key of
 * their own (`hubApiKey` is empty) still works with a key from before, and waits for its next use.
 */
export function lostItsKey(ctx: HubContext, userId: string): boolean {
  const pod = ctx.store.syncCloud.getCloudPodByUser(userId);
  return !!pod && cloudKeys(ctx, userId).length === 0 && (pod.hubApiKey !== "" || ctx.store.activeKeys(userId).length === 0);
}

/** A 404 is fine: the host has no such container. */
async function askHost(ctx: HubContext, host: StoredCloudHost, userId: string, method: string, tail: string, timeoutMs = STOP_TIMEOUT_MS): Promise<Record<string, unknown>> {
  let problem: string;
  try {
    const resp = await callCloudAgent(ctx, host, method, `/agent/pods/${encodeURIComponent(userId)}${tail}`, method === "POST" ? {} : undefined, timeoutMs);
    if (resp.ok || resp.status === 404) return resp.json;
    problem = String(resp.json.error ?? `HTTP ${resp.status}`).slice(0, 400);
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }
  const message = `The cloud host ${host.region} did not do it: ${problem}`;
  if (ctx.store.syncCloud.getCloudPodByUser(userId)?.hostId === host.id) ctx.store.syncCloud.updateCloudPodStatus(userId, "error", { lastError: message });
  throw new Error(message);
}

export interface EnsuredPod { pod: StoredCloudPod; provisioned: boolean; host: StoredCloudHost }

interface EnsureOptions {
  requestedRegion?: string | null;
  timezone?: string | null;
  countryCode?: string | null;
}

/**
 * Ensure a user has a running Cloud Pod with today's settings, on the nearest available regional host. The host's agent
 * leaves a pod that is already right as it is, and one whose agents are at work until they are done. One with a new key
 * is replaced at once. Once at a time per user.
 */
export function ensureUserCloudPod(ctx: HubContext, user: HubUser, opts: EnsureOptions = {}): Promise<EnsuredPod> {
  const running = ctx.ensuringPods.get(user.id);
  if (running) {
    if (cloudKeys(ctx, user.id).length > 0) return running;
    // The key of the one that is starting was stopped, so that one ends up stopped. This is the next one.
    const next = () => {
      if (ctx.store.activeKeys(user.id).length === 0) throw new Error("the account was signed out");
      return ensureUserCloudPod(ctx, user, opts);
    };
    return running.then(next, next);
  }
  const mine = provisionCloudPod(ctx, user, opts).finally(() => ctx.ensuringPods.delete(user.id));
  ctx.ensuringPods.set(user.id, mine);
  return mine;
}

async function provisionCloudPod(ctx: HubContext, user: HubUser, opts: EnsureOptions): Promise<EnsuredPod> {
  const signedIn = () => ctx.store.activeKeys(user.id).length > 0;
  const wasSignedIn = signedIn();
  const existing = ctx.store.syncCloud.getCloudPodByUser(user.id);
  // A pod stays where its files are, also on a host that takes no new ones.
  let host: StoredCloudHost | null = existing ? ctx.store.syncCloud.getCloudHost(existing.hostId) : null;
  if (!host) {
    // Asked now, because a pod stays where it is first put: not on a machine that is full or can't be reached.
    const hosts = await Promise.all(ctx.store.syncCloud.listCloudHosts({ enabledOnly: true }).map((h) => checkCloudHost(ctx, h)));
    host = selectBestCloudHost(hosts.filter((h) => !h.lastHealthError), ctx.store.syncCloud.countPodsByHost(), {
      requestedRegion: opts.requestedRegion,
      preferredRegion: ctx.store.syncCloud.getUserPreferredRegion(user.id),
      timezone: opts.timezone,
      countryCode: opts.countryCode,
    });
    if (!host) {
      const why = hosts.map((h) => ` ${h.label}: ${h.lastHealthError ?? `all ${h.maxPods} places are taken`}.`).join("");
      throw new Error(`No Cloud Pod host can take another pod.${why || " Register one in Hub Dashboard → Cloud Pods."}`);
    }
  }
  // Now, because asking the hosts may have taken a while.
  if (ctx.store.getUser(user.id)?.disabled !== false) throw new Error("This account is disabled.");
  if (wasSignedIn && !signedIn()) throw new Error("the account was signed out");

  const ownerToken = existing?.ownerToken ?? `hcp_${randomBytes(24).toString("base64url")}`;
  const containerName = existing?.containerName ?? containerNameForUser(user.id);
  const syncKey = ctx.store.syncCloud.ensureUserSyncKey(user.id);

  // The container has a key of its own, which the Hub hands to its host and nobody else. The same one as long as it works,
  // because another would be a change of settings.
  const kept = existing?.hubApiKey ? ctx.store.findActiveKeyByHash(sha256Hex(existing.hubApiKey)) : null;
  const issued = kept ? { key: existing!.hubApiKey, record: kept } : issueApiKey(ctx.store, user.id, `cloud-pod-${host.region}`, "cloud");
  const hubApiKey = issued.key;

  // Record provisioning state before calling the agent so concurrent calls see it cleanly.
  ctx.store.syncCloud.upsertCloudPod({
    userId: user.id,
    hostId: host.id,
    region: host.region,
    containerName,
    ownerToken,
    hubApiKey,
    status: existing?.status === "running" ? "running" : "provisioning",
    lastError: null,
  });

  try {
    const resp = await callCloudAgent(ctx, host, "POST", "/agent/pods/ensure", {
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      containerName,
      ownerToken,
      syncKey,
      hubUrl: ctx.publicUrl,
      hubApiKey,
    });
    if (!resp.ok) {
      const msg = String(resp.json.error ?? resp.text ?? `agent HTTP ${resp.status}`).slice(0, 400);
      ctx.store.syncCloud.updateCloudPodStatus(user.id, "error", { lastError: msg });
      throw new Error(`Cloud host ${host.region} failed to provision pod: ${msg}`);
    }
    if (!ctx.auth.isActive(issued.record.id)) {
      // The account was reset, disabled or deleted while its container started.
      await askHost(ctx, host, user.id, "POST", "/stop");
      ctx.store.syncCloud.updateCloudPodStatus(user.id, "stopped", { lastError: null });
      throw new Error("the account was signed out");
    }
    ctx.auth.stopKeys(cloudKeys(ctx, user.id, issued.record.id), "replaced");
    const saved = ctx.store.syncCloud.upsertCloudPod({
      userId: user.id,
      hostId: host.id,
      region: host.region,
      containerName,
      ownerToken,
      hubApiKey,
      status: "running",
      lastError: null,
      lastSeenAt: new Date().toISOString(),
    });
    return { pod: saved, provisioned: !existing, host };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (ctx.auth.isActive(issued.record.id)) {
      ctx.store.syncCloud.updateCloudPodStatus(user.id, "error", { lastError: msg });
      if (!kept) ctx.auth.stopKeys([issued.record.id], "replaced");
    }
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

/** Where a request for the user's pod goes. One that isn't running is started first, and one that isn't there is made, but not one an admin removed: phones ask all day. */
export async function proxyTarget(ctx: HubContext, user: HubUser, headers: Headers): Promise<{ pod: StoredCloudPod; host: StoredCloudHost }> {
  const target = resolveProxyTarget(ctx, user.id);
  if (target?.pod.status === "running") return target;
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

  // The Hub gives a host the keys of the users whose containers it runs. So where that is, only the server's admin says.
  const notOperator = (c: Context<HubEnv>) => c.get("principal").kind === "admin" ? null
    : c.json({ error: "Only the server's own admin key can add a cloud host or change its address and token: the Hub sends people's keys there." }, 403);

  app.post("/api/admin/cloud/hosts", admin, async (c) => {
    const refused = notOperator(c);
    if (refused) return refused;
    const body = await parseJsonBody(c, CreateHostSchema);
    if (!body.ok) return body.response;
    try {
      const host = await checkCloudHost(ctx, ctx.store.syncCloud.createCloudHost(body.data));
      ctx.auth.audit(c, "Added a cloud host", { detail: `${host.label} (${host.region}), ${host.endpointUrl}` });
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
    const { endpointUrl, agentToken } = body.data;
    const refused = endpointUrl !== undefined || agentToken !== undefined ? notOperator(c) : null;
    if (refused) return refused;
    const existing = ctx.store.syncCloud.getCloudHost(c.req.param("hostId"));
    if (existing && endpointUrl && !agentToken && !sameServer(endpointUrl, existing.endpointUrl)) {
      return c.json({ error: "Enter the agent token for the new endpointUrl. The saved token belongs to the old one and is not sent there." }, 400);
    }
    const updated = ctx.store.syncCloud.updateCloudHost(c.req.param("hostId"), body.data);
    if (!updated) return c.json({ error: "cloud host not found" }, 404);
    ctx.auth.audit(c, "Changed a cloud host", { detail: `${updated.label}: ${Object.keys(body.data).join(", ")}` });
    return c.json({ host: ctx.store.syncCloud.sanitizeCloudHost(updated) });
  });

  app.delete("/api/admin/cloud/hosts/:hostId", admin, (c) => {
    const id = c.req.param("hostId");
    const counts = ctx.store.syncCloud.countPodsByHost();
    if ((counts.get(id) ?? 0) > 0) {
      return c.json({ error: "Cannot delete a cloud host that still has provisioned pods. Delete or migrate those pods first." }, 409);
    }
    // Without the host nobody could delete these any more, not even with the person's account.
    const left = ctx.store.syncCloud.filesOnHost(id);
    if (left.length > 0 && c.req.query("forget") !== "1") {
      return c.json({ error: `This host still has files from containers that were deleted, of: ${left.join(", ")}. They are deleted with those accounts, as long as the Hub knows the host.`, canForget: true }, 409);
    }
    const host = ctx.store.syncCloud.getCloudHost(id);
    if (!host || !ctx.store.syncCloud.deleteCloudHost(id)) return c.json({ error: "cloud host not found" }, 404);
    ctx.auth.audit(c, "Removed a cloud host", { detail: `${host.label} (${host.region})${left.length > 0 ? `. Files stay on it, of: ${left.join(", ")}` : ""}` });
    return c.json({ ok: true });
  });

  app.post("/api/admin/cloud/hosts/:hostId/health", ctx.auth.requireAdmin({ changes: false }), async (c) => {
    const host = ctx.store.syncCloud.getCloudHost(c.req.param("hostId"));
    if (!host) return c.json({ error: "cloud host not found" }, 404);
    const checked = ctx.store.syncCloud.sanitizeCloudHost(await checkCloudHost(ctx, host));
    return c.json({ ok: !checked.lastHealthError, host: checked });
  });

  const podWithFacts = (p: StoredCloudPod) => {
    const base = ctx.store.syncCloud.sanitizeCloudPod(p, ctx.publicUrl);
    const peer = ctx.store.syncCloud.findCloudMeshPeer(p.userId);
    if (!peer) return base;
    const facts = formatComputerFacts(resolveComputerFacts({ podId: peer.podId, hubPeer: peer }));
    return Object.keys(facts).length > 0 ? { ...base, facts } : base;
  };

  // -- Admin: manage per-user Cloud Pods -----------------------------------

  app.get("/api/admin/cloud/pods", admin, (c) => {
    const pods = ctx.store.syncCloud.listCloudPods().map(podWithFacts);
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
    const stopped = stoppedMeanwhile(c);
    if (stopped) return stopped;
    allowCloudPod(ctx, user.id);
    try {
      const { pod, provisioned } = await ensureUserCloudPod(ctx, user, { requestedRegion: region });
      ctx.auth.audit(c, "Started the cloud container", { user, detail: pod.region });
      return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(pod, ctx.publicUrl), provisioned }, provisioned ? 201 : 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  app.post("/api/admin/cloud/pods/:userId/restart", admin, async (c) => {
    const user = ctx.store.getUser(c.req.param("userId"));
    if (!user || !resolveProxyTarget(ctx, user.id)) return c.json({ error: "cloud pod not found" }, 404);
    if (user.disabled) return c.json({ error: "This account is disabled." }, 409);
    try {
      const pod = await restartCloudPod(ctx, user);
      ctx.auth.audit(c, "Restarted the cloud container", { user });
      return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(pod, ctx.publicUrl) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  app.post("/api/admin/cloud/pods/:userId/stop", admin, async (c) => {
    const user = ctx.store.getUser(c.req.param("userId"));
    if (!user || !resolveProxyTarget(ctx, user.id)) return c.json({ error: "cloud pod not found" }, 404);
    try {
      await stopCloudPod(ctx, user.id);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
    ctx.auth.audit(c, "Stopped the cloud container", { user });
    return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(ctx.store.syncCloud.getCloudPodByUser(user.id)!, ctx.publicUrl) });
  });

  /** The container goes, its files on the host stay until the account is deleted. `?forget=1`: for a host that is gone, only the Hub's own record goes. Should the host come back, the container is stopped. */
  app.delete("/api/admin/cloud/pods/:userId", admin, async (c) => {
    const user = ctx.store.getUser(c.req.param("userId"));
    if (!user || !resolveProxyTarget(ctx, user.id)) return c.json({ error: "cloud pod not found" }, 404);
    // Off before the wait below, so that nothing starts it again. A start under way ends first, or it would bring it back.
    keepCloudPodOff(ctx, user.id);
    await ctx.ensuringPods.get(user.id)?.catch(() => undefined);
    const target = resolveProxyTarget(ctx, user.id);
    const forget = c.req.query("forget") === "1";
    if (forget) {
      if (target) ctx.store.syncCloud.setPodForgotten(user.id, target.host.id, true);
      forgetCloudPod(ctx, user.id);
    } else {
      try {
        await deleteCloudPod(ctx, user.id);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
      }
    }
    ctx.auth.audit(c, forget ? "Forgot the cloud container, without its host" : "Deleted the cloud container", { user });
    return c.json({ ok: true });
  });

  // -- User self-service Cloud Pod routes ----------------------------------

  app.get("/api/cloud/pod", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const pod = ctx.store.syncCloud.getCloudPodByUser(user.id);
    return c.json({
      pod: pod ? podWithFacts(pod) : null,
      regions: ctx.store.syncCloud.listAvailableRegions(),
      preferredRegion: ctx.store.syncCloud.getUserPreferredRegion(user.id),
    });
  });

  app.post("/api/cloud/pod/ensure", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    let parsed: z.infer<typeof EnsurePodSchema> = {};
    const text = await c.req.text();
    const stopped = stoppedMeanwhile(c);
    if (stopped) return stopped;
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
    if (!resolveProxyTarget(ctx, user.id)) return c.json({ error: "cloud pod not provisioned yet" }, 404);
    try {
      return c.json({ pod: ctx.store.syncCloud.sanitizeCloudPod(await restartCloudPod(ctx, user), ctx.publicUrl) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  // -- Authenticated reverse proxy: `/pods/me/*` → user's Cloud Pod --------

  const proxyHandler = async (c: Context<HubEnv>) => {
    const rawKey = extractProxyHubKey(c.req.raw);
    if (!rawKey) return c.json({ error: "unauthorized" }, 401);
    const principal = ctx.auth.resolve(rawKey);
    if (!principal) return c.json(ctx.auth.refusal(rawKey), 401);
    if (principal.kind !== "user") return c.json({ error: "a user Hub API key is required for /pods/me" }, 401);
    c.set("principal", principal);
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

    // A request that is still being sent does not reach the container whole when its key stops.
    const cut = new AbortController();
    const forget = ctx.auth.whenStopped(principal.keyId, () => cut.abort());
    const hasBody = !["GET", "HEAD"].includes(c.req.method.toUpperCase());
    const upstreamReq = new Request(upstreamUrl, {
      method: c.req.method,
      headers,
      body: hasBody ? c.req.raw.body : undefined,
      duplex: hasBody ? "half" : undefined,
      signal: cut.signal,
    } as RequestInit);

    try {
      const upstreamRes = await ctx.fetch(upstreamReq, AS_SENT);
      if (upstreamRes.headers.has(CLOUD_AGENT_NO_POD_HEADER)) {
        // The host lost it, such as with a new disk. Not running, so the next request has it made again.
        ctx.store.syncCloud.updateCloudPodStatus(user.id, "stopped", { lastError: null });
        return c.json({ error: "Your Cloud Pod has to be set up again. Try once more." }, 503);
      }
      const outHeaders = new Headers();
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_HEADERS.has(key.toLowerCase()) && key.toLowerCase() !== "set-cookie") outHeaders.set(key, value);
      });
      // A page out of somebody's container must not run as the Hub, where it could take the key of whoever is signed in.
      outHeaders.append("content-security-policy", "sandbox allow-scripts allow-downloads");
      outHeaders.set("x-content-type-options", "nosniff");
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: outHeaders,
      });
    } catch (err) {
      if (cut.signal.aborted) return c.json(ctx.auth.refusal(rawKey), 401);
      return c.json({ error: `Cloud pod unreachable (${target.pod.region}): ${err instanceof Error ? err.message : String(err)}` }, 502);
    } finally {
      forget();
    }
  };

  app.all("/pods/me", proxyHandler);
  app.all("/pods/me/*", proxyHandler);

  return app;
}
