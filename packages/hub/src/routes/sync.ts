import { rmSync } from "node:fs";
import {
  HUB_RUN_BEAT_PATH,
  HUB_RUN_CLAIM_PATH,
  HubMeshAnnounceRequestSchema,
  HubSyncFileNamespaceSchema,
  HubSyncTransferDirectionSchema,
  HubSyncTransferStateSchema,
  MAX_SYNC_FILE_BYTES,
  normalizePodUrl,
  OpLogEntry,
  RUN_BEAT_MAX_BYTES,
  RunBeatRequest,
  RunClaimRequest,
  sanitizeDeviceName,
  type HubActiveTransfer,
  type HubSyncFileEntry,
  type HubSyncFileNamespace,
} from "@helm/protocol";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { requireKeyId, requireUser, sha256Hex, stoppedMeanwhile, type HubEnv } from "../auth";
import { receiveUpload, withBlob } from "../blob-store";
import { intParam, parseJsonBody, type HubContext } from "../context";

/**
 * Hub multi-device data sync relay:
 * - OpLog relay (`GET /api/sync/cursor`, `POST/GET /api/sync/ops`)
 * - Runs (`POST /api/sync/runs/beat`, `POST /api/sync/runs/claim`): which computer works on which turn
 * - AES-256-GCM encrypted secrets relay (`GET /api/sync/key`, `GET/POST /api/sync/secrets`)
 * - Unified workspace + chat-attachment file sync backed by S3 (`HELM_HUB_S3_BUCKET`) or local disk
 * - Per-user storage quota enforcement (default 20 GiB, configurable per user)
 * - Fleet-wide live transfer status (`POST /api/sync/transfers`, `GET /api/sync/status`) so
 *   Desktop/Mobile show active uploads/downloads and agents wait instead of seeing "file missing".
 */

const MAX_OPS_PUSH = 1_000;
const TRANSFER_TTL_MS = 60_000;
const CLEAN_UP_EVERY_MS = 60 * 60 * 1000;

const PushOpsSchema = z.object({
  ops: z.array(OpLogEntry).max(MAX_OPS_PUSH),
});

const PushSecretsSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  encrypted: z.object({
    v: z.literal(1),
    iv: z.string().min(1),
    tag: z.string().min(1),
    ciphertext: z.string(),
  }),
  podId: z.string().trim().min(1).max(120).optional(),
});

const TransferReportSchema = z.object({
  transferId: z.string().trim().min(1).max(120),
  namespace: HubSyncFileNamespaceSchema.default("workspace"),
  path: z.string().trim().min(1).max(1024),
  direction: HubSyncTransferDirectionSchema,
  podId: z.string().trim().min(1).max(120),
  podName: z.string().trim().min(1).max(120).default("pod"),
  bytesDone: z.number().int().nonnegative().default(0),
  totalBytes: z.number().int().nonnegative().default(0),
  state: HubSyncTransferStateSchema.default("active"),
});

const VersionQuerySchema = z.object({ expectedVersion: z.coerce.number().int().nonnegative() });
const UploadQuerySchema = VersionQuerySchema.extend({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mtimeMs: z.coerce.number().positive().optional().catch(undefined),
  executable: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),
});

/**
 * Validate and canonicalize a relative POSIX sync path (`foo/bar.txt`).
 * Rejects traversal (`..`), absolute paths, drive letters, NUL/control chars, and empty segments.
 */
export function normalizeSyncPath(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const replaced = raw.replace(/\\/g, "/").trim();
  if (!replaced || replaced.length > 1024) return null;
  if (replaced.startsWith("/") || /^[a-zA-Z]:/.test(replaced)) return null;
  if (/[\u0000-\u001f\u007f]/.test(replaced)) return null;
  const parts = replaced.split("/").filter((seg) => seg.length > 0);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === "." || part === "..") return null;
  }
  return parts.join("/");
}

function parseNamespace(raw: string | undefined): HubSyncFileNamespace | null {
  const parsed = HubSyncFileNamespaceSchema.safeParse(raw ?? "workspace");
  return parsed.success ? parsed.data : null;
}

