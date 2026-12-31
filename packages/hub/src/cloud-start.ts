import type { HubContext } from "./context";
import type { HubUser } from "./db";
import { ensureUserCloudPod } from "./routes/cloud";

const RETRY_MS = 10 * 60_000;
/** Start of the label `ensureUserCloudPod` gives the key of a person's container. */
export const CONTAINER_KEY = "cloud-pod-";
const offKey = (userId: string) => `cloud_pod_off:${userId}`;
/** Last try per person, per Hub. */
const tries = new WeakMap<HubContext, Map<string, number>>();

/**
 * Starts a person's always-on container in the background, as soon as one of their devices reaches the Hub and an admin
 * has given a server with room. Does nothing when they have one, or when an admin removed it.
 */
export function startCloudPod(ctx: HubContext, user: HubUser, hints: { timezone?: string | undefined; countryCode?: string | undefined }, now = Date.now()): void {
  const cloud = ctx.store.syncCloud;
  const pod = cloud.getCloudPodByUser(user.id);
  // One that has been starting for this long was cut off, for example by a restart of the Hub.
  if (pod && pod.status !== "error" && !(pod.status === "provisioning" && now - Date.parse(pod.updatedAt) > RETRY_MS)) return;
  if (!pod && !cloud.listAvailableRegions().some((region) => region.availableSlots > 0)) return;
  if (ctx.store.getSetting(offKey(user.id))) return;
  const tried = tries.get(ctx) ?? new Map<string, number>();
  tries.set(ctx, tried);
  if (now - (tried.get(user.id) ?? 0) < RETRY_MS) return;
  tried.set(user.id, now);
  // Every try makes a key for the container. Those of tries that failed were never used and must not stay valid.
  for (const key of ctx.store.listKeys(user.id)) {
    if (key.label.startsWith(CONTAINER_KEY) && !key.lastUsedAt && !key.revokedAt && now - Date.parse(key.createdAt) >= RETRY_MS) ctx.store.revokeKey(key.id);
  }
  void ensureUserCloudPod(ctx, user, hints).catch((err: unknown) => {
    ctx.log(`container for ${user.id} did not start: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/** An admin removed the container: it only comes back when someone asks for it. */
export const keepCloudPodOff = (ctx: HubContext, userId: string): void => ctx.store.setSetting(offKey(userId), true);
