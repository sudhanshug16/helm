import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { receivedSyncProgress, type HelmCore, type SyncCursor } from "@helm/core";
import {
  DEFAULT_USER_STORAGE_QUOTA_BYTES,
  HubFleetSyncStatusSchema,
  HubMeshDirectoryResponseSchema,
  type HubActiveTransfer,
  type HubCloudFolderStatus,
  type HubFleetSyncStatus,
  type HubMeshDirectoryResponse,
  type HubSyncFileEntry,
  type HubSyncFileNamespace,
  type OpLogEntry,
  type PeerSyncProgress,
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
  resolveSafeLocalPath,
  syncDirectoryWithHub,
  writeFileAtomicSafe,
  type HubFileTransport,
} from "../files/cloud-folder-sync";
import type { HubClient } from "./client";
import { errorMessage, type Logger } from "../util/log";

/**
 * Daemon-side Helm Hub Sync Relay:
 * - OpLog sync (laptop <-> Hub <-> Cloud Pod, zero Tailscale required)
 * - AES-256-GCM encrypted secrets sync (LWW merge with optimistic concurrency)
 * - Chat attachments sync (via Hub `attachments` namespace, S3-backed)
 * - Cross-platform local Cloud folder (`~/Helm/Cloud` or `/workspace` on EFS) <-> Hub `workspace`
 * - Fleet-wide live transfer status (`uploading`/`downloading`) + pre-turn handoff sync barrier
 */

export interface HubSyncRunResult {
  ok: true;
  opLog: { pulled: number; pushed: number };
  secrets: { merged: boolean; applied: number; deleted: number };
  attachments: { uploaded: number; downloaded: number };
  files: { uploaded: number; downloaded: number; deleted: number; conflicts: number };
  status: HubCloudFolderStatus;
}

export interface HubMeshSyncHooks {
  getSelfInfo: () => {
    podName: string;
    advertiseUrl: string;
    tailscaleIp?: string;
    os: string;
    arch: string;
    version: string;
    currentMeshToken: string;
  };
  applyDirectory: (directory: HubMeshDirectoryResponse) => Promise<void> | void;
}

export interface HubSyncRelayDeps {
  core: HelmCore;
  secrets: SecretStore;
  hubClient: HubClient;
  dataDir: string;
  attachmentsDir: string;
  podName?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  logger?: Logger;
  onOpsApplied?: (count: number) => void;
  /** Tells clients to reload after a pull their events do not cover (as `MeshSyncManager` does). */
  onProgress?: (progress: PeerSyncProgress) => void;
  /** Automatic account-scoped pod mesh discovery via Helm Hub. */
  mesh?: HubMeshSyncHooks;
}

