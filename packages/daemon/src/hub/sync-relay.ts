import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HelmCore, SyncCursor } from "@helm/core";
import type {
  HubCloudFolderStatus,
  HubSyncFileEntry,
  HubSyncFileNamespace,
  OpLogEntry,
} from "@helm/protocol";
import {
  decryptSecretsPayload,
  encryptSecretsPayload,
  type EncryptedSecretsEnvelope,
} from "../mesh/secrets-sync";
import type { SecretStore } from "../secrets";
import {
  DEFAULT_MAX_SYNC_FILE_BYTES,
  defaultCloudFolderPath,
  syncDirectoryWithHub,
  type HubFileTransport,
} from "../files/cloud-folder-sync";
import type { HubClient } from "./client";
import { errorMessage, type Logger } from "../util/log";

/**
 * Daemon-side Helm Hub Sync Relay:
 * - OpLog sync (laptop <-> Hub <-> Cloud Pod, zero Tailscale required)
 * - AES-256-GCM encrypted secrets sync (LWW merge with optimistic concurrency)
 * - Chat attachments sync (via Hub `attachments` namespace)
 * - Cross-platform local Cloud folder (`~/Helm/Cloud` or `/workspace`) <-> Hub `workspace` namespace
 */

export interface HubSyncRunResult {
  ok: true;
  opLog: { pulled: number; pushed: number };
  secrets: { merged: boolean; applied: number; deleted: number };
  attachments: { uploaded: number; downloaded: number };
  files: { uploaded: number; downloaded: number; deleted: number; conflicts: number };
  status: HubCloudFolderStatus;
}

export interface HubSyncRelayDeps {
  core: HelmCore;
  secrets: SecretStore;
  hubClient: HubClient;
  dataDir: string;
  attachmentsDir: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  logger?: Logger;
  onOpsApplied?: (count: number) => void;
}

const SYNC_KEY_SECRET_NAME = "hub_sync_key";
const HUB_SYNC_INTERVAL_MS = 15_000;
const OP_PAGE_LIMIT = 500;
const OP_PAGE_BYTES = 1_000_000;

export class HubSyncRelay {
  private readonly fetchImpl: typeof fetch;
  private timer?: ReturnType<typeof setInterval>;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private running = false;
  private inflight?: Promise<HubSyncRunResult>;
  private syncKeyCache?: string;

  private lastSyncedAt: string | null = null;
  private lastOpSyncAt: string | null = null;
  private lastSecretsSyncAt: string | null = null;
  private lastError: string | null = null;
  private fileCount = 0;
  private attachmentCount = 0;

