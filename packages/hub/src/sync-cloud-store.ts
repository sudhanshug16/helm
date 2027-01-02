import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  BrowserCapability,
  DEFAULT_USER_STORAGE_QUOTA_BYTES,
  PodHarness,
  type HubCloudHost,
  type HubCloudPod,
  type HubCloudPodStatus,
  type HubCloudRegionInfo,
  type HubMeshPeer,
  type HubSyncFileEntry,
  type HubSyncFileNamespace,
  type HubSyncFileVersion,
  type OpLogEntry,
} from "@helm/protocol";
import { newHubId, nowIso } from "./db";

/**
 * Storage helpers for Hub's multi-device sync relay (OpLog, AES-256-GCM secrets,
 * unified workspace/attachment file manifests) and multi-region Cloud Pods.
 */

/** How long replaced and deleted files can be brought back. */
const KEPT_VERSIONS_MS = 30 * 24 * 60 * 60 * 1000;
const KEPT_VERSIONS_PER_PATH = 20;

export interface StoredSyncSecrets {
  userId: string;
  version: number;
  envelope: Record<string, unknown>;
  updatedByPodId: string | null;
  updatedAt: string;
}

export interface StoredCloudHost {
  id: string;
  region: string;
  label: string;
  endpointUrl: string;
  agentToken: string;
  maxPods: number;
  enabled: boolean;
  lastHealthAt: string | null;
  lastHealthError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredCloudPod {
  id: string;
  userId: string;
  userEmail?: string;
  userName?: string;
  hostId: string;
  region: string;
  containerName: string;
  ownerToken: string;
  /** The pod's own Hub key. */
  hubApiKey: string;
  status: HubCloudPodStatus;
  lastError: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface SyncOpRow {
  hub_seq: number;
  origin_pod_id: string;
  seq: number;
  op_id: string;
  hlc: string;
  kind: string;
  entity_id: string;
  payload_json: string;
  prev_hash: string;
  hash: string;
}

interface SyncFileRow {
  namespace: HubSyncFileNamespace;
  path: string;
  sha256: string | null;
  size_bytes: number;
  mtime_ms: number;
  executable: number;
  version: number;
  deleted: number;
  updated_by_pod_id: string | null;
  updated_at: string;
}

interface CloudHostRow {
  id: string;
  region: string;
  label: string;
  endpoint_url: string;
  agent_token: string;
  max_pods: number;
  enabled: number;
  last_health_at: string | null;
  last_health_error: string | null;
  created_at: string;
  updated_at: string;
}

interface CloudPodRow {
  id: string;
  user_id: string;
  user_email?: string | null;
  user_name?: string | null;
  host_id: string;
  region: string;
  container_name: string;
  owner_token: string;
  hub_api_key: string;
  status: HubCloudPodStatus;
  last_error: string | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MeshPeerRow {
  user_id: string;
  pod_id: string;
  key_id: string | null;
  pod_name: string;
  advertise_url: string;
  tailscale_ip: string | null;
  os: string | null;
  arch: string | null;
  version: string | null;
  browsers_json: string | null;
  harnesses_json: string | null;
  always_on: number | null;
  proof_hash: string | null;
  last_seen_at: string;
}

function parseOptionalJson<T>(raw: string | null | undefined, validate: (v: unknown) => T | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return validate(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function toMeshPeer(r: MeshPeerRow): HubMeshPeer {
  const browsers = parseOptionalJson(r.browsers_json, (v) => BrowserCapability.array().safeParse(v).data);
  const harnesses = parseOptionalJson(r.harnesses_json, (v) => PodHarness.array().safeParse(v).data);
  return {
    podId: r.pod_id,
    podName: r.pod_name,
    advertiseUrl: r.advertise_url,
    tailscaleIp: r.tailscale_ip,
    os: r.os,
    arch: r.arch,
    version: r.version,
    ...(browsers !== undefined ? { browsers } : {}),
    ...(harnesses !== undefined ? { harnesses } : {}),
    ...(r.always_on !== null && r.always_on !== undefined ? { alwaysOn: r.always_on === 1 } : {}),
    lastSeenAt: r.last_seen_at,
  };
}

function toSyncFile(r: SyncFileRow): HubSyncFileEntry {
  return {
    namespace: r.namespace,
    path: r.path,
    sha256: r.sha256,
    sizeBytes: r.size_bytes,
    mtimeMs: r.mtime_ms,
    executable: r.executable === 1,
    version: r.version,
    deleted: r.deleted === 1,
    updatedByPodId: r.updated_by_pod_id,
    updatedAt: r.updated_at,
  };
}

function toCloudHost(r: CloudHostRow): StoredCloudHost {
  return {
    id: r.id,
    region: r.region,
    label: r.label,
    endpointUrl: r.endpoint_url,
    agentToken: r.agent_token,
    maxPods: r.max_pods,
    enabled: r.enabled === 1,
    lastHealthAt: r.last_health_at,
    lastHealthError: r.last_health_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toCloudPod(r: CloudPodRow): StoredCloudPod {
  return {
    id: r.id,
    userId: r.user_id,
    ...(r.user_email ? { userEmail: r.user_email } : {}),
    ...(r.user_name ? { userName: r.user_name } : {}),
    hostId: r.host_id,
    region: r.region,
    containerName: r.container_name,
    ownerToken: r.owner_token,
    hubApiKey: r.hub_api_key,
    status: r.status,
    lastError: r.last_error,
    lastSeenAt: r.last_seen_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class HubSyncCloudStore {
  constructor(private readonly db: Database) {}

  // -- per-user sync key & preferred region --------------------------------

  /** Return (or lazily generate and persist) the user's 256-bit key for encrypted secrets sync. */
  ensureUserSyncKey(userId: string): string {
    const row = this.db.query("SELECT sync_key FROM hub_users WHERE id = ?").get(userId) as { sync_key: string | null } | null;
    if (row?.sync_key) return row.sync_key;
    const key = `hsk_${randomBytes(32).toString("base64url")}`;
    this.db
      .query("UPDATE hub_users SET sync_key = $key, updated_at = $now WHERE id = $id AND (sync_key IS NULL OR sync_key = '')")
      .run({ id: userId, key, now: nowIso() });
    const reread = this.db.query("SELECT sync_key FROM hub_users WHERE id = ?").get(userId) as { sync_key: string | null } | null;
    return reread?.sync_key ?? key;
  }

  /**
   * Return (or lazily initialize) the user's canonical mesh token so every pod signed into the
   * same Helm Hub account joins one mesh automatically. When `preferredToken` is supplied by the
   * first pod on an already-paired mesh, Hub adopts it so existing pairings stay intact.
   */
  ensureUserMeshToken(userId: string, preferredToken?: string): string {
    const row = this.db.query("SELECT mesh_token FROM hub_users WHERE id = ?").get(userId) as { mesh_token: string | null } | null;
    if (row?.mesh_token) return row.mesh_token;
    const cleaned = preferredToken?.trim();
    const candidate = cleaned && cleaned.length >= 16 && !/\s/.test(cleaned)
      ? cleaned
      : `hmt_${randomBytes(32).toString("base64url")}`;
    this.db
      .query("UPDATE hub_users SET mesh_token = $token, updated_at = $now WHERE id = $id AND (mesh_token IS NULL OR mesh_token = '')")
      .run({ id: userId, token: candidate, now: nowIso() });
    const reread = this.db.query("SELECT mesh_token FROM hub_users WHERE id = ?").get(userId) as { mesh_token: string | null } | null;
    return reread?.mesh_token ?? candidate;
  }

  /**
   * After keys stopped: the mesh gets a token which the devices that had them do not know, and only computers known to
   * have a key that works keep their place, because the others are sent that token. So one that has not announced itself
   * since the Hub began to note the key (`key_id` is null) goes too. It is back with its next announce.
   */
  renewMesh(userId: string): void {
    this.db.query(`DELETE FROM hub_mesh_peers WHERE user_id = ?1 AND (key_id IS NULL
      OR key_id NOT IN (SELECT id FROM hub_api_keys WHERE user_id = ?1 AND revoked_at IS NULL))`).run(userId);
    this.db.query("UPDATE hub_users SET mesh_token = ? WHERE id = ?").run(`hmt_${randomBytes(32).toString("base64url")}`, userId);
  }

  /** Existing mesh peer row for `(userId, podId)`, including which key currently owns it. */
  getMeshPeer(userId: string, podId: string): { keyId: string | null; podName: string; proofHash: string | null } | null {
    const row = this.db
      .query("SELECT key_id, pod_name, proof_hash FROM hub_mesh_peers WHERE user_id = ? AND pod_id = ?")
      .get(userId, podId) as { key_id: string | null; pod_name: string; proof_hash: string | null } | null;
    return row ? { keyId: row.key_id, podName: row.pod_name, proofHash: row.proof_hash } : null;
  }

  upsertMeshPeer(
    userId: string,
    keyId: string,
    peer: {
      podId: string;
      podName: string;
      advertiseUrl: string;
      tailscaleIp?: string | null;
      os?: string | null;
      arch?: string | null;
      version?: string | null;
      browsers?: readonly BrowserCapability[] | null;
      harnesses?: readonly PodHarness[] | null;
      alwaysOn?: boolean;
      proofHash?: string | null;
    },
  ): HubMeshPeer {
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO hub_mesh_peers
           (user_id, pod_id, key_id, pod_name, advertise_url, tailscale_ip, os, arch, version, browsers_json, harnesses_json, always_on, proof_hash, last_seen_at)
         VALUES ($user, $podId, $keyId, $podName, $advertiseUrl, $tailscaleIp, $os, $arch, $version, $browsers, $harnesses, $alwaysOn, $proofHash, $now)
         ON CONFLICT(user_id, pod_id) DO UPDATE SET
           key_id = excluded.key_id,
           pod_name = CASE WHEN excluded.pod_name <> '' THEN excluded.pod_name ELSE hub_mesh_peers.pod_name END,
           advertise_url = excluded.advertise_url,
           tailscale_ip = excluded.tailscale_ip,
           os = COALESCE(excluded.os, hub_mesh_peers.os),
           arch = COALESCE(excluded.arch, hub_mesh_peers.arch),
           version = COALESCE(excluded.version, hub_mesh_peers.version),
           browsers_json = COALESCE(excluded.browsers_json, hub_mesh_peers.browsers_json),
           harnesses_json = COALESCE(excluded.harnesses_json, hub_mesh_peers.harnesses_json),
           always_on = COALESCE(excluded.always_on, hub_mesh_peers.always_on),
           -- The first proof stays while the same key holds the row: another computer with that shared key cannot replace it.
           proof_hash = CASE WHEN hub_mesh_peers.key_id = excluded.key_id AND hub_mesh_peers.proof_hash IS NOT NULL
             THEN hub_mesh_peers.proof_hash ELSE COALESCE(excluded.proof_hash, hub_mesh_peers.proof_hash) END,
           last_seen_at = excluded.last_seen_at`,
      )
      .run({
        user: userId,
        podId: peer.podId,
        keyId,
        podName: peer.podName,
        advertiseUrl: peer.advertiseUrl,
        tailscaleIp: peer.tailscaleIp ?? null,
        os: peer.os ?? null,
        arch: peer.arch ?? null,
        version: peer.version ?? null,
        browsers: peer.browsers !== undefined && peer.browsers !== null ? JSON.stringify(peer.browsers) : null,
        harnesses: peer.harnesses !== undefined && peer.harnesses !== null ? JSON.stringify(peer.harnesses) : null,
        alwaysOn: peer.alwaysOn === undefined ? null : peer.alwaysOn ? 1 : 0,
        proofHash: peer.proofHash ?? null,
        now,
      });
    const row = this.db
      .query("SELECT * FROM hub_mesh_peers WHERE user_id = ? AND pod_id = ?")
      .get(userId, peer.podId) as MeshPeerRow;
    return toMeshPeer(row);
  }

  listMeshPeers(userId: string): HubMeshPeer[] {
    const rows = this.db
      .query(
        `SELECT p.*, k.kind AS key_kind FROM hub_mesh_peers p
         LEFT JOIN hub_api_keys k ON k.id = p.key_id AND k.user_id = p.user_id
         WHERE p.user_id = ?
         ORDER BY p.last_seen_at DESC, p.pod_id ASC`,
      )
      .all(userId) as (MeshPeerRow & { key_kind: string | null })[];
    return rows.map((row) => {
      const peer = toMeshPeer(row);
      // Only a genuine `kind = 'cloud'` key may claim `alwaysOn: true`.
      if (row.key_kind !== "cloud" && peer.alwaysOn) {
        return { ...peer, alwaysOn: false };
      }
      return peer;
    });
  }

  /** Map `key_id` → `pod_id` for computers that have announced themselves in `hub_mesh_peers`. */
  meshPeerPodsByKeyId(userId: string): Map<string, string> {
    const rows = this.db
      .query("SELECT key_id, pod_id FROM hub_mesh_peers WHERE user_id = ? AND key_id IS NOT NULL ORDER BY last_seen_at DESC")
      .all(userId) as { key_id: string; pod_id: string }[];
    const map = new Map<string, string>();
    for (const row of rows) {
      if (!map.has(row.key_id)) map.set(row.key_id, row.pod_id);
    }
    return map;
  }

  /** Latest `hub_mesh_peers` record announced by this user's own cloud container key (`kind = 'cloud'`). */
  findCloudMeshPeer(userId: string): HubMeshPeer | null {
    const row = this.db
      .query(
        `SELECT p.* FROM hub_mesh_peers p
         INNER JOIN hub_api_keys k ON k.id = p.key_id AND k.user_id = p.user_id
         WHERE p.user_id = ? AND k.kind = 'cloud' AND k.revoked_at IS NULL
         ORDER BY p.last_seen_at DESC LIMIT 1`,
      )
      .get(userId) as MeshPeerRow | null;
    return row ? toMeshPeer(row) : null;
  }

  getUserPreferredRegion(userId: string): string | null {
    const row = this.db.query("SELECT preferred_region FROM hub_users WHERE id = ?").get(userId) as { preferred_region: string | null } | null;
    return row?.preferred_region ?? null;
  }

  setUserPreferredRegion(userId: string, region: string): void {
    this.db
      .query("UPDATE hub_users SET preferred_region = $region, updated_at = $now WHERE id = $id")
      .run({ id: userId, region, now: nowIso() });
  }

  /** Effective per-user synced storage quota in bytes (default 20 GiB when NULL). */
  getUserStorageQuotaBytes(userId: string): number {
    const row = this.db
      .query("SELECT storage_quota_bytes FROM hub_users WHERE id = ?")
      .get(userId) as { storage_quota_bytes: number | null } | null;
    const raw = row?.storage_quota_bytes;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_USER_STORAGE_QUOTA_BYTES;
  }

  setUserStorageQuotaBytes(userId: string, quotaBytes: number | null): void {
    const clean = quotaBytes !== null && Number.isFinite(quotaBytes) && quotaBytes > 0 ? Math.floor(quotaBytes) : null;
    this.db
      .query("UPDATE hub_users SET storage_quota_bytes = $quota, updated_at = $now WHERE id = $id")
      .run({ id: userId, quota: clean, now: nowIso() });
  }

  /** Total live synced bytes across workspace + attachments for `userId` (optionally excluding one path being replaced). */
  getUserStorageUsedBytes(userId: string, exclude?: { namespace: HubSyncFileNamespace; path: string }): number {
    if (exclude) {
      const row = this.db
        .query(
          `SELECT COALESCE(SUM(size_bytes), 0) AS total FROM hub_sync_files
           WHERE user_id = ? AND deleted = 0 AND NOT (namespace = ? AND path = ?)`,
        )
        .get(userId, exclude.namespace, exclude.path) as { total: number | null };
      return row?.total ?? 0;
    }
    const row = this.db
      .query("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM hub_sync_files WHERE user_id = ? AND deleted = 0")
      .get(userId) as { total: number | null };
    return row?.total ?? 0;
  }

  // -- OpLog relay ---------------------------------------------------------

  getOpLogCursor(userId: string): { cursor: Record<string, number>; latestHubSeq: number } {
    // Every beat asks this: one index seek per pod instead of reading every op.
    const rows = this.db
      .query(
        `WITH RECURSIVE known(pod) AS (
           SELECT MIN(origin_pod_id) FROM hub_sync_ops WHERE user_id = $user
           UNION ALL
           SELECT (SELECT MIN(o.origin_pod_id) FROM hub_sync_ops o WHERE o.user_id = $user AND o.origin_pod_id > known.pod) FROM known WHERE known.pod IS NOT NULL
         )
         SELECT pod AS origin_pod_id, (SELECT MAX(o.seq) FROM hub_sync_ops o WHERE o.user_id = $user AND o.origin_pod_id = known.pod) AS max_seq
         FROM known WHERE pod IS NOT NULL`,
      )
      .all({ user: userId }) as { origin_pod_id: string; max_seq: number }[];
    const cursor: Record<string, number> = {};
    for (const r of rows) cursor[r.origin_pod_id] = r.max_seq;
    const latest = this.db
      .query("SELECT MAX(hub_seq) AS max_hub_seq FROM hub_sync_ops WHERE user_id = ?")
      .get(userId) as { max_hub_seq: number | null } | null;
    return { cursor, latestHubSeq: latest?.max_hub_seq ?? 0 };
  }

  insertSyncOps(userId: string, ops: readonly OpLogEntry[]): { stored: number; cursor: Record<string, number> } {
    const now = nowIso();
    const stmt = this.db.query(
      `INSERT OR IGNORE INTO hub_sync_ops
         (user_id, origin_pod_id, seq, op_id, hlc, kind, entity_id, payload_json, prev_hash, hash, received_at)
       VALUES ($user, $pod, $seq, $opId, $hlc, $kind, $entityId, $payload, $prevHash, $hash, $now)`,
    );
    let stored = 0;
    this.db.transaction(() => {
      for (const op of ops) {
        const res = stmt.run({
          user: userId,
          pod: op.podId,
          seq: op.seq,
          opId: op.opId,
          hlc: op.hlc,
          kind: op.kind,
          entityId: op.entityId,
          payload: JSON.stringify(op.payload),
          prevHash: op.prevHash,
          hash: op.hash,
          now,
        });
        stored += res.changes;
      }
    })();
    return { stored, cursor: this.getOpLogCursor(userId).cursor };
  }

  pullSyncOps(userId: string, sinceCursor: Record<string, number>, limit = 500): { ops: OpLogEntry[]; hasMore: boolean; cursor: Record<string, number> } {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const { cursor } = this.getOpLogCursor(userId);
    // Only pods with news cost anything, and then only what the page needs: an up-to-date caller reads no op at all.
    const news = this.db.query("SELECT hub_seq FROM hub_sync_ops WHERE user_id = ? AND origin_pod_id = ? AND seq > ? ORDER BY seq LIMIT ?");
    const hubSeqs = Object.entries(cursor).flatMap(([podId, newest]) => {
      const since = Object.hasOwn(sinceCursor, podId) ? sinceCursor[podId]! : -1;
      return newest > since ? (news.all(userId, podId, since, safeLimit + 1) as { hub_seq: number }[]).map((r) => r.hub_seq) : [];
    });
    const rows = hubSeqs.length
      ? (this.db
          .query("SELECT * FROM hub_sync_ops WHERE hub_seq IN (SELECT value FROM json_each(?)) ORDER BY hub_seq")
          .all(JSON.stringify(hubSeqs.sort((a, b) => a - b).slice(0, safeLimit + 1))) as SyncOpRow[])
      : [];

    const hasMore = rows.length > safeLimit;
    const page = hasMore ? rows.slice(0, safeLimit) : rows;
    const ops: OpLogEntry[] = page.map((r) => ({
      seq: r.seq,
      podId: r.origin_pod_id as OpLogEntry["podId"],
      hlc: r.hlc as OpLogEntry["hlc"],
      opId: r.op_id as OpLogEntry["opId"],
      kind: r.kind as OpLogEntry["kind"],
      entityId: r.entity_id,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
      prevHash: r.prev_hash,
      hash: r.hash,
    }));
    return { ops, hasMore, cursor };
  }

  // -- Encrypted secrets relay ---------------------------------------------

  getSyncSecrets(userId: string): StoredSyncSecrets | null {
    const row = this.db
      .query("SELECT user_id, version, envelope_json, updated_by_pod_id, updated_at FROM hub_sync_secrets WHERE user_id = ?")
      .get(userId) as { user_id: string; version: number; envelope_json: string; updated_by_pod_id: string | null; updated_at: string } | null;
    if (!row) return null;
    return {
      userId: row.user_id,
      version: row.version,
      envelope: JSON.parse(row.envelope_json) as Record<string, unknown>,
      updatedByPodId: row.updated_by_pod_id,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Optimistic-concurrency write of the AES-256-GCM encrypted secrets envelope.
   * Returns `{ ok: true, record }` on success or `{ ok: false, current }` on version conflict.
   */
  putSyncSecrets(input: {
    userId: string;
    expectedVersion: number;
    envelope: Record<string, unknown>;
    podId?: string | null;
  }): { ok: true; record: StoredSyncSecrets } | { ok: false; current: StoredSyncSecrets | null } {
    const now = nowIso();
    return this.db.transaction(() => {
      const existing = this.getSyncSecrets(input.userId);
      const currentVersion = existing?.version ?? 0;
      if (currentVersion !== input.expectedVersion) {
        return { ok: false as const, current: existing };
      }
      const nextVersion = currentVersion + 1;
      if (!existing) {
        this.db
          .query(
            `INSERT INTO hub_sync_secrets (user_id, version, envelope_json, updated_by_pod_id, updated_at)
             VALUES ($user, $version, $envelope, $pod, $now)`,
          )
          .run({
            user: input.userId,
            version: nextVersion,
            envelope: JSON.stringify(input.envelope),
            pod: input.podId ?? null,
            now,
          });
      } else {
        this.db
          .query(
            `UPDATE hub_sync_secrets SET version = $version, envelope_json = $envelope, updated_by_pod_id = $pod, updated_at = $now
             WHERE user_id = $user`,
          )
          .run({
            user: input.userId,
            version: nextVersion,
            envelope: JSON.stringify(input.envelope),
            pod: input.podId ?? null,
            now,
          });
      }
      return { ok: true as const, record: this.getSyncSecrets(input.userId)! };
    })();
  }

  // -- Unified workspace & attachment file manifest ------------------------

  listSyncFiles(userId: string, namespace: HubSyncFileNamespace, includeDeleted = true): HubSyncFileEntry[] {
    const sql = includeDeleted
      ? "SELECT * FROM hub_sync_files WHERE user_id = ? AND namespace = ? ORDER BY path ASC"
      : "SELECT * FROM hub_sync_files WHERE user_id = ? AND namespace = ? AND deleted = 0 ORDER BY path ASC";
    return (this.db.query(sql).all(userId, namespace) as SyncFileRow[]).map(toSyncFile);
  }

  getSyncFile(userId: string, namespace: HubSyncFileNamespace, path: string): HubSyncFileEntry | null {
    const row = this.db
      .query("SELECT * FROM hub_sync_files WHERE user_id = ? AND namespace = ? AND path = ?")
      .get(userId, namespace, path) as SyncFileRow | null;
    return row ? toSyncFile(row) : null;
  }

  /**
   * Replaces what is at a path, or deletes it (`content: null`), if its version is still `expectedVersion` (0: nothing was ever there).
   * What was there is kept, see {@link dropOldVersions}. On a mismatch nothing changes and `current` says what is there.
   */
  writeSyncFile(input: {
    userId: string;
    namespace: HubSyncFileNamespace;
    path: string;
    expectedVersion: number;
    content: { sha256: string; sizeBytes: number; mtimeMs: number; executable: boolean } | null;
    updatedByPodId?: string | null;
  }): { ok: true; entry: HubSyncFileEntry } | { ok: false; current: HubSyncFileEntry | null } {
    const { userId, namespace, path, content } = input;
    return this.db.transaction(() => {
      const existing = this.getSyncFile(userId, namespace, path);
      if ((existing?.version ?? 0) !== input.expectedVersion) return { ok: false as const, current: existing };
      const now = nowIso();
      if (existing?.sha256 && existing.sha256 !== content?.sha256) {
        this.db
          .query(
            `INSERT INTO hub_sync_file_versions (user_id, namespace, path, version, sha256, size_bytes, mtime_ms, executable, replaced_at)
             SELECT user_id, namespace, path, version, sha256, size_bytes, mtime_ms, executable, $now FROM hub_sync_files
             WHERE user_id = $user AND namespace = $ns AND path = $path`,
          )
          .run({ user: userId, ns: namespace, path, now });
      }
      this.db
        .query(
          `INSERT INTO hub_sync_files (user_id, namespace, path, sha256, size_bytes, mtime_ms, executable, version, deleted, updated_by_pod_id, updated_at)
           VALUES ($user, $ns, $path, $sha, $size, $mtime, $executable, $version, $deleted, $pod, $now)
           ON CONFLICT(user_id, namespace, path) DO UPDATE SET
             sha256 = excluded.sha256, size_bytes = excluded.size_bytes, mtime_ms = excluded.mtime_ms, executable = excluded.executable,
             version = excluded.version, deleted = excluded.deleted, updated_by_pod_id = excluded.updated_by_pod_id, updated_at = excluded.updated_at`,
        )
        .run({
          user: userId,
          ns: namespace,
          path,
          sha: content?.sha256 ?? null,
          size: content?.sizeBytes ?? 0,
          mtime: Math.round(content?.mtimeMs ?? Date.now()),
          executable: content?.executable ? 1 : 0,
          version: input.expectedVersion + 1,
          deleted: content ? 0 : 1,
          pod: input.updatedByPodId ?? null,
          now,
        });
      return { ok: true as const, entry: this.getSyncFile(userId, namespace, path)! };
    })();
  }

  /** What the Hub still has of replaced and deleted files, newest first; of one path when given. */
  listSyncFileVersions(userId: string, namespace: HubSyncFileNamespace, path?: string): HubSyncFileVersion[] {
    const rows = this.db
      .query(
        `SELECT * FROM hub_sync_file_versions WHERE user_id = $user AND namespace = $ns AND ($path IS NULL OR path = $path)
         ORDER BY replaced_at DESC, path ASC, version DESC`,
      )
      .all({ user: userId, ns: namespace, path: path ?? null }) as (SyncFileRow & { sha256: string; replaced_at: string })[];
    return rows.map((r) => ({
      path: r.path,
      version: r.version,
      sha256: r.sha256,
      sizeBytes: r.size_bytes,
      mtimeMs: r.mtime_ms,
      executable: r.executable === 1,
      replacedAt: r.replaced_at,
    }));
  }

  /**
   * Forgets a user's replaced content after 30 days. Sooner only where a file that changes all the time would fill the disk: a path keeps its
   * newest 20, and all of it together may take as much room as the user's quota. Returns the hashes that lost a use.
   */
  dropOldVersions(userId: string, nowMs = Date.now()): string[] {
    const rows = this.db
      .query(
        `DELETE FROM hub_sync_file_versions WHERE rowid IN (
           SELECT id FROM (
             SELECT rowid AS id, replaced_at,
               ROW_NUMBER() OVER (PARTITION BY namespace, path ORDER BY version DESC) AS nth,
               SUM(size_bytes) OVER (ORDER BY replaced_at DESC, rowid DESC) AS total
             FROM hub_sync_file_versions WHERE user_id = $user
           ) WHERE nth > $perPath OR total > $quota OR replaced_at < $oldest
         ) RETURNING sha256`,
      )
      .all({
        user: userId,
        perPath: KEPT_VERSIONS_PER_PATH,
        quota: this.getUserStorageQuotaBytes(userId),
        oldest: new Date(nowMs - KEPT_VERSIONS_MS).toISOString(),
      }) as { sha256: string }[];
    return [...new Set(rows.map((r) => r.sha256))];
  }

  /** The content of a user's files and of what the Hub kept of them, to be removed with the account. */
  userBlobs(userId: string): string[] {
    const rows = this.db
      .query("SELECT sha256 FROM hub_sync_files WHERE user_id = $user AND sha256 IS NOT NULL UNION SELECT sha256 FROM hub_sync_file_versions WHERE user_id = $user")
      .all({ user: userId }) as { sha256: string }[];
    return rows.map((r) => r.sha256);
  }

  /** Whether any file, or any kept version of one, of any user still needs this content; `except` one user. */
  isBlobReferenced(sha256: string, except = ""): boolean {
    return this.db
      .query(`SELECT 1 FROM hub_sync_files WHERE sha256 = $sha AND user_id <> $except
              UNION ALL SELECT 1 FROM hub_sync_file_versions WHERE sha256 = $sha AND user_id <> $except LIMIT 1`)
      .get({ sha: sha256, except }) !== null;
  }

  // -- Multi-region Cloud Pod Hosts ----------------------------------------

  createCloudHost(input: {
    region: string;
    label: string;
    endpointUrl: string;
    agentToken: string;
    enabled?: boolean;
  }): StoredCloudHost {
    const id = newHubId("chst");
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO hub_cloud_hosts (id, region, label, endpoint_url, agent_token, max_pods, enabled, created_at, updated_at)
         VALUES ($id, $region, $label, $url, $token, 0, $enabled, $now, $now)`, // max_pods is for the host itself to say.
      )
      .run({
        id,
        region: input.region.trim().toLowerCase(),
        label: input.label.trim(),
        url: input.endpointUrl.trim().replace(/\/+$/, ""),
        token: input.agentToken.trim(),
        enabled: input.enabled === false ? 0 : 1,
        now,
      });
    return this.getCloudHost(id)!;
  }

  getCloudHost(id: string): StoredCloudHost | null {
    const row = this.db.query("SELECT * FROM hub_cloud_hosts WHERE id = ?").get(id) as CloudHostRow | null;
    return row ? toCloudHost(row) : null;
  }

  listCloudHosts(opts: { enabledOnly?: boolean } = {}): StoredCloudHost[] {
    const sql = opts.enabledOnly
      ? "SELECT * FROM hub_cloud_hosts WHERE enabled = 1 ORDER BY region ASC, created_at ASC"
      : "SELECT * FROM hub_cloud_hosts ORDER BY region ASC, created_at ASC";
    return (this.db.query(sql).all() as CloudHostRow[]).map(toCloudHost);
  }

  updateCloudHost(
    id: string,
    patch: Partial<{ label: string; region: string; endpointUrl: string; agentToken: string; maxPods: number; enabled: boolean; lastHealthAt: string | null; lastHealthError: string | null }>,
  ): StoredCloudHost | null {
    const cur = this.getCloudHost(id);
    if (!cur) return null;
    this.db
      .query(
        `UPDATE hub_cloud_hosts
         SET region = $region, label = $label, endpoint_url = $url, agent_token = $token, max_pods = $maxPods,
             enabled = $enabled, last_health_at = $healthAt, last_health_error = $healthErr, updated_at = $now
         WHERE id = $id`,
      )
      .run({
        id,
        region: patch.region !== undefined ? patch.region.trim().toLowerCase() : cur.region,
        label: patch.label !== undefined ? patch.label.trim() : cur.label,
        url: patch.endpointUrl !== undefined ? patch.endpointUrl.trim().replace(/\/+$/, "") : cur.endpointUrl,
        token: patch.agentToken !== undefined ? patch.agentToken.trim() : cur.agentToken,
        maxPods: patch.maxPods !== undefined ? patch.maxPods : cur.maxPods,
        enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled ? 1 : 0,
        healthAt: patch.lastHealthAt !== undefined ? patch.lastHealthAt : cur.lastHealthAt,
        healthErr: patch.lastHealthError !== undefined ? patch.lastHealthError : cur.lastHealthError,
        now: nowIso(),
      });
    return this.getCloudHost(id);
  }

  deleteCloudHost(id: string): boolean {
    return this.db.query("DELETE FROM hub_cloud_hosts WHERE id = ?").run(id).changes > 0;
  }

  countPodsByHost(): Map<string, number> {
    const rows = this.db
      .query("SELECT host_id, COUNT(*) AS cnt FROM hub_cloud_pods GROUP BY host_id")
      .all() as { host_id: string; cnt: number }[];
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.host_id, r.cnt);
    return counts;
  }

  sanitizeCloudHost(host: StoredCloudHost, activePods?: number): HubCloudHost {
    const count = activePods ?? (this.countPodsByHost().get(host.id) ?? 0);
    return {
      id: host.id,
      region: host.region,
      label: host.label,
      endpointUrl: host.endpointUrl,
      maxPods: host.maxPods,
      activePods: count,
      enabled: host.enabled,
      lastHealthAt: host.lastHealthAt,
      lastHealthError: host.lastHealthError,
      createdAt: host.createdAt,
      updatedAt: host.updatedAt,
    };
  }

  listAvailableRegions(): HubCloudRegionInfo[] {
    const hosts = this.listCloudHosts({ enabledOnly: true });
    const counts = this.countPodsByHost();
    const byRegion = new Map<string, HubCloudRegionInfo>();
    for (const h of hosts) {
      const used = counts.get(h.id) ?? 0;
      const free = Math.max(0, h.maxPods - used);
      const existing = byRegion.get(h.region);
      if (existing) {
        existing.availableSlots += free;
        existing.hostCount += 1;
      } else {
        byRegion.set(h.region, { region: h.region, label: h.label, availableSlots: free, hostCount: 1 });
      }
    }
    return [...byRegion.values()];
  }

  // -- Per-user Cloud Pods -------------------------------------------------

  upsertCloudPod(input: {
    userId: string;
    hostId: string;
    region: string;
    containerName: string;
    ownerToken: string;
    hubApiKey: string;
    status: HubCloudPodStatus;
    lastError?: string | null;
    lastSeenAt?: string | null;
  }): StoredCloudPod {
    const now = nowIso();
    const existing = this.getCloudPodByUser(input.userId);
    const id = existing?.id ?? newHubId("cpod");
    this.db
      .query(
        `INSERT INTO hub_cloud_pods (id, user_id, host_id, region, container_name, owner_token, hub_api_key, status, last_error, last_seen_at, created_at, updated_at)
         VALUES ($id, $user, $host, $region, $container, $token, $key, $status, $err, $seen, $now, $now)
         ON CONFLICT(user_id) DO UPDATE SET
           host_id = excluded.host_id, region = excluded.region, container_name = excluded.container_name,
           owner_token = excluded.owner_token, hub_api_key = excluded.hub_api_key, status = excluded.status, last_error = excluded.last_error,
           last_seen_at = COALESCE(excluded.last_seen_at, hub_cloud_pods.last_seen_at), updated_at = excluded.updated_at`,
      )
      .run({
        id,
        user: input.userId,
        host: input.hostId,
        region: input.region.trim().toLowerCase(),
        container: input.containerName,
        token: input.ownerToken,
        key: input.hubApiKey,
        status: input.status,
        err: input.lastError ?? null,
        seen: input.lastSeenAt ?? null,
        now,
      });
    this.db.query("INSERT INTO hub_cloud_files (user_id, host_id) VALUES (?, ?) ON CONFLICT DO UPDATE SET forgotten_pod = 0").run(input.userId, input.hostId);
    return this.getCloudPodByUser(input.userId)!;
  }

  /** The hosts that have files of a user, also from a container they no longer have. */
  hostsWithFiles(userId: string): StoredCloudHost[] {
    return (this.db.query("SELECT h.* FROM hub_cloud_hosts h JOIN hub_cloud_files f ON f.host_id = h.id WHERE f.user_id = ?").all(userId) as CloudHostRow[]).map(toCloudHost);
  }

  /** Whether a host may still run a container of a user that the Hub has no record of any more. */
  setPodForgotten(userId: string, hostId: string, forgotten: boolean): void {
    this.db.query("UPDATE hub_cloud_files SET forgotten_pod = ? WHERE user_id = ? AND host_id = ?").run(forgotten ? 1 : 0, userId, hostId);
  }

  forgottenPods(): { userId: string; host: StoredCloudHost }[] {
    const rows = this.db.query("SELECT f.user_id, h.* FROM hub_cloud_files f JOIN hub_cloud_hosts h ON h.id = f.host_id WHERE f.forgotten_pod = 1").all() as (CloudHostRow & { user_id: string })[];
    return rows.map((row) => ({ userId: row.user_id, host: toCloudHost(row) }));
  }

  /** The email addresses of everybody who has files on a host. */
  filesOnHost(hostId: string): string[] {
    return (this.db.query("SELECT u.email FROM hub_users u JOIN hub_cloud_files f ON f.user_id = u.id WHERE f.host_id = ? ORDER BY u.email").all(hostId) as { email: string }[]).map((r) => r.email);
  }

  cloudFilesDeleted(userId: string, hostId: string): void {
    this.db.query("DELETE FROM hub_cloud_files WHERE user_id = ? AND host_id = ?").run(userId, hostId);
  }

  getCloudPodByUser(userId: string): StoredCloudPod | null {
    const row = this.db
      .query(
        `SELECT p.*, u.email AS user_email, u.name AS user_name
         FROM hub_cloud_pods p LEFT JOIN hub_users u ON u.id = p.user_id
         WHERE p.user_id = ?`,
      )
      .get(userId) as CloudPodRow | null;
    return row ? toCloudPod(row) : null;
  }

  listCloudPods(): StoredCloudPod[] {
    const rows = this.db
      .query(
        `SELECT p.*, u.email AS user_email, u.name AS user_name
         FROM hub_cloud_pods p LEFT JOIN hub_users u ON u.id = p.user_id
         ORDER BY p.created_at DESC`,
      )
      .all() as CloudPodRow[];
    return rows.map(toCloudPod);
  }

  updateCloudPodStatus(userId: string, status: HubCloudPodStatus, opts: { lastError?: string | null; lastSeenAt?: string | null } = {}): StoredCloudPod | null {
    const cur = this.getCloudPodByUser(userId);
    if (!cur) return null;
    this.db
      .query(
        `UPDATE hub_cloud_pods SET status = $status, last_error = $err, last_seen_at = $seen, updated_at = $now WHERE user_id = $user`,
      )
      .run({
        user: userId,
        status,
        err: opts.lastError !== undefined ? opts.lastError : cur.lastError,
        seen: opts.lastSeenAt !== undefined ? opts.lastSeenAt : cur.lastSeenAt,
        now: nowIso(),
      });
    return this.getCloudPodByUser(userId);
  }

  deleteCloudPodByUser(userId: string): boolean {
    return this.db.query("DELETE FROM hub_cloud_pods WHERE user_id = ?").run(userId).changes > 0;
  }

  sanitizeCloudPod(pod: StoredCloudPod, publicUrl: string): HubCloudPod {
    return {
      id: pod.id,
      userId: pod.userId,
      ...(pod.userEmail ? { userEmail: pod.userEmail } : {}),
      ...(pod.userName ? { userName: pod.userName } : {}),
      hostId: pod.hostId,
      region: pod.region,
      containerName: pod.containerName,
      proxyUrl: `${publicUrl.replace(/\/+$/, "")}/pods/me`,
      status: pod.status,
      lastError: pod.lastError,
      lastSeenAt: pod.lastSeenAt,
      createdAt: pod.createdAt,
      updatedAt: pod.updatedAt,
    };
  }
}
