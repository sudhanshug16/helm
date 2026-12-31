import { createHash } from "node:crypto";
import {
  HUB_RUN_BEAT_PATH,
  HUB_RUN_CLAIM_PATH,
  HubMeshAnnounceRequestSchema,
  HubSyncFileNamespaceSchema,
  HubSyncTransferDirectionSchema,
  HubSyncTransferStateSchema,
  normalizePodUrl,
  OpLogEntry,
  RUN_BEAT_MAX_BYTES,
  RunBeatRequest,
  RunClaimRequest,
  type HubActiveTransfer,
  type HubSyncFileNamespace,
} from "@helm/protocol";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { requireUser, type HubEnv } from "../auth";
import { LocalBlobStore, type HubBlobStore } from "../blob-store";
import { intParam, parseJsonBody, type HubContext } from "../context";

/**
 * Hub multi-device data sync relay:
 * - OpLog relay (`GET /api/sync/cursor`, `POST/GET /api/sync/ops`)
 * - Run witness (`POST /api/sync/runs/beat`, `POST /api/sync/runs/claim`): which computer works on which turn, in memory
 * - AES-256-GCM encrypted secrets relay (`GET /api/sync/key`, `GET/POST /api/sync/secrets`)
 * - Unified workspace + chat-attachment file sync backed by S3 (`HELM_HUB_S3_BUCKET`) or local disk
 * - Per-user storage quota enforcement (default 20 GiB, configurable per user)
 * - Fleet-wide live transfer status (`POST /api/sync/transfers`, `GET /api/sync/status`) so
 *   Desktop/Mobile show active uploads/downloads and agents wait instead of seeing "file missing".
 */

