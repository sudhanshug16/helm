import { rmSync } from "node:fs";
import { join } from "node:path";
import { hubJoinLink } from "@helm/protocol";
import { randomToken, issueApiKey, sha256Hex } from "./auth";
import { withBlob } from "./blob-store";
import { allowCloudPod, isCloudPodOff } from "./cloud-start";
import type { HubContext } from "./context";
import type { HubApiKey, HubInvite, HubUser } from "./db";
import { clipDir } from "./routes/clips";
import { deleteCloudFiles, ensureUserCloudPod, lostItsKey, renewCloudPod, stopCloudPod, stopForgottenPods } from "./routes/cloud";

/**
 * What happens to an account as a whole. The first key of a user is made with a one-time invite, opened on their own
 * computer: whoever makes the invite never sees a key. Nobody can make an invite for an account that is in use, except
 * its user; an admin can only reset it, which signs every device out and is in the log.
 */

const DAY_MS = 86_400_000;
export const INVITE_TTL_MS = 7 * DAY_MS;
/** For the user's next device, which they have at hand. */
export const DEVICE_INVITE_TTL_MS = 3_600_000;
/** How long a disabled account's data stays. */
export const KEEP_DISABLED_MS = 30 * DAY_MS;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * A one-time link. The token is behind the `#`, so it is in no server's or proxy's log. The invite before it stops.
 * `keyId`: the device that makes it, if one does. The invite stops with that device.
 */
export function makeInvite(ctx: HubContext, userId: string, ttlMs: number, keyId: string | null = null): { url: string; expiresAt: string } {
  const token = randomToken();
  const { expiresAt } = ctx.store.putInvite(userId, sha256Hex(token), new Date(Date.now() + ttlMs).toISOString(), keyId);
  return { url: hubJoinLink(ctx.publicUrl, token).link, expiresAt };
}

/** The invite a token opens, or why it does not. */
export function openInvite(ctx: HubContext, token: string): { invite: HubInvite; user: HubUser } | { error: string } {
  const invite = ctx.store.findInvite(sha256Hex(token));
  const user = invite && ctx.store.getUser(invite.userId);
  if (!invite || !user || user.disabled) return { error: "This invite link is not valid. Ask for a new one." };
  if (invite.usedAt) return { error: `This invite link was already used on ${new Date(invite.usedAt).toUTCString()}. If that was not you, tell your admin now: somebody else has a key to your account.` };
  if (Date.parse(invite.expiresAt) <= Date.now()) return { error: "This invite link has expired. Ask for a new one." };
  return { invite, user };
}

/** Uses up an invite for the key of the device that opened it. */
export function acceptInvite(
  ctx: HubContext,
  token: string,
  deviceName: string,
  meta?: { kind?: "phone" | "computer"; clientId?: string; clientProof?: string },
): { user: HubUser; key: string; record: HubApiKey } | { error: string; status?: 409 | 410 } {
  const opened = openInvite(ctx, token);
  if ("error" in opened) return opened;
  const { user } = opened;
  if (meta?.clientId && ctx.store.hasOtherActiveKeyWithClientId(user.id, meta.clientId)) {
    return { error: "Another active device already uses this device id.", status: 409 };
  }
  const made = ctx.store.raw.transaction(() => {
    if (!ctx.store.useInvite(user.id)) return null;
    ctx.store.addAudit({ actorId: user.id, actor: user.email, action: "Signed in a device with an invite", userId: user.id, user: user.email, detail: deviceName });
    return issueApiKey(ctx.store, user.id, deviceName, "device", {
      ...(meta?.kind ? { deviceKind: meta.kind } : {}),
      ...(meta?.clientId ? { clientId: meta.clientId } : {}),
      ...(meta?.clientProof ? { clientProof: meta.clientProof } : {}),
      ...(opened.invite.keyId ? { createdByKeyId: opened.invite.keyId } : {}),
    });
  })();
  if (!made) return { error: "This invite link was already used." };
  // The container's key stopped with the account. It comes back with a new one.
  if (lostItsKey(ctx, user.id) && !isCloudPodOff(ctx, user.id)) {
    void ensureUserCloudPod(ctx, user).catch((err: unknown) => ctx.log(`could not start the cloud container of ${user.id} again: ${messageOf(err)}`));
  }
  return { user, ...made };
}

/** Signs one device out, for good. The container's key goes with it, see `renewCloudPod`. */
export function signOutDevice(ctx: HubContext, key: HubApiKey, why: "person" | "admin"): void {
  ctx.auth.stopKeys([key.id], why);
  const container = key.kind === "device" ? renewCloudPod(ctx, key.userId) : stopCloudPod(ctx, key.userId);
  ctx.store.syncCloud.renewMesh(key.userId); // After that, so that the container's old key has stopped too.
  void container.catch((err: unknown) => ctx.log(`the cloud container of ${key.userId}, after a sign-out: ${messageOf(err)}`));
}