/** The file a request is about, or the answer that says it names none. */
function fileTarget(c: Context<HubEnv>): { namespace: HubSyncFileNamespace; path: string } | Response {
  const namespace = parseNamespace(c.req.query("namespace"));
  if (!namespace) return c.json({ error: "invalid namespace" }, 400);
  const path = normalizeSyncPath(c.req.query("path"));
  return path ? { namespace, path } : c.json({ error: "invalid file path" }, 400);
}

function listActiveTransfers(ctx: HubContext, userId: string, nowMs = Date.now()): HubActiveTransfer[] {
  const map = ctx.activeTransfers?.get(userId);
  if (!map) return [];
  const live: HubActiveTransfer[] = [];
  for (const [id, item] of map) {
    if (item.expiresAt <= nowMs) {
      map.delete(id);
      continue;
    }
    live.push(item.transfer);
  }
  if (map.size === 0) ctx.activeTransfers?.delete(userId);
  return live;
}

export function syncRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const auth = ctx.auth.requireAuth();
  const maxFileBytes = ctx.maxSyncFileBytes ?? MAX_SYNC_FILE_BYTES;
  const { blobStore } = ctx;
  if (!ctx.activeTransfers) ctx.activeTransfers = new Map();

  const cleanedAt = new Map<string, number>();
  /** Removes kept versions that are too old, and content nothing uses any more: after each change, and hourly for who only looks. */
  const cleanUp = async (userId: string, changed: boolean): Promise<void> => {
    const now = Date.now();
    if (!changed && now - (cleanedAt.get(userId) ?? 0) < CLEAN_UP_EVERY_MS) return;
    cleanedAt.set(userId, now);
    try {
      for (const sha256 of ctx.store.syncCloud.dropOldVersions(userId, now)) {
        await withBlob(sha256, async () => { if (!ctx.store.syncCloud.isBlobReferenced(sha256)) await blobStore.delete(sha256); });
      }
    } catch (err) {
      ctx.log(`could not remove old file versions: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // -- Account-scoped automatic pod mesh directory -------------------------

  app.post("/api/mesh/announce", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const body = await parseJsonBody(c, HubMeshAnnounceRequestSchema);
    if (!body.ok) return body.response;
    let advertiseUrl = "";
    if (body.data.advertiseUrl) {
      try {
        advertiseUrl = normalizePodUrl(body.data.advertiseUrl);
      } catch {
        return c.json({ error: "invalid advertiseUrl" }, 400);
      }
    }
    const keyId = requireKeyId(c);
    const callingKey = ctx.store.getApiKey(keyId);
    if (!callingKey || callingKey.revokedAt !== null) return c.json({ error: "key not found" }, 401);
    if (callingKey.deviceKind === "phone") {
      return c.json({ error: "A phone key cannot announce as a computer." }, 403);
    }
    // A computer's row on the Hub belongs to the key that announced it first. Another key may take it over
    // when the old key is no longer active, for legacy rows with no recorded key_id, or when it is the same
    // computer signed in again: it shows the secret that only this computer has.
    const existingPeer = ctx.store.syncCloud.getMeshPeer(user.id, body.data.podId);
    const proofHash = body.data.computerProof ? sha256Hex(body.data.computerProof) : null;
    const sameComputer = proofHash !== null && existingPeer?.proofHash === proofHash;
    if (existingPeer?.keyId && existingPeer.keyId !== keyId && !sameComputer) {
      const ownerKey = ctx.store.getApiKey(existingPeer.keyId);
      if (ownerKey && ownerKey.revokedAt === null) {
        const detail = `${body.data.podId} (attempted by ${callingKey.label}, owned by ${ownerKey.label})`;
        ctx.auth.audit(c, "Refused a computer announce for an already-claimed pod", { user, detail });
        ctx.log(`refused /api/mesh/announce for user ${user.id}: ${detail}`);
        return c.json(
          { error: "Another active key already owns this computer on the Hub. Sign out the old key first." },
          403,
        );
      }
    }
    const meshToken = ctx.store.syncCloud.ensureUserMeshToken(user.id, body.data.currentMeshToken);
    ctx.store.markKeyAsComputerIfUnset(keyId);
    // Only the user's cloud container key (`kind === "cloud"`) may report `alwaysOn: true`.
    const trustedAlwaysOn = callingKey.kind === "cloud" ? (body.data.alwaysOn ?? true) : false;
    ctx.store.syncCloud.upsertMeshPeer(user.id, keyId, {
      podId: body.data.podId,
      podName: sanitizeDeviceName(body.data.podName, "Computer"),
      advertiseUrl,
      tailscaleIp: body.data.tailscaleIp ?? null,
      os: body.data.os ?? null,
      arch: body.data.arch ?? null,
      version: body.data.version ?? null,
      ...(body.data.browsers !== undefined ? { browsers: body.data.browsers } : {}),
      ...(body.data.harnesses !== undefined ? { harnesses: body.data.harnesses } : {}),
      alwaysOn: trustedAlwaysOn,
      proofHash,
    });
    const peers = ctx.store.syncCloud.listMeshPeers(user.id);
    return c.json({ meshToken, peers });
  });

  // -- per-user sync key for encrypted secrets -----------------------------

  app.get("/api/sync/key", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const syncKey = ctx.store.syncCloud.ensureUserSyncKey(user.id);
    return c.json({ syncKey });
  });

  // -- Fleet-wide sync status & live transfer progress ---------------------

  app.get("/api/sync/status", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const usedBytes = ctx.store.syncCloud.getUserStorageUsedBytes(user.id);
    const quotaBytes = ctx.store.syncCloud.getUserStorageQuotaBytes(user.id);
    const activeTransfers = listActiveTransfers(ctx, user.id);
    return c.json({
      usedBytes,
      quotaBytes,
      storageBackend: blobStore.kind,
      activeTransfers,
      serverTime: new Date().toISOString(),
    });
  });

  app.post("/api/sync/transfers", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, TransferReportSchema);
    if (!body.ok) return body.response;
    const relPath = normalizeSyncPath(body.data.path);
    if (!relPath) return c.json({ error: "invalid file path" }, 400);

    let map = ctx.activeTransfers!.get(user.id);
    if (body.data.state !== "active") {
      map?.delete(body.data.transferId);
      if (map && map.size === 0) ctx.activeTransfers!.delete(user.id);
      return c.json({ ok: true, activeTransfers: listActiveTransfers(ctx, user.id) });
    }
    if (!map) {
      map = new Map();
      ctx.activeTransfers!.set(user.id, map);
    }
    const nowIsoStr = new Date().toISOString();
    const prev = map.get(body.data.transferId)?.transfer;
    const transfer: HubActiveTransfer = {
      transferId: body.data.transferId,
      namespace: body.data.namespace,
      path: relPath,
      direction: body.data.direction,
      podId: body.data.podId,
      podName: body.data.podName,
      bytesDone: Math.min(body.data.bytesDone, Math.max(body.data.bytesDone, body.data.totalBytes)),
      totalBytes: body.data.totalBytes,
      startedAt: prev?.startedAt ?? nowIsoStr,
      updatedAt: nowIsoStr,
    };
    map.set(body.data.transferId, { transfer, expiresAt: Date.now() + TRANSFER_TTL_MS });
    return c.json({ ok: true, transfer, activeTransfers: listActiveTransfers(ctx, user.id) });
  });

  // -- OpLog relay ---------------------------------------------------------

  app.get("/api/sync/cursor", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const { cursor, latestHubSeq } = ctx.store.syncCloud.getOpLogCursor(user.id);
    const secrets = ctx.store.syncCloud.getSyncSecrets(user.id);
    return c.json({
      cursor,
      latestHubSeq,
      secretsVersion: secrets?.version ?? 0,
      secretsUpdatedAt: secrets?.updatedAt ?? null,
    });
  });

  app.post("/api/sync/ops", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, PushOpsSchema);
    if (!body.ok) return body.response;
    const result = ctx.store.syncCloud.insertSyncOps(user.id, body.data.ops);
    ctx.runKeepers.learnFromOps(user.id, body.data.ops);
    return c.json({ ok: true, stored: result.stored, cursor: result.cursor });
  });

  app.get("/api/sync/ops", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const rawCursor = c.req.query("cursor");
    let cursor: Record<string, number> = {};
    if (rawCursor) {
      try {
        const parsed = JSON.parse(rawCursor) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json({ error: "cursor must be a JSON object" }, 400);
        }
        for (const [podId, seq] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0) {
            cursor[podId] = seq;
          }
        }
      } catch {
        return c.json({ error: "invalid cursor JSON" }, 400);
      }
    }
    const limit = intParam(c.req.query("limit"), 500, 2000);
    const result = ctx.store.syncCloud.pullSyncOps(user.id, cursor, limit);
    return c.json(result);
  });

  // -- Turns that go on on another computer (`run-continuity.ts` in @helm/protocol) --

  const runLimits: MiddlewareHandler<HubEnv>[] = [
    async (c, next) => {
      const user = requireUser(c);
      if (user instanceof Response) return user;
      c.header("Cache-Control", "no-store");
      if (ctx.runKeepers.admit(user.id)) return next();
      c.header("Retry-After", "1");
      return c.json({ error: "too many beats" }, 429);
    },
    bodyLimit({ maxSize: RUN_BEAT_MAX_BYTES, onError: (c) => c.json({ error: `beat too large (max ${RUN_BEAT_MAX_BYTES} bytes)` }, 413) }),
  ];

  app.post(HUB_RUN_BEAT_PATH, auth, ...runLimits, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, RunBeatRequest);
    return body.ok ? c.json(ctx.runKeepers.beat(user.id, body.data)) : body.response;
  });

  app.post(HUB_RUN_CLAIM_PATH, auth, ...runLimits, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, RunClaimRequest);
    return body.ok ? c.json(ctx.runKeepers.claim(user.id, body.data)) : body.response;
  });

  // -- Encrypted secrets relay ---------------------------------------------

  app.get("/api/sync/secrets", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const rec = ctx.store.syncCloud.getSyncSecrets(user.id);
    if (!rec) {
      return c.json({ version: 0, encrypted: null, updatedByPodId: null, updatedAt: null });
    }
    return c.json({
      version: rec.version,
      encrypted: rec.envelope,
      updatedByPodId: rec.updatedByPodId,
      updatedAt: rec.updatedAt,
    });
  });

  app.post("/api/sync/secrets", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, PushSecretsSchema);
    if (!body.ok) return body.response;
    const res = ctx.store.syncCloud.putSyncSecrets({
      userId: user.id,
      expectedVersion: body.data.expectedVersion,
      envelope: body.data.encrypted,
      podId: body.data.podId ?? null,
    });
    if (!res.ok) {
      return c.json(
        {
          error: "secrets version conflict",
          current: res.current
            ? {
                version: res.current.version,
                encrypted: res.current.envelope,
                updatedByPodId: res.current.updatedByPodId,
                updatedAt: res.current.updatedAt,
              }
            : { version: 0, encrypted: null, updatedByPodId: null, updatedAt: null },
        },
        409,
      );
    }
    return c.json({
      ok: true,
      version: res.record.version,
      updatedAt: res.record.updatedAt,
    });
  });

  // -- Unified workspace + attachments file sync (S3 or local blob store) --

  app.get("/api/sync/files/manifest", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const ns = parseNamespace(c.req.query("namespace"));
    if (!ns) return c.json({ error: "invalid namespace (expected workspace or attachments)" }, 400);
    // A pod that doesn't name versions couldn't upload. With the list it would still download, delete, and make a new conflict copy each time.
    if (c.req.query("versioned") !== "1") return c.json({ error: "Update Helm on this computer to sync files with this Hub." }, 400);
    const includeDeleted = c.req.query("includeDeleted") !== "0";
    await cleanUp(user.id, false);
    const files = ctx.store.syncCloud.listSyncFiles(user.id, ns, includeDeleted);
    const usedBytes = ctx.store.syncCloud.getUserStorageUsedBytes(user.id);
    const quotaBytes = ctx.store.syncCloud.getUserStorageQuotaBytes(user.id);
    const activeTransfers = listActiveTransfers(ctx, user.id).filter((t) => t.namespace === ns);
    return c.json({
      userId: user.id,
      namespace: ns,
      files,
      activeTransfers,
      usedBytes,
      quotaBytes,
      storageBackend: blobStore.kind,
      serverTime: new Date().toISOString(),
    });
  });

  // Every write names the version it replaces (`expectedVersion`, 0 for a new path), so nobody overwrites a change they have not seen.
  app.put("/api/sync/files/content", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const target = fileTarget(c);
    if (target instanceof Response) return target;
    const query = UploadQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "expectedVersion and the sha256 of the content are required" }, 400);
    const { expectedVersion, sha256, mtimeMs, executable } = query.data;
    const podId = c.req.query("podId")?.trim() || null;
    const store = ctx.store.syncCloud;

    const tooLarge = () => c.json({ error: `The file is too large to sync: the Hub takes up to ${Math.round(maxFileBytes / (1024 * 1024))} MB.` }, 413);
    const conflict = (current: HubSyncFileEntry | null) => c.json({ error: "the file changed on the Hub", current }, 409);
    const overQuota = (sizeBytes: number) => {
      const quotaBytes = store.getUserStorageQuotaBytes(user.id);
      const usedBytes = store.getUserStorageUsedBytes(user.id, target);
      if (usedBytes + sizeBytes <= quotaBytes) return null;
      return c.json({
        error: "storage_quota_exceeded",
        message: `Storage quota exceeded (${(usedBytes / 1024 ** 3).toFixed(2)} GiB / ${(quotaBytes / 1024 ** 3).toFixed(1)} GiB used)`,
        usedBytes,
        quotaBytes,
        remainingBytes: Math.max(0, quotaBytes - usedBytes),
      }, 413);
    };

    // Refuse what can be refused before the content is sent. The write below decides.
    const declaredBytes = Number(c.req.header("content-length")) || 0;
    if (declaredBytes > maxFileBytes) return tooLarge();
    const before = store.getSyncFile(user.id, target.namespace, target.path);
    if ((before?.version ?? 0) !== expectedVersion) return conflict(before);
    const refused = overQuota(declaredBytes);
    if (refused) return refused;

    let upload: Awaited<ReturnType<typeof receiveUpload>>;
    try {
      upload = await receiveUpload(ctx.dataDir, c.req.raw.body, maxFileBytes);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOSPC") return c.json({ error: "The Hub's disk is full." }, 507);
      if (c.req.raw.signal.aborted) return c.json({ error: "the upload was broken off" }, 400);
      throw err;
    }
    if (!upload) return tooLarge();
    try {
      if (upload.sha256 !== sha256) return c.json({ error: "The file changed while it was being uploaded." }, 422);
      return await withBlob(sha256, async () => {
        const refused = overQuota(upload.sizeBytes);
        if (refused) return refused;
        await blobStore.put(sha256, upload.path);
        const stopped = stoppedMeanwhile(c);
        if (stopped) {
          if (!store.isBlobReferenced(sha256)) await blobStore.delete(sha256);
          return stopped;
        }
        const written = store.writeSyncFile({
          userId: user.id,
          ...target,
          expectedVersion,
          content: { sha256, sizeBytes: upload.sizeBytes, mtimeMs: mtimeMs ?? Date.now(), executable },
          updatedByPodId: podId,
        });
        if (!written.ok) {
          if (!store.isBlobReferenced(sha256)) await blobStore.delete(sha256);
          return conflict(written.current);
        }
        // The upload is no longer in flight.
        const transfers = ctx.activeTransfers?.get(user.id);
        for (const [id, { transfer }] of transfers ?? []) {
          if (transfer.namespace === target.namespace && transfer.path === target.path && transfer.direction === "upload" && (!podId || transfer.podId === podId)) transfers!.delete(id);
        }
        return c.json({ ok: true, entry: written.entry, usedBytes: store.getUserStorageUsedBytes(user.id), quotaBytes: store.getUserStorageQuotaBytes(user.id) });
      });
    } finally {
      rmSync(upload.path, { force: true });
      await cleanUp(user.id, true);
    }
  });

  app.get("/api/sync/files/content", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const ns = parseNamespace(c.req.query("namespace"));
    if (!ns) return c.json({ error: "invalid namespace" }, 400);
    const relPath = normalizeSyncPath(c.req.query("path"));
    if (!relPath) return c.json({ error: "invalid file path" }, 400);

    const entry = ctx.store.syncCloud.getSyncFile(user.id, ns, relPath);
    if (!entry || entry.deleted || !entry.sha256) {
      return c.json({ error: "file not found" }, 404);
    }
    const etag = `"${entry.sha256}"`;
    if (c.req.header("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { etag } });
    }
    const blob = await blobStore.get(entry.sha256);
    if (!blob) {
      return c.json({ error: "file blob missing" }, 404);
    }
    return new Response(blob.body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        ...(blob.sizeBytes !== undefined ? { "content-length": String(blob.sizeBytes) } : {}),
        etag,
        "x-helm-file-sha256": entry.sha256,
        "x-helm-file-version": String(entry.version),
        "x-helm-file-mtime": String(entry.mtimeMs),
        "x-helm-file-executable": entry.executable ? "1" : "0",
        "cache-control": "private, max-age=60",
      },
    });
  });

  app.delete("/api/sync/files/entry", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const target = fileTarget(c);
    if (target instanceof Response) return target;
    const query = VersionQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "expectedVersion is required" }, 400);
    const written = ctx.store.syncCloud.writeSyncFile({
      userId: user.id,
      ...target,
      expectedVersion: query.data.expectedVersion,
      content: null,
      updatedByPodId: c.req.query("podId")?.trim() || null,
    });
    if (!written.ok) return c.json({ error: "the file changed on the Hub", current: written.current }, 409);
    await cleanUp(user.id, true);
    return c.json({ ok: true, entry: written.entry });
  });

  // -- Replaced and deleted files, kept for 30 days ------------------------

  app.get("/api/sync/files/versions", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const ns = parseNamespace(c.req.query("namespace"));
    if (!ns) return c.json({ error: "invalid namespace" }, 400);
    const path = c.req.query("path");
    const relPath = path === undefined ? undefined : normalizeSyncPath(path);
    if (relPath === null) return c.json({ error: "invalid file path" }, 400);
    return c.json({ versions: ctx.store.syncCloud.listSyncFileVersions(user.id, ns, relPath) });
  });

  /** Makes a kept version the current one again; what it replaces is kept in its turn. Pods pick it up like any other change. */
  app.post("/api/sync/files/restore", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const target = fileTarget(c);
    if (target instanceof Response) return target;
    const store = ctx.store.syncCloud;
    const wanted = Number(c.req.query("version"));
    const kept = store.listSyncFileVersions(user.id, target.namespace, target.path).find((v) => v.version === wanted);
    if (!kept) return c.json({ error: "the Hub no longer has that version" }, 404);
    if (store.getUserStorageUsedBytes(user.id, target) + kept.sizeBytes > store.getUserStorageQuotaBytes(user.id)) return c.json({ error: "storage_quota_exceeded" }, 413);
    const written = store.writeSyncFile({
      userId: user.id,
      ...target,
      expectedVersion: store.getSyncFile(user.id, target.namespace, target.path)?.version ?? 0,
      content: kept,
    });
    if (!written.ok) return c.json({ error: "the file changed on the Hub", current: written.current }, 409);
    await cleanUp(user.id, true);
    return c.json({ ok: true, entry: written.entry });
  });

  return app;
}