export const DEFAULT_MAX_SYNC_FILE_BYTES = 50 * 1024 * 1024;
const MAX_OPS_PUSH = 1_000;
const TRANSFER_TTL_MS = 60_000;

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
  const maxFileBytes = ctx.maxSyncFileBytes ?? DEFAULT_MAX_SYNC_FILE_BYTES;
  const blobStore: HubBlobStore = ctx.blobStore ?? new LocalBlobStore(ctx.dataDir);
  if (!ctx.activeTransfers) ctx.activeTransfers = new Map();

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
    const meshToken = ctx.store.syncCloud.ensureUserMeshToken(user.id, body.data.currentMeshToken);
    ctx.store.syncCloud.upsertMeshPeer(user.id, {
      podId: body.data.podId,
      podName: body.data.podName,
      advertiseUrl,
      tailscaleIp: body.data.tailscaleIp ?? null,
      os: body.data.os ?? null,
      arch: body.data.arch ?? null,
      version: body.data.version ?? null,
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
    ctx.runWitnesses.learnFromOps(user.id, body.data.ops);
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
      if (ctx.runWitnesses.admit(user.id)) return next();
      c.header("Retry-After", "1");
      return c.json({ error: "too many beats" }, 429);
    },
    bodyLimit({ maxSize: RUN_BEAT_MAX_BYTES, onError: (c) => c.json({ error: `beat too large (max ${RUN_BEAT_MAX_BYTES} bytes)` }, 413) }),
  ];

  app.post(HUB_RUN_BEAT_PATH, auth, ...runLimits, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, RunBeatRequest);
    if (!body.ok) return body.response;
    const answer = ctx.runWitnesses.beat(user.id, body.data);
    return c.json({ ...answer, opsCursor: ctx.store.syncCloud.getOpLogCursor(user.id).cursor });
  });

  app.post(HUB_RUN_CLAIM_PATH, auth, ...runLimits, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, RunClaimRequest);
    return body.ok ? c.json(ctx.runWitnesses.claim(user.id, body.data)) : body.response;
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

  app.get("/api/sync/files/manifest", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const ns = parseNamespace(c.req.query("namespace"));
    if (!ns) return c.json({ error: "invalid namespace (expected workspace or attachments)" }, 400);
    const includeDeleted = c.req.query("includeDeleted") !== "0";
    const files = ctx.store.syncCloud.listSyncFiles(user.id, ns, includeDeleted);
    const usedBytes = ctx.store.syncCloud.getUserStorageUsedBytes(user.id);
    const quotaBytes = ctx.store.syncCloud.getUserStorageQuotaBytes(user.id);
    const activeTransfers = listActiveTransfers(ctx, user.id).filter((t) => t.namespace === ns);
    return c.json({
      namespace: ns,
      files,
      activeTransfers,
      usedBytes,
      quotaBytes,
      storageBackend: blobStore.kind,
      serverTime: new Date().toISOString(),
    });
  });

  app.put("/api/sync/files/content", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const ns = parseNamespace(c.req.query("namespace"));
    if (!ns) return c.json({ error: "invalid namespace" }, 400);
    const relPath = normalizeSyncPath(c.req.query("path"));
    if (!relPath) return c.json({ error: "invalid file path" }, 400);

    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > maxFileBytes) {
      return c.json({ error: `file exceeds maximum sync size (${Math.round(maxFileBytes / (1024 * 1024))} MiB)` }, 413);
    }
    const buf = new Uint8Array(await c.req.arrayBuffer());
    if (buf.byteLength > maxFileBytes) {
      return c.json({ error: `file exceeds maximum sync size (${Math.round(maxFileBytes / (1024 * 1024))} MiB)` }, 413);
    }

    // Enforce per-user storage quota (default 20 GiB; accounts for replacing an existing file at this path).
    const quotaBytes = ctx.store.syncCloud.getUserStorageQuotaBytes(user.id);
    const usedWithoutThis = ctx.store.syncCloud.getUserStorageUsedBytes(user.id, { namespace: ns, path: relPath });
    if (usedWithoutThis + buf.byteLength > quotaBytes) {
      return c.json(
        {
          error: "storage_quota_exceeded",
          message: `Storage quota exceeded (${(usedWithoutThis / (1024 ** 3)).toFixed(2)} GiB / ${(quotaBytes / (1024 ** 3)).toFixed(1)} GiB used)`,
          usedBytes: usedWithoutThis,
          quotaBytes,
          remainingBytes: Math.max(0, quotaBytes - usedWithoutThis),
        },
        413,
      );
    }

    const sha256 = createHash("sha256").update(buf).digest("hex");
    await blobStore.put(sha256, buf);

    const rawMtime = Number(c.req.query("mtimeMs") ?? "");
    const mtimeMs = Number.isFinite(rawMtime) && rawMtime > 0 ? rawMtime : Date.now();
    const podId = c.req.query("podId")?.trim() || null;

    const entry = ctx.store.syncCloud.upsertSyncFile({
      userId: user.id,
      namespace: ns,
      path: relPath,
      sha256,
      sizeBytes: buf.byteLength,
      mtimeMs,
      updatedByPodId: podId,
    });

    // Clear any in-flight upload lease for this exact path from this pod once committed.
    const map = ctx.activeTransfers?.get(user.id);
    if (map) {
      for (const [tid, rec] of map) {
        if (rec.transfer.namespace === ns && rec.transfer.path === relPath && rec.transfer.direction === "upload" && (!podId || rec.transfer.podId === podId)) {
          map.delete(tid);
        }
      }
    }

    return c.json({
      ok: true,
      entry,
      usedBytes: usedWithoutThis + buf.byteLength,
      quotaBytes,
    });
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
        "cache-control": "private, max-age=60",
      },
    });
  });

  app.delete("/api/sync/files/entry", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const ns = parseNamespace(c.req.query("namespace"));
    if (!ns) return c.json({ error: "invalid namespace" }, 400);
    const relPath = normalizeSyncPath(c.req.query("path"));
    if (!relPath) return c.json({ error: "invalid file path" }, 400);
    const podId = c.req.query("podId")?.trim() || null;
    const prev = ctx.store.syncCloud.getSyncFile(user.id, ns, relPath);
    const entry = ctx.store.syncCloud.markSyncFileDeleted({
      userId: user.id,
      namespace: ns,
      path: relPath,
      updatedByPodId: podId,
    });
    if (prev?.sha256 && !ctx.store.syncCloud.isBlobReferenced(prev.sha256)) {
      await blobStore.delete(prev.sha256);
    }
    return c.json({ ok: true, entry });
  });

  return app;
}