const SYNC_KEY_SECRET_NAME = "hub_sync_key";
const HUB_SYNC_INTERVAL_MS = 15_000;
const OP_PAGE_LIMIT = 500;
const OP_PAGE_BYTES = 1_000_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class HubSyncRelay {
  private readonly fetchImpl: typeof fetch;
  private timer?: ReturnType<typeof setInterval>;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private running = false;
  private inflight?: Promise<HubSyncRunResult>;
  private opsInflight?: Promise<{ pulled: number; pushed: number }>;
  private opsNext?: Promise<{ pulled: number; pushed: number }>;
  /** The pass that starts once `inflight` ends, for callers that asked during it. */
  private next?: Promise<HubSyncRunResult>;
  private meshInflight?: Promise<HubMeshDirectoryResponse | null>;
  private syncKeyCache?: string;

  private lastSyncedAt: string | null = null;
  private lastOpSyncAt: string | null = null;
  private lastSecretsSyncAt: string | null = null;
  private lastError: string | null = null;
  private fileCount = 0;
  private attachmentCount = 0;
  private usedBytes = 0;
  private quotaBytes = DEFAULT_USER_STORAGE_QUOTA_BYTES;
  private storageBackend: "s3" | "local" = "local";
  private activeTransfers: HubActiveTransfer[] = [];

  constructor(private readonly deps: HubSyncRelayDeps) {
    this.fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private get podName(): string {
    return this.deps.podName?.trim() || this.deps.core.podId;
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
      usedBytes: this.usedBytes,
      quotaBytes: this.quotaBytes,
      storageBackend: this.storageBackend,
      activeTransfers: this.activeTransfers,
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
      if (!cfg.enabled || !this.deps.hubClient.getActiveConnection()) return;
      if (cfg.syncData === false) {
        // Auto-mesh still runs whenever Hub is connected, even if data/file sync is paused.
        void this.announceMesh().catch((err) => {
          this.deps.logger?.warn("hub auto-mesh announce failed", { error: errorMessage(err) });
        });
        return;
      }
      if (this.inflight) return;
      void this.syncNow().catch((err) => {
        this.lastError = errorMessage(err);
        this.deps.logger?.warn("hub sync relay tick failed", { error: this.lastError });
      });
    };
    const intervalMs = Math.max(5_000, Math.min(60_000, (this.deps.hubClient.getConfig().syncIntervalSec ?? 15) * 1000 || HUB_SYNC_INTERVAL_MS));
    this.timer = setInterval(kick, intervalMs);
    this.timer.unref?.();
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

  /**
   * Run one full sync pass that starts now or later. A pass already under way may be past the step the caller needs
   * (messages go first, files last), so everyone who asks during it shares the one that follows.
   */
  syncNow(): Promise<HubSyncRunResult> {
    if (!this.inflight) return this.startSync();
    this.next ??= this.inflight
      .catch(() => undefined)
      .then(() => {
        this.next = undefined;
        return this.inflight ?? this.startSync();
      });
    return this.next;
  }

  private startSync(): Promise<HubSyncRunResult> {
    const run = this.runFullSync().finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }

  /**
   * Announce this pod to the user's Helm Hub account (`POST /api/mesh/announce`), adopt the
   * account's canonical mesh token, and discover peer pods on the same account automatically.
   * Silently returns `null` when Hub is unconfigured or runs an older Hub without `/api/mesh/announce`.
   */
  announceMesh(): Promise<HubMeshDirectoryResponse | null> {
    if (!this.deps.mesh) return Promise.resolve(null);
    if (this.meshInflight) return this.meshInflight;
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) return Promise.resolve(null);
    const task = this.runMeshAnnounce(conn).finally(() => {
      if (this.meshInflight === task) this.meshInflight = undefined;
    });
    this.meshInflight = task;
    return task;
  }

  private async runMeshAnnounce(conn: { url: string; apiKey: string }): Promise<HubMeshDirectoryResponse | null> {
    const hooks = this.deps.mesh;
    if (!hooks) return null;
    const self = hooks.getSelfInfo();
    const { status, data } = await this.hubJson<unknown>(conn, "/api/mesh/announce", {
      method: "POST",
      body: {
        podId: this.deps.core.podId,
        podName: self.podName,
        advertiseUrl: self.advertiseUrl,
        ...(self.tailscaleIp ? { tailscaleIp: self.tailscaleIp } : {}),
        os: self.os,
        arch: self.arch,
        version: self.version,
        ...(self.currentMeshToken.length >= 16 ? { currentMeshToken: self.currentMeshToken } : {}),
      },
      allowStatus: [404, 405],
    });
    if (status === 404 || status === 405) return null;
    const parsed = HubMeshDirectoryResponseSchema.parse(data);
    await hooks.applyDirectory(parsed);
    return parsed;
  }

  /** Fetch live fleet-wide transfer state and 20 GB storage quota usage from Helm Hub. */
  async getFleetStatus(): Promise<HubFleetSyncStatus> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) {
      return {
        usedBytes: this.usedBytes,
        quotaBytes: this.quotaBytes,
        storageBackend: this.storageBackend,
        activeTransfers: this.activeTransfers,
        serverTime: new Date().toISOString(),
      };
    }
    const { data } = await this.hubJson<unknown>(conn, "/api/sync/status");
    const parsed = HubFleetSyncStatusSchema.parse(data);
    this.usedBytes = parsed.usedBytes;
    this.quotaBytes = parsed.quotaBytes;
    this.storageBackend = parsed.storageBackend;
    this.activeTransfers = parsed.activeTransfers;
    return parsed;
  }

  /**
   * Wait briefly if another pod in the fleet is currently uploading a file (either a specific path
   * or any workspace file) so agents & handoffs never mistakenly see "file missing".
   */
  async waitForInFlightUploads(opts: { path?: string; timeoutMs?: number; pollMs?: number } = {}): Promise<{
    waitedMs: number;
    remaining: HubActiveTransfer[];
  }> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) return { waitedMs: 0, remaining: [] };
    const timeoutMs = opts.timeoutMs ?? 12_000;
    const pollMs = opts.pollMs ?? 400;
    const started = Date.now();
    const selfPodId = this.deps.core.podId;

    const matching = (transfers: readonly HubActiveTransfer[]) =>
      transfers.filter(
        (t) =>
          t.direction === "upload" &&
          t.namespace === "workspace" &&
          t.podId !== selfPodId &&
          (!opts.path || t.path === opts.path),
      );

    while (true) {
      let status: HubFleetSyncStatus;
      try {
        status = await this.getFleetStatus();
      } catch {
        return { waitedMs: Date.now() - started, remaining: [] };
      }
      const pending = matching(status.activeTransfers);
      if (pending.length === 0) return { waitedMs: Date.now() - started, remaining: [] };
      if (Date.now() - started >= timeoutMs) {
        return { waitedMs: Date.now() - started, remaining: pending };
      }
      await sleep(Math.min(pollMs, Math.max(50, timeoutMs - (Date.now() - started))));
    }
  }

  /**
   * Seamless laptop <-> Cloud Pod handoff barrier called right before an agent turn starts:
   * 1. Waits briefly if another device is mid-upload of workspace files.
   * 2. Runs an incremental Hub sync so newly uploaded files are already on local disk (`/workspace` or `~/Helm/Cloud`).
   */
  async prepareForAgentTurn(timeoutMs = 10_000): Promise<{ folderPath: string; activeTransfers: HubActiveTransfer[] } | null> {
    const cfg = this.deps.hubClient.getConfig();
    if (!cfg.enabled || cfg.syncData === false || !this.deps.hubClient.getActiveConnection()) return null;
    try {
      const wait = await this.waitForInFlightUploads({ timeoutMs });
      await this.syncNow().catch(() => undefined);
      return { folderPath: this.getCloudFolderPath(), activeTransfers: wait.remaining };
    } catch {
      return null;
    }
  }

  /** Fire-and-forget immediate flush after an agent turn finishes so created files sync before a laptop closes. */
  flushAfterAgentTurn(): void {
    const cfg = this.deps.hubClient.getConfig();
    if (!cfg.enabled || cfg.syncData === false || !this.deps.hubClient.getActiveConnection()) return;
    void this.syncNow().catch((err) => {
      this.lastError = errorMessage(err);
      this.deps.logger?.warn("post-turn hub sync flush failed", { error: this.lastError });
    });
  }

  /** Volatile system prompt context so agents always write deliverables to the synced folder and translate cross-OS paths cleanly. */
  promptSection(): string | undefined {
    const cfg = this.deps.hubClient.getConfig();
    if (!cfg.enabled || cfg.syncData === false || cfg.cloudFolderEnabled === false || !this.deps.hubClient.getActiveConnection()) {
      return undefined;
    }
    const folder = this.getCloudFolderPath();
    const lines = [
      "## Synced Cloud Workspace (seamless cross-device handoff)",
      `- This pod's synced Cloud folder is \`${folder}\` (synced across the user's macOS/Linux \`~/Helm/Cloud\`, Windows \`%USERPROFILE%\\Helm\\Cloud\`, Cloud Pod \`/workspace\`, and Mobile).`,
      "- Save scripts, reports, datasets, and deliverables inside this folder so they stay available if the user closes their laptop and continues on another device.",
      `- If earlier messages from another device reference a different OS path inside their Cloud folder (e.g. \`/Users/.../Helm/Cloud/foo\` or \`C:\\Users\\...\\Helm\\Cloud\\foo\` or \`/workspace/foo\`), map it directly to \`${folder}/foo\`.`,
    ];
    const remoteUploads = this.activeTransfers.filter((t) => t.direction === "upload" && t.podId !== this.deps.core.podId);
    if (remoteUploads.length > 0) {
      const summary = remoteUploads
        .slice(0, 5)
        .map((t) => {
          const pct = t.totalBytes > 0 ? Math.min(100, Math.round((t.bytesDone / t.totalBytes) * 100)) : 0;
          return `${t.podName} uploading ${t.path} (${pct}%)`;
        })
        .join("; ");
      lines.push(`- In-flight uploads from other devices right now: ${summary}. Wait briefly or re-check before assuming those files are missing.`);
    }
    return lines.join("\n");
  }

  /**
   * Ensure a specific workspace file is hydrated locally before serving it (waits if another pod is
   * uploading `relPath`, then pulls from Hub/S3 if absent on local disk).
   */
  async ensureWorkspaceFileReady(relPath: string, timeoutMs = 12_000): Promise<boolean> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) return false;
    await this.waitForInFlightUploads({ path: relPath, timeoutMs });
    const dest = resolveSafeLocalPath(this.getCloudFolderPath(), relPath);
    if (!dest) return false;
    if (existsSync(dest)) return true;
    const transport = this.fileTransport(conn);
    const bytes = await transport.downloadFile("workspace", relPath);
    if (!bytes) return false;
    await writeFileAtomicSafe(dest, bytes, Date.now());
    return existsSync(dest);
  }

  private async reportTransfer(
    conn: { url: string; apiKey: string },
    input: {
      transferId: string;
      namespace: HubSyncFileNamespace;
      path: string;
      direction: "upload" | "download";
      bytesDone: number;
      totalBytes: number;
      state: "active" | "completed" | "failed";
    },
  ): Promise<void> {
    try {
      await this.fetchImpl(`${conn.url}/api/sync/transfers`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${conn.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...input,
          podId: this.deps.core.podId,
          podName: this.podName,
        }),
      });
    } catch {
      /* best-effort telemetry; never fail the file transfer itself */
    }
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

  /**
   * Exchange ops with the Hub now, without secrets and files. A call during another one waits for a round of its own,
   * so what was written before the call is always part of it.
   */
  syncOps(): Promise<{ pulled: number; pushed: number }> {
    if (this.opsInflight) {
      return this.opsNext ??= this.opsInflight.catch(() => undefined).then(() => {
        this.opsNext = undefined;
        return this.syncOps();
      });
    }
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) return Promise.reject(new Error("Helm Hub is not connected"));
    const run = this.syncOpLog(conn).finally(() => { this.opsInflight = undefined; });
    return this.opsInflight = run;
  }

  /** Step 1: Bidirectional OpLog sync through Hub. */
  private async syncOpLog(conn: { url: string; apiKey: string }): Promise<{ pulled: number; pushed: number }> {
    let pulled = 0;
    let pushed = 0;
    let received = 0;
    let needsReload = false;
    const core = this.deps.core;

    try {
      for (let page = 0; page < 100; page++) {
        const cursor = encodeURIComponent(JSON.stringify(core.getSyncCursor()));
        const { data } = await this.hubJson<{ ops?: OpLogEntry[]; hasMore?: boolean }>(
          conn,
          `/api/sync/ops?cursor=${cursor}&limit=${OP_PAGE_LIMIT}`,
        );
        const ops = Array.isArray(data.ops) ? data.ops : [];
        if (ops.length === 0) break;
        const res = core.applyRemoteOps(ops, { reportBulkProgress: false });
        received += ops.length;
        pulled += res.applied;
        needsReload ||= !!res.needsReload;
        if (!data.hasMore || (res.applied === 0 && res.duplicates === 0)) break;
      }
    } finally {
      // Once per pull, and also when a later page failed: the pages before it are applied.
      if (needsReload) for (const p of receivedSyncProgress(received, pulled, new Date().toISOString())) this.deps.onProgress?.(p);
    }
    if (pulled > 0) this.deps.onOpsApplied?.(pulled);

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
      if (remotePlainBefore !== null && remotePlainBefore === afterJson) {
        this.lastSecretsSyncAt = new Date().toISOString();
        return { merged: beforeExport !== afterJson, applied, deleted };
      }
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
    }
    return { merged: applied > 0 || deleted > 0, applied, deleted };
  }

  private fileTransport(conn: { url: string; apiKey: string }): HubFileTransport {
    const podId = this.deps.core.podId;
    return {
      listManifest: async (namespace: HubSyncFileNamespace) => {
        const { data } = await this.hubJson<{
          files?: HubSyncFileEntry[];
          usedBytes?: number;
          quotaBytes?: number;
          storageBackend?: "s3" | "local";
          activeTransfers?: HubActiveTransfer[];
        }>(
          conn,
          `/api/sync/files/manifest?namespace=${encodeURIComponent(namespace)}&includeDeleted=1`,
        );
        if (typeof data.usedBytes === "number") this.usedBytes = data.usedBytes;
        if (typeof data.quotaBytes === "number") this.quotaBytes = data.quotaBytes;
        if (data.storageBackend) this.storageBackend = data.storageBackend;
        if (namespace === "workspace" && Array.isArray(data.activeTransfers)) {
          this.activeTransfers = data.activeTransfers;
        }
        return Array.isArray(data.files) ? data.files : [];
      },
      uploadFile: async (namespace, relPath, bytes, mtimeMs) => {
        const transferId = `up_${crypto.randomUUID()}`;
        await this.reportTransfer(conn, {
          transferId,
          namespace,
          path: relPath,
          direction: "upload",
          bytesDone: 0,
          totalBytes: bytes.byteLength,
          state: "active",
        });
        try {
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
          if (!res.ok) {
            const errBody = await res.json().catch(() => ({})) as { message?: string; error?: string };
            throw new Error(errBody.message ?? errBody.error ?? `upload ${relPath} failed (HTTP ${res.status})`);
          }
          const json = (await res.json()) as { entry: HubSyncFileEntry; usedBytes?: number; quotaBytes?: number };
          if (typeof json.usedBytes === "number") this.usedBytes = json.usedBytes;
          if (typeof json.quotaBytes === "number") this.quotaBytes = json.quotaBytes;
          await this.reportTransfer(conn, {
            transferId,
            namespace,
            path: relPath,
            direction: "upload",
            bytesDone: bytes.byteLength,
            totalBytes: bytes.byteLength,
            state: "completed",
          });
          return json.entry;
        } catch (err) {
          await this.reportTransfer(conn, {
            transferId,
            namespace,
            path: relPath,
            direction: "upload",
            bytesDone: 0,
            totalBytes: bytes.byteLength,
            state: "failed",
          });
          throw err;
        }
      },
      downloadFile: async (namespace, relPath) => {
        const transferId = `dn_${crypto.randomUUID()}`;
        await this.reportTransfer(conn, {
          transferId,
          namespace,
          path: relPath,
          direction: "download",
          bytesDone: 0,
          totalBytes: 0,
          state: "active",
        });
        try {
          const qs = new URLSearchParams({ namespace, path: relPath });
          const res = await this.fetchImpl(`${conn.url}/api/sync/files/content?${qs.toString()}`, {
            headers: { authorization: `Bearer ${conn.apiKey}` },
          });
          if (res.status === 404) {
            await this.reportTransfer(conn, { transferId, namespace, path: relPath, direction: "download", bytesDone: 0, totalBytes: 0, state: "completed" });
            return null;
          }
          if (!res.ok) throw new Error(`download ${relPath} failed (HTTP ${res.status})`);
          const buf = new Uint8Array(await res.arrayBuffer());
          await this.reportTransfer(conn, {
            transferId,
            namespace,
            path: relPath,
            direction: "download",
            bytesDone: buf.byteLength,
            totalBytes: buf.byteLength,
            state: "completed",
          });
          return buf;
        } catch (err) {
          await this.reportTransfer(conn, { transferId, namespace, path: relPath, direction: "download", bytesDone: 0, totalBytes: 0, state: "failed" });
          throw err;
        }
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
      // Account-scoped auto-mesh discovery (non-fatal so older Hub servers still sync data cleanly).
      if (this.deps.mesh) {
        await this.announceMesh().catch((err) => {
          this.deps.logger?.warn("hub auto-mesh announce failed", { error: errorMessage(err) });
        });
      }
      const opLog = await this.syncOps();
      const secrets = await this.syncSecrets(conn);
      const transport = this.fileTransport(conn);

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
