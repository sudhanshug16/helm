import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  HubSyncFileNamespaceSchema,
  OpLogEntry,
  type HubSyncFileNamespace,
} from "@helm/protocol";
import { Hono } from "hono";
import { z } from "zod";
import { requireUser, type HubEnv } from "../auth";
import { intParam, parseJsonBody, type HubContext } from "../context";

/**
 * Hub multi-device data sync relay:
 * - OpLog relay (`GET /api/sync/cursor`, `POST/GET /api/sync/ops`)
 * - AES-256-GCM encrypted secrets relay (`GET /api/sync/key`, `GET/POST /api/sync/secrets`)
 * - Unified workspace + chat-attachment file sync (`GET /api/sync/files/manifest`,
 *   `PUT/GET /api/sync/files/content`, `DELETE /api/sync/files/entry`) backed by a
 *   content-addressed SHA-256 blob store under `<dataDir>/sync-blobs`.
 */

export const DEFAULT_MAX_SYNC_FILE_BYTES = 50 * 1024 * 1024;
const MAX_OPS_PUSH = 1_000;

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

function blobPath(dataDir: string, sha256: string): string {
  const shard = sha256.slice(0, 2);
  return join(dataDir, "sync-blobs", shard, sha256);
}

function writeBlobAtomic(dataDir: string, sha256: string, bytes: Uint8Array): string {
  const dest = blobPath(dataDir, sha256);
  if (existsSync(dest)) return dest;
  const dir = join(dataDir, "sync-blobs", sha256.slice(0, 2));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, dest);
  } catch (err) {
    rmSync(tmp, { force: true });
    if (existsSync(dest)) return dest;
    throw err;
  }
  return dest;
}

export function syncRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const auth = ctx.auth.requireAuth();
  const maxFileBytes = ctx.maxSyncFileBytes ?? DEFAULT_MAX_SYNC_FILE_BYTES;

  // -- per-user sync key for encrypted secrets -----------------------------

  app.get("/api/sync/key", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const syncKey = ctx.store.syncCloud.ensureUserSyncKey(user.id);
    return c.json({ syncKey });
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

  // -- Unified workspace + attachments file sync ---------------------------

  app.get("/api/sync/files/manifest", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const ns = parseNamespace(c.req.query("namespace"));
    if (!ns) return c.json({ error: "invalid namespace (expected workspace or attachments)" }, 400);
    const includeDeleted = c.req.query("includeDeleted") !== "0";
    const files = ctx.store.syncCloud.listSyncFiles(user.id, ns, includeDeleted);
    return c.json({ namespace: ns, files, serverTime: new Date().toISOString() });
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

    const sha256 = createHash("sha256").update(buf).digest("hex");
    writeBlobAtomic(ctx.dataDir, sha256, buf);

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
    return c.json({ ok: true, entry });
  });

  app.get("/api/sync/files/content", auth, (c) => {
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
    const diskPath = blobPath(ctx.dataDir, entry.sha256);
    if (!existsSync(diskPath)) {
      return c.json({ error: "file blob missing" }, 404);
    }
    const stat = statSync(diskPath);
    const file = Bun.file(diskPath);
    return new Response(file, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(stat.size),
        etag,
        "x-helm-file-sha256": entry.sha256,
        "x-helm-file-version": String(entry.version),
        "x-helm-file-mtime": String(entry.mtimeMs),
        "cache-control": "private, max-age=60",
      },
    });
  });

  app.delete("/api/sync/files/entry", auth, (c) => {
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
      rmSync(blobPath(ctx.dataDir, prev.sha256), { force: true });
    }
    return c.json({ ok: true, entry });
  });

  return app;
}