/** Stops every key of a user, with what is open, and the invite. */
function signOutAll(ctx: HubContext, userId: string, why: "reset" | "disabled"): void {
  ctx.store.deleteInvite(userId);
  ctx.auth.stopKeys(ctx.store.activeKeys(userId).map((k) => k.id), why);
  ctx.store.syncCloud.renewMesh(userId);
}

/** Stops everything that acts for a user: that, and the cloud container. */
async function stopAccount(ctx: HubContext, userId: string, why: "reset" | "disabled"): Promise<{ containerError?: string }> {
  signOutAll(ctx, userId, why);
  try {
    await stopCloudPod(ctx, userId);
    return {};
  } catch (err) {
    return { containerError: messageOf(err) };
  }
}

/** For somebody who lost every device. The data stays; so whoever opens the new invite has it. */
export async function resetAccount(ctx: HubContext, userId: string) {
  const stopped = stopAccount(ctx, userId, "reset");
  const invite = makeInvite(ctx, userId, INVITE_TTL_MS);
  return { invite, ...(await stopped) };
}

export async function disableAccount(ctx: HubContext, userId: string) {
  const deleteAt = new Date(Date.now() + KEEP_DISABLED_MS).toISOString();
  ctx.store.setUserDisabled(userId, true, deleteAt);
  return { deleteAt, ...(await stopAccount(ctx, userId, "disabled")) };
}

/** The keys from before stay stopped. Not for an account in `deletingAccounts`. */
export function enableAccount(ctx: HubContext, userId: string): { invite: { url: string; expiresAt: string } } {
  ctx.auth.stopKeys(ctx.store.activeKeys(userId).map((k) => k.id), "disabled");
  ctx.store.setUserDisabled(userId, false, null);
  return { invite: makeInvite(ctx, userId, INVITE_TTL_MS) };
}

/**
 * Deletes the account with everything the Hub and its cloud hosts have of it. When that fails half way, for example
 * because a cloud host does not answer, the account stays, disabled and due, and `sweepAccounts` tries again. While it
 * runs nobody can enable the account: part of the data may be gone already.
 */
export function deleteAccount(ctx: HubContext, userId: string): Promise<void> {
  const running = ctx.deletingAccounts.get(userId);
  if (running) return running;
  const mine = removeEverything(ctx, userId).finally(() => ctx.deletingAccounts.delete(userId));
  ctx.deletingAccounts.set(userId, mine);
  return mine;
}

async function removeEverything(ctx: HubContext, userId: string): Promise<void> {
  ctx.store.setUserDisabled(userId, true, new Date().toISOString());
  signOutAll(ctx, userId, "disabled");
  // A container that is just starting ends up stopped, and is there to delete then.
  await ctx.ensuringPods.get(userId)?.catch(() => undefined);
  await deleteCloudFiles(ctx, userId);
  for (const clip of ctx.store.listClips(userId)) rmSync(clipDir(ctx, clip.id), { recursive: true, force: true });
  rmSync(join(ctx.reposDir, "users", `${userId}.git`), { recursive: true, force: true });
  const { syncCloud } = ctx.store;
  for (const sha256 of syncCloud.userBlobs(userId)) {
    await withBlob(sha256, async () => { if (!syncCloud.isBlobReferenced(sha256, userId)) await ctx.blobStore.delete(sha256); });
  }
  ctx.activeTransfers?.delete(userId);
  allowCloudPod(ctx, userId); // Only its own record of it.
  ctx.store.deleteUser(userId);
}

/** Every minute: containers that run without a key that works, and accounts whose time is up. */
export async function sweepAccounts(ctx: HubContext, now = Date.now()): Promise<void> {
  const failed = (id: string, err: unknown) => {
    const message = messageOf(err);
    if (message !== ctx.sweepErrors.get(id)) ctx.log(`account ${id}: ${message}`);
    ctx.sweepErrors.set(id, message);
  };
  for (const { id } of ctx.store.listUsers()) {
    // As of now: the one before may have taken a while, and an admin may have enabled this one since.
    const user = ctx.store.getUser(id);
    if (!user || ctx.deletingAccounts.has(id) || ctx.ensuringPods.has(id) || (!user.disabled && !lostItsKey(ctx, id))) continue;
    try {
      // Its host may take long to answer, which the other accounts do not wait for.
      if (!user.disabled) void renewCloudPod(ctx, id).then(() => ctx.sweepErrors.delete(id), (err: unknown) => failed(id, err));
      else if (user.deleteAt && Date.parse(user.deleteAt) <= now) {
        await deleteAccount(ctx, user.id);
        ctx.store.addAudit({ actorId: null, actor: "Helm Hub", action: "Deleted the disabled account and its data", userId: user.id, user: user.email, detail: "" });
      } else await stopCloudPod(ctx, user.id);
      if (user.disabled) ctx.sweepErrors.delete(id);
    } catch (err) {
      failed(id, err);
    }
  }
  await stopForgottenPods(ctx, failed);
  ctx.store.pruneIdempotencyRecords(now);
}