  constructor(private readonly deps: HubSyncRelayDeps) {
    this.fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** Resolved local Cloud folder path (`HELM_CLOUD_WORKSPACE_DIR` → saved config override → `~/Helm/Cloud`). */
  getCloudFolderPath(): string {
    const env = this.deps.env ?? process.env;
    if (env.HELM_CLOUD_WORKSPACE_DIR?.trim()) return defaultCloudFolderPath(env);
    const configured = this.deps.hubClient.getConfig().cloudFolderPath?.trim();
    if (configured) return configured;
    return defaultCloudFolderPath(env);
  }

  getStatus(): HubCloudFolderStatus {
    const cfg = this.deps.hubClient.getConfig();
    const active = this.deps.hubClient.getActiveConnection();
    return {
      enabled: cfg.enabled && cfg.syncData !== false && cfg.cloudFolderEnabled !== false,
      configured: !!active,
      folderPath: this.getCloudFolderPath(),
      syncing: !!this.inflight,
      fileCount: this.fileCount,
      attachmentCount: this.attachmentCount,
      lastSyncedAt: this.lastSyncedAt,
      lastOpSyncAt: this.lastOpSyncAt,
      lastSecretsSyncAt: this.lastSecretsSyncAt,
      lastError: this.lastError,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const kick = () => {
      if (!this.running) return;
      const cfg = this.deps.hubClient.getConfig();
      if (!cfg.enabled || cfg.syncData === false || !this.deps.hubClient.getActiveConnection()) return;
      void this.syncNow().catch((err) => {
        this.lastError = errorMessage(err);
        this.deps.logger?.warn("hub sync relay tick failed", { error: this.lastError });
      });
    };
    const intervalMs = Math.max(5_000, Math.min(60_000, (this.deps.hubClient.getConfig().syncIntervalSec ?? 15) * 1000 || HUB_SYNC_INTERVAL_MS));
    this.timer = setInterval(kick, intervalMs);
    this.timer.unref?.();
    // Run an initial sync shortly after startup.
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      kick();
    }, 1_500);
    this.initialTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Ensure the local Cloud folder exists and run one full sync pass (deduped single-flight). */
  syncNow(): Promise<HubSyncRunResult> {
    if (this.inflight) return this.inflight;
    const run = this.runFullSync().finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }

  private async hubJson<T>(
    conn: { url: string; apiKey: string },
    path: string,
    opts: { method?: string; body?: unknown; allowStatus?: number[] } = {},
  ): Promise<{ status: number; data: T }> {
    const res = await this.fetchImpl(`${conn.url}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        authorization: `Bearer ${conn.apiKey}`,
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    if (!res.ok && !(opts.allowStatus ?? []).includes(res.status)) {
      const msg = typeof (parsed as { error?: unknown })?.error === "string" ? String((parsed as { error: string }).error) : `HTTP ${res.status}`;
      throw new Error(`Hub sync ${path}: ${msg}`);
    }
    return { status: res.status, data: parsed as T };
  }

  private async ensureSyncKey(conn: { url: string; apiKey: string }): Promise<string> {
    if (this.syncKeyCache) return this.syncKeyCache;
    const env = this.deps.env ?? process.env;
    const fromEnv = env.HELM_SYNC_KEY?.trim();
    if (fromEnv) {
      this.syncKeyCache = fromEnv;
      return fromEnv;
    }
    const stored = this.deps.secrets.resolveRef(`secret:${SYNC_KEY_SECRET_NAME}`);
    if (stored) {
      this.syncKeyCache = stored;
      return stored;
    }
    const { data } = await this.hubJson<{ syncKey?: string }>(conn, "/api/sync/key");
    if (!data.syncKey) throw new Error("Hub did not return a per-user syncKey");
    this.deps.secrets.set(SYNC_KEY_SECRET_NAME, data.syncKey);
    this.syncKeyCache = data.syncKey;
    return data.syncKey;
  }

  /** Step 1: Bidirectional OpLog sync through Hub. */
  private async syncOpLog(conn: { url: string; apiKey: string }): Promise<{ pulled: number; pushed: number }> {
    let pulled = 0;
    let pushed = 0;
    const core = this.deps.core;

    // Pull missing ops from Hub in pages.
    for (let page = 0; page < 100; page++) {
      const cursor = encodeURIComponent(JSON.stringify(core.getSyncCursor()));
      const { data } = await this.hubJson<{ ops?: OpLogEntry[]; hasMore?: boolean }>(
        conn,
        `/api/sync/ops?cursor=${cursor}&limit=${OP_PAGE_LIMIT}`,
      );
      const ops = Array.isArray(data.ops) ? data.ops : [];
      if (ops.length === 0) break;
      const res = core.applyRemoteOps(ops, { reportBulkProgress: false });
      pulled += res.applied;
      if (!data.hasMore || (res.applied === 0 && res.duplicates === 0)) break;
    }
    if (pulled > 0) this.deps.onOpsApplied?.(pulled);

    // Push any local ops Hub does not yet have.
    const curResp = await this.hubJson<{ cursor?: SyncCursor }>(conn, "/api/sync/cursor");
    let remoteCursor: SyncCursor = curResp.data.cursor ?? {};
    for (let page = 0; page < 100; page++) {
      const { ops, more } = core.exportOpsPage(remoteCursor, OP_PAGE_LIMIT, OP_PAGE_BYTES);
      if (ops.length === 0) break;
      const before = JSON.stringify(remoteCursor);
      const ack = await this.hubJson<{ cursor?: SyncCursor }>(conn, "/api/sync/ops", {
        method: "POST",
        body: { ops },
      });
      pushed += ops.length;
      remoteCursor = ack.data.cursor ?? remoteCursor;
      if (!more || JSON.stringify(remoteCursor) === before) break;
    }

    this.lastOpSyncAt = new Date().toISOString();
    return { pulled, pushed };
  }

  /** Step 2: End-to-end AES-256-GCM encrypted secrets sync with optimistic concurrency retry. */
  private async syncSecrets(conn: { url: string; apiKey: string }): Promise<{ merged: boolean; applied: number; deleted: number }> {
    const syncKey = await this.ensureSyncKey(conn);
    let applied = 0;
    let deleted = 0;

    for (let attempt = 0; attempt < 3; attempt++) {
      const remote = await this.hubJson<{ version: number; encrypted: EncryptedSecretsEnvelope | null }>(conn, "/api/sync/secrets");
      const beforeExport = JSON.stringify(this.deps.secrets.exportSyncState());
      let remotePlainBefore: string | null = null;
      if (remote.data.encrypted) {
        try {
          const decrypted = decryptSecretsPayload(syncKey, remote.data.encrypted);
          remotePlainBefore = JSON.stringify(decrypted);
          const merged = this.deps.secrets.mergeSyncState(decrypted);
          applied += merged.applied;
          deleted += merged.deleted;
        } catch (err) {
          this.deps.logger?.warn("skipping unreadable remote secrets envelope", { error: errorMessage(err) });
          return { merged: false, applied, deleted };
        }
      }
      const afterState = this.deps.secrets.exportSyncState();
      const afterJson = JSON.stringify(afterState);
      // Skip uploading if remote already holds the exact same merged state.
      if (remotePlainBefore !== null && remotePlainBefore === afterJson) {
        this.lastSecretsSyncAt = new Date().toISOString();
        return { merged: beforeExport !== afterJson, applied, deleted };
      }
      // Also skip if both sides are completely empty.
      if (remote.data.version === 0 && Object.keys(afterState).length === 0) {
        this.lastSecretsSyncAt = new Date().toISOString();
        return { merged: false, applied: 0, deleted: 0 };
      }

      const encrypted = encryptSecretsPayload(syncKey, afterState);
      const push = await this.hubJson<{ ok?: boolean; version?: number }>(conn, "/api/sync/secrets", {
        method: "POST",
        body: { expectedVersion: remote.data.version, encrypted, podId: this.deps.core.podId },
        allowStatus: [409],
      });
      if (push.status === 200) {
        this.lastSecretsSyncAt = new Date().toISOString();
        return { merged: true, applied, deleted };
      }
      // 409 conflict: loop to re-fetch, LWW-merge, and retry.
    }
    return { merged: applied > 0 || deleted > 0, applied, deleted };
  }

  private fileTransport(conn: { url: string; apiKey: string }): HubFileTransport {
    const podId = this.deps.core.podId;
    return {
      listManifest: async (namespace: HubSyncFileNamespace) => {
        const { data } = await this.hubJson<{ files?: HubSyncFileEntry[] }>(
          conn,
          `/api/sync/files/manifest?namespace=${encodeURIComponent(namespace)}&includeDeleted=1`,
        );
        return Array.isArray(data.files) ? data.files : [];
      },
      uploadFile: async (namespace, relPath, bytes, mtimeMs) => {
        const qs = new URLSearchParams({
          namespace,
          path: relPath,
          mtimeMs: String(Math.round(mtimeMs)),
          podId,
        });
        const res = await this.fetchImpl(`${conn.url}/api/sync/files/content?${qs.toString()}`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${conn.apiKey}`,
            "content-type": "application/octet-stream",
          },
          body: Buffer.from(bytes),
        });
        if (!res.ok) throw new Error(`upload ${relPath} failed (HTTP ${res.status})`);
        const json = (await res.json()) as { entry: HubSyncFileEntry };
        return json.entry;
      },
      downloadFile: async (namespace, relPath) => {
        const qs = new URLSearchParams({ namespace, path: relPath });
        const res = await this.fetchImpl(`${conn.url}/api/sync/files/content?${qs.toString()}`, {
          headers: { authorization: `Bearer ${conn.apiKey}` },
        });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`download ${relPath} failed (HTTP ${res.status})`);
        return new Uint8Array(await res.arrayBuffer());
      },
      deleteFile: async (namespace, relPath) => {
        const qs = new URLSearchParams({ namespace, path: relPath, podId });
        const { data } = await this.hubJson<{ entry: HubSyncFileEntry }>(conn, `/api/sync/files/entry?${qs.toString()}`, {
          method: "DELETE",
        });
        return data.entry;
      },
    };
  }

  /**
   * On-demand attachment pull: if a pod receives a message referencing an attachment uploaded
   * on another device before the next periodic sync tick, pull `<id>.meta.json` and its payload from Hub!
   */
  async pullAttachmentOnDemand(attachmentId: string): Promise<boolean> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) return false;
    const transport = this.fileTransport(conn);
    try {
      const metaName = `${attachmentId}.meta.json`;
      const metaBytes = await transport.downloadFile("attachments", metaName);
      if (!metaBytes) return false;
      const meta = JSON.parse(new TextDecoder().decode(metaBytes)) as { file?: string };
      if (!meta.file || meta.file.includes("/") || meta.file.includes("..")) return false;
      const payloadBytes = await transport.downloadFile("attachments", meta.file);
      if (!payloadBytes) return false;
      mkdirSync(this.deps.attachmentsDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.deps.attachmentsDir, meta.file), payloadBytes, { mode: 0o600 });
      writeFileSync(join(this.deps.attachmentsDir, metaName), metaBytes, { mode: 0o600 });
      return existsSync(join(this.deps.attachmentsDir, meta.file));
    } catch {
      return false;
    }
  }

  private async runFullSync(): Promise<HubSyncRunResult> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) {
      throw new Error("Helm Hub is not configured or disabled");
    }
    const cfg = this.deps.hubClient.getConfig();
    try {
      const opLog = await this.syncOpLog(conn);
      const secrets = await this.syncSecrets(conn);
      const transport = this.fileTransport(conn);

      // Sync chat attachments (append-only, never delete local attachments remotely).
      const attRes = await syncDirectoryWithHub({
        namespace: "attachments",
        localDir: this.deps.attachmentsDir,
        stateFile: join(this.deps.dataDir, "hub-sync-attachments.json"),
        podId: this.deps.core.podId,
        transport,
        maxBytes: DEFAULT_MAX_SYNC_FILE_BYTES,
        noLocalDeletes: true,
      });
      this.attachmentCount = Math.floor(attRes.fileCount / 2);

      // Sync local Cloud workspace folder (`~/Helm/Cloud` or `/workspace` on Cloud Pod).
      let files = { uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0 };
      if (cfg.cloudFolderEnabled !== false) {
        const wsRes = await syncDirectoryWithHub({
          namespace: "workspace",
          localDir: this.getCloudFolderPath(),
          stateFile: join(this.deps.dataDir, "hub-sync-workspace.json"),
          podId: this.deps.core.podId,
          transport,
          maxBytes: DEFAULT_MAX_SYNC_FILE_BYTES,
        });
        this.fileCount = wsRes.fileCount;
        files = {
          uploaded: wsRes.uploaded,
          downloaded: wsRes.downloaded,
          deleted: wsRes.deleted,
          conflicts: wsRes.conflicts,
        };
      }

      this.lastSyncedAt = new Date().toISOString();
      this.lastError = null;
      return {
        ok: true,
        opLog,
        secrets,
        attachments: { uploaded: attRes.uploaded, downloaded: attRes.downloaded },
        files,
        status: this.getStatus(),
      };
    } catch (err) {
      this.lastError = errorMessage(err);
      throw err;
    }
  }
}
