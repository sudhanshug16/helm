import { existsSync, mkdirSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { receivedSyncProgress, type HelmCore, type SyncCursor } from "@helm/core";
import {
  DEFAULT_USER_STORAGE_QUOTA_BYTES,
  HubFleetSyncStatusSchema,
  HubMeshDirectoryResponseSchema,
  sanitizeDisplayName,
  sanitizeInlineError,
  type Attachment,
  type BrowserCapability,
  type HubActiveTransfer,
  type HubCloudFolderStatus,
  type HubFleetSyncStatus,
  type HubMeshDirectoryResponse,
  type HubSyncFileEntry,
  type HubSyncFileNamespace,
  type OpLogEntry,
  type PeerSyncProgress,
  type PodHarness,
  type SyncProblem,
  type ThreadMessage,
  type UnsentFile,
} from "@helm/protocol";
import {
  decryptSecretsPayload,
  encryptSecretsPayload,
  type EncryptedSecretsEnvelope,
} from "../mesh/secrets-sync";
import { chatUiBlobAttachmentId } from "../agents/chat-ui-tools";
import { AttachmentStore, uploadedAttachmentId } from "../attachments/store";
import type { SecretStore } from "../secrets";
import {
  CloudFolderUnavailableError,
  defaultCloudFolderPath,
  hashFile,
  HubUnavailableError,
  readFileChunks,
  requireCloudFolder,
  isBehindLink,
  resolveSafeLocalPath,
  saveFile,
  syncDirectoryWithHub,
  unsentFiles,
  VersionConflictError,
  wasSyncedHere,
  type DirectorySyncResult,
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
    browsers?: BrowserCapability[];
    harnesses?: PodHarness[];
    alwaysOn?: boolean;
    currentMeshToken: string;
    computerProof: string;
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
  /** Shorter limits for requests, for tests. */
  limitScale?: number;
  logger?: Logger;
  onOpsApplied?: (count: number) => void;
  /** Tells clients to reload after a pull their events do not cover (as `MeshSyncManager` does). */
  onProgress?: (progress: PeerSyncProgress) => void;
  /** Automatic account-scoped pod mesh discovery via Helm Hub. */
  mesh?: HubMeshSyncHooks;
}

/** The Hub whose account this computer's mesh token belongs to. */
const MESH_HUB_KEY = "local.hub.meshHub";
const HUB_SYNC_INTERVAL_MS = 15_000;
/**
 * Files sync in lanes by size, one file at a time in each, so that a report never waits for a video. The first lane is what `syncNow` waits for;
 * the others run on their own.
 */
const LANES_UP_TO = [8 * 1024 ** 2, 128 * 1024 ** 2, Infinity];
/** After this long a lane looks at the folders again, and takes what is new and smaller first. */
const ROUND_MS = 10_000;
const OP_PAGE_LIMIT = 500;
const OP_PAGE_BYTES = 1_000_000;

/** How often a running transfer is reported; the Hub forgets one it hears nothing of for a minute. */
const TRANSFER_REPORT_MS = 10_000;
/** How many unsynced files the status names. */
const MAX_LISTED_PROBLEMS = 50;
/** How many files an agent is told about that are not here yet. */
const MAX_LISTED_FILES = 5;
const OLD_HUB_ERROR = "This Helm Hub is older than Helm on this computer. Update the Hub to sync the Cloud folder and chat attachments.";

/** The longest a turn waits for the files attached to its messages: without them it can hardly do what it was asked. */
const ATTACHMENTS_WAIT_MS = 60_000;
/** A file attached to a message this new may not have left its machine yet. */
const NEW_MESSAGE_MS = 30_000;
/** How long a turn takes the Hub's word that it doesn't have a file. When one comes after all, the next sync brings it. */
const ABSENT_MS = 10 * 60_000;
/** How many attachments a turn asks for at once. */
const ATTACHMENTS_AT_ONCE = 4;
/** The longest that chats wait for the files attached to their messages. After that they go first, and the files go on uploading. */
const ATTACHMENTS_FIRST_MS = 5_000;
/** How many attachments go ahead of one page of chats, the newest first. The rest follows with the other files. */
const MAX_ATTACHMENTS_FIRST = 10;

/** What the Hub answers to an upload or a delete. */
interface FileAnswer {
  entry?: HubSyncFileEntry;
  usedBytes?: number;
  quotaBytes?: number;
  current?: HubSyncFileEntry | null;
  message?: string;
  error?: string;
}

/** The uploaded files that a message or `chat_uis` op names. */
function attachmentIdsIn(payload: OpLogEntry["payload"]): string[] {
  const fields = payload.fields as { attachments_json?: unknown; payload_json?: unknown } | undefined;
  if (payload.table === "chat_uis") {
    const blobId = chatUiBlobAttachmentId(fields?.payload_json);
    return blobId ? [blobId] : [];
  }
  const json = fields?.attachments_json;
  if (typeof json !== "string" || json === "[]") return [];
  try {
    return (JSON.parse(json) as Attachment[]).flatMap((attachment) => uploadedAttachmentId(attachment) ?? []);
  } catch {
    return []; // from another pod, and no reason to hold up every op after it
  }
}

function refusal(res: Response, answer: FileAnswer): Error {
  if (res.status === 409) return new VersionConflictError(answer.current ?? null);
  return new Error(answer.message ?? answer.error ?? `Helm Hub answered HTTP ${res.status}.`);
}

export interface HubSyncOptions {
  /** Delete the files that are gone from the Cloud folder everywhere, if there are no more than this. */
  confirmDeletes?: number;
  /** Set the Cloud folder up again and bring back what the Hub has. */
  restoreMissing?: boolean;
}

type HubRecordsResult = Pick<HubSyncRunResult, "opLog" | "secrets">;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A request ends when nothing of it moved for this long. Its own size comes on top: a line of 50 KB/s, and a Hub that stores 5 MB/s. */
const REQUEST_IDLE_MS = 15_000;
const FILE_IDLE_MS = 30_000;
const REPORT_IDLE_MS = 5_000;
const LINE_BYTES_PER_MS = 50;
const STORE_BYTES_PER_MS = 5_000;

/** Nobody waits for a request longer than its limit. */
interface Limit {
  signal: AbortSignal;
  /** Something came or went: the time starts again, for `ms` or as before. */
  moved(ms?: number): void;
  /** It goes on when the connection may be gone (`dropRequests`): a large file, which nobody waits for, would start over. */
  keep(): void;
  end(): void;
}

export class HubSyncRelay {
  private readonly fetchImpl: typeof fetch;
  private timer?: ReturnType<typeof setInterval>;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private running = false;
  private inflight?: Promise<HubSyncRunResult>;
  private opsInflight?: Promise<{ pulled: number; pushed: number }>;
  /** The exchange of ops that starts once `opsInflight` ends, for callers that asked during it. */
  private opsNext?: Promise<{ pulled: number; pushed: number }>;
  /** `syncNow` was called during a round, which may have looked at the folders already: another one follows, with these options. */
  private next?: HubSyncOptions;
  /** The lanes for larger files that are at work. */
  private readonly lanes = new Set<number>();
  private recordsInflight?: Promise<HubRecordsResult>;
  /** The pass over the records that starts once `recordsInflight` ends, for callers that asked during it. */
  private recordsNext?: Promise<HubRecordsResult>;
  private meshInflight?: Promise<HubMeshDirectoryResponse | null>;
  private syncKey?: { url: string; apiKey: string; value: string };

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
  private readonly problems = new Map<number, SyncProblem[]>();
  /** Files in the Cloud folder that the Hub has and this machine doesn't yet, or only in an older version, with their sizes. */
  private readonly expected = new Map<string, number>();
  /** Uploads under way, so that no file goes up twice at the same time. */
  private readonly uploads = new Map<string, Promise<HubSyncFileEntry>>();
  /** Attachments that a Hub didn't have, by its address and their id, and when it said so. */
  private readonly absent = new Map<string, number>();
  private decision: HubCloudFolderStatus["decision"] = null;
  /** Paths deleted through Helm since the last sync: these need no confirmation. */
  private readonly deletedPaths = new Set<string>();

  constructor(private readonly deps: HubSyncRelayDeps) {
    this.fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private readonly requests = new Set<AbortController>();

  private limit(idleMs: number): Limit {
    const control = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const moved = (ms = idleMs) => {
      clearTimeout(timer);
      timer = setTimeout(() => control.abort(new Error("Helm Hub did not answer in time")), ms * (this.deps.limitScale ?? 1));
    };
    this.requests.add(control);
    moved();
    return { signal: control.signal, moved, keep: () => this.requests.delete(control), end: () => { clearTimeout(timer); this.requests.delete(control); } };
  }

  /** The computer woke up or is on another network: what was asked before may never be answered. The next sync asks again. */
  dropRequests(): void {
    for (const control of this.requests) control.abort(new Error("the connection to Helm Hub may be gone"));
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
    // What can't be read is found in every lane.
    const problems = [...new Map([...this.problems.values()].flat().map((problem) => [problem.path, problem])).values()];
    return {
      enabled: cfg.enabled && cfg.syncData !== false && cfg.cloudFolderEnabled !== false,
      configured: !!active,
      folderPath: this.getCloudFolderPath(),
      syncing: !!this.inflight || this.lanes.size > 0,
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
      problems: problems.slice(0, MAX_LISTED_PROBLEMS),
      problemCount: problems.length,
      decision: this.decision,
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
      // While many files are on their way, chats and secrets go on syncing.
      const conn = this.deps.hubClient.getActiveConnection();
      if (this.inflight && this.recordsInflight) return;
      void (this.inflight && conn ? this.syncRecords(conn) : this.syncNow()).catch((err) => {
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

  private cloudWatch?: { dir: string; watcher: FSWatcher; dirty: boolean; failed: boolean };
  private cachedUnsent?: { dir: string; stateKey: string; files: UnsentFile[] };

  private ensureCloudWatcher(dir: string): { dir: string; watcher: FSWatcher; dirty: boolean; failed: boolean } | undefined {
    if (this.cloudWatch?.dir === dir) return this.cloudWatch;
    this.closeCloudWatcher();
    if (!existsSync(dir)) return undefined;
    try {
      const state = { dir, watcher: null as unknown as FSWatcher, dirty: true, failed: false };
      const watcher = watch(dir, { recursive: true }, () => { state.dirty = true; });
      watcher.on("error", () => { state.dirty = true; state.failed = true; });
      watcher.unref?.();
      state.watcher = watcher;
      this.cloudWatch = state;
      return state;
    } catch {
      return undefined;
    }
  }

  private closeCloudWatcher(): void {
    this.cloudWatch?.watcher.close();
    this.cloudWatch = undefined;
    this.cachedUnsent = undefined;
  }

  stop(): void {
    this.running = false;
    this.closeCloudWatcher();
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
   * Sync everything that is there now, but for files over the first of `LANES_UP_TO`: those follow on their own. A round already under way
   * may be past what the caller needs, so another one follows it, which everyone who asks meanwhile shares.
   */
  syncNow(opts: HubSyncOptions = {}): Promise<HubSyncRunResult> {
    if (!this.inflight) return (this.inflight = this.runRounds(opts));
    this.next = { ...this.next, ...opts };
    // Chats and secrets don't wait for the files of this round. What fails here, the next round tries again and reports.
    const conn = this.deps.hubClient.getActiveConnection();
    if (conn) void this.syncRecords(conn).catch(() => undefined);
    return this.inflight;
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
    // On another Hub the old account's token stays out, or the new account would take it over and both share one mesh.
    const meshHub = this.deps.core.settings.get<string | null>(MESH_HUB_KEY, null);
    const ownToken = !meshHub || meshHub === conn.url;
    const { status, data } = await this.hubJson<unknown>(conn, "/api/mesh/announce", {
      method: "POST",
      body: {
        podId: this.deps.core.podId,
        podName: self.podName,
        advertiseUrl: self.advertiseUrl,
        computerProof: self.computerProof,
        ...(self.tailscaleIp ? { tailscaleIp: self.tailscaleIp } : {}),
        os: self.os,
        arch: self.arch,
        version: self.version,
        ...(self.browsers !== undefined ? { browsers: self.browsers } : {}),
        ...(self.harnesses !== undefined ? { harnesses: self.harnesses } : {}),
        ...(self.alwaysOn !== undefined ? { alwaysOn: self.alwaysOn } : {}),
        ...(ownToken && self.currentMeshToken.length >= 16 ? { currentMeshToken: self.currentMeshToken } : {}),
      },
      allowStatus: [404, 405],
    });
    if (status === 404 || status === 405) return null;
    const parsed = HubMeshDirectoryResponseSchema.parse(data);
    await hooks.applyDirectory(parsed);
    if (meshHub !== conn.url) this.deps.core.settings.set(MESH_HUB_KEY, conn.url);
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
  async waitForInFlightUploads(opts: { path?: string; maxBytes?: number; timeoutMs?: number; pollMs?: number } = {}): Promise<{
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
          t.totalBytes <= (opts.maxBytes ?? Infinity) &&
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
   * 1. Waits briefly if another device is mid-upload of a small workspace file. Of others `turnNotice` tells the agent.
   * 2. Runs an incremental Hub sync so newly uploaded files are already on local disk (`/workspace` or `~/Helm/Cloud`).
   * The turn starts after `timeoutMs` at the latest, also when many files are on their way or the Hub doesn't answer.
   */
  async prepareForAgentTurn(timeoutMs = 10_000): Promise<void> {
    if (!this.active) return;
    const sync = async () => {
      await this.waitForInFlightUploads({ maxBytes: LANES_UP_TO[0], timeoutMs: timeoutMs / 2 });
      await this.syncNow();
    };
    await Promise.race([sync().catch(() => undefined), sleep(timeoutMs)]);
  }

  /**
   * Brings the files attached to `messages` here, the newest first. It waits for one that is still being uploaded, or that belongs to a
   * message so new that its upload may not have begun.
   */
  async fetchAttachments(messages: readonly Pick<ThreadMessage, "attachments" | "createdAt">[], timeoutMs = ATTACHMENTS_WAIT_MS): Promise<void> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!this.active || !conn) return;
    const store = new AttachmentStore(this.deps.attachmentsDir);
    const key = (id: string) => `${conn.url} ${id}`;
    let missing = messages.toReversed().flatMap(({ attachments, createdAt }) => attachments.flatMap((attachment) => {
      const id = uploadedAttachmentId(attachment);
      return id && !store.get(id) && Date.now() - (this.absent.get(key(id)) ?? 0) > ABSENT_MS ? [{ id, createdAt }] : [];
    }));
    if (!missing.length) return;
    const until = Date.now() + timeoutMs;
    const fetchMissing = async () => {
      while (Date.now() < until) {
        // Asked before the download, so that an upload which ends in between is not missed.
        const { activeTransfers } = await this.getFleetStatus();
        const coming = new Set<(typeof missing)[number]>();
        const queue = [...missing];
        await Promise.all(Array.from({ length: ATTACHMENTS_AT_ONCE }, async () => {
          for (let file; Date.now() < until && (file = queue.shift());) {
            const { id, createdAt } = file;
            const answer = store.get(id) ? "saved" : await this.pullAttachmentOnDemand(id);
            if (answer === "saved") continue;
            const isUploading = activeTransfers.some((t) => t.namespace === "attachments" && t.direction === "upload" && t.path.startsWith(`${id}.`));
            if (isUploading || Date.now() - Date.parse(createdAt) < NEW_MESSAGE_MS) coming.add(file);
            else if (answer === "absent") this.absent.set(key(id), Date.now());
          }
        }));
        missing = missing.filter((file) => coming.has(file));
        if (!missing.length) return;
        await sleep(400);
      }
    };
    await Promise.race([fetchMissing().catch(() => undefined), sleep(timeoutMs)]);
  }

  /** Data syncs with a Hub. */
  get active(): boolean {
    const cfg = this.deps.hubClient.getConfig();
    return cfg.enabled && cfg.syncData !== false && !!this.deps.hubClient.getActiveConnection();
  }

  /** Files of the Cloud folder that the Hub does not have as they are here, the newest first. Skips scanning when the watcher saw no change unless `fresh`. */
  async unsentFiles(opts: { fresh?: boolean } = {}): Promise<UnsentFile[]> {
    if (!this.syncsCloudFolder) {
      this.closeCloudWatcher();
      return [];
    }
    const dir = this.getCloudFolderPath();
    const watcher = this.ensureCloudWatcher(dir);
    const stateKey = await stat(this.workspaceStateFile).then((st) => `${st.size}:${st.mtimeMs}`, () => "");
    if (!opts.fresh && watcher && !watcher.failed && !watcher.dirty && this.cachedUnsent?.dir === dir && this.cachedUnsent.stateKey === stateKey) {
      return this.cachedUnsent.files;
    }
    if (watcher) watcher.dirty = false;
    const files = await unsentFiles(dir, this.workspaceStateFile, LANES_UP_TO[0]!);
    if (watcher && !watcher.failed && !watcher.dirty) this.cachedUnsent = { dir, stateKey, files };
    else this.cachedUnsent = undefined;
    return files;
  }

  /** Whether the Cloud folder has the file as another pod had it: synced files keep their time. */
  hasFile({ path, sizeBytes, mtimeMs }: UnsentFile): boolean {
    const here = resolveSafeLocalPath(this.getCloudFolderPath(), path);
    const stat = here && statSync(here, { throwIfNoEntry: false });
    return !!stat && stat.size === sizeBytes && Math.abs(stat.mtimeMs - mtimeMs) < 2_000;
  }

  /** Fire-and-forget immediate flush after an agent turn finishes so created files sync before a laptop closes. */
  flushAfterAgentTurn(): void {
    if (!this.active) return;
    void this.syncNow().catch((err) => {
      this.lastError = errorMessage(err);
      this.deps.logger?.warn("post-turn hub sync flush failed", { error: this.lastError });
    });
  }

  private get syncsCloudFolder(): boolean {
    return this.active && this.deps.hubClient.getConfig().cloudFolderEnabled !== false;
  }

  /** Volatile system prompt context so agents always write deliverables to the synced folder and translate cross-OS paths cleanly. */
  promptSection(): string | undefined {
    if (!this.syncsCloudFolder) return undefined;
    const folder = this.getCloudFolderPath();
    const lines = [
      "## Synced Cloud Workspace (seamless cross-device handoff)",
      `- This pod's synced Cloud folder is \`${folder}\` (synced across the user's macOS/Linux \`~/Helm/Cloud\`, Windows \`%USERPROFILE%\\Helm\\Cloud\`, Cloud Pod \`/workspace\`, and Mobile).`,
      "- Save scripts, reports, datasets, and deliverables inside this folder so they stay available if the user closes their laptop and continues on another device.",
      `- If earlier messages from another device reference a different OS path inside their Cloud folder (e.g. \`/Users/.../Helm/Cloud/foo\` or \`C:\\Users\\...\\Helm\\Cloud\\foo\` or \`/workspace/foo\`), map it directly to \`${folder}/foo\`.`,
    ];
    return lines.join("\n");
  }

  /** What an agent has to know about the Cloud folder in this turn: that it doesn't sync, and which files are not here yet. */
  turnNotice(): string | undefined {
    if (!this.syncsCloudFolder) return undefined;
    const lines: string[] = [];
    if (this.lastError && this.decision?.kind !== "deletes") {
      // Never pass arbitrary Hub or vendor error text into agent prompts; only Helm's own fixed notice.
      const reason = this.lastError === OLD_HUB_ERROR
        ? "The Cloud folder doesn't sync because this Helm Hub is older than Helm on this computer (Update the Hub)."
        : "The Cloud folder doesn't sync at the moment.";
      lines.push(`${reason} Files from other devices can be missing or old here, and what you save there stays on this machine for now.`);
    }
    const uploads = this.activeTransfers.filter((t) => t.namespace === "workspace" && t.direction === "upload" && t.podId !== this.deps.core.podId);
    const files = [
      ...uploads.map((t) => `${sanitizeInlineError(t.path, 200)} (${sanitizeDisplayName(t.podName) || "another device"} is uploading it, ${t.totalBytes > 0 ? Math.min(100, Math.round((t.bytesDone / t.totalBytes) * 100)) : 0}%)`),
      ...[...this.expected].filter(([path]) => !uploads.some((t) => t.path === path)).map(([path, bytes]) => `${sanitizeInlineError(path, 200)} (${(bytes / 1024 ** 2).toFixed(1)} MB, to be downloaded)`),
    ];
    if (files.length) {
      const more = files.length > MAX_LISTED_FILES ? `; and ${files.length - MAX_LISTED_FILES} more` : "";
      lines.push(`Files in the Cloud folder that are not here yet, or only in an older version: ${files.slice(0, MAX_LISTED_FILES).join("; ")}${more}. If you need one, wait and look again instead of taking it for missing.`);
    }
    return lines.join("\n") || undefined;
  }

  /**
   * Ensure a specific workspace file is hydrated locally before serving it (waits if another pod is
   * uploading `relPath`, then pulls from Hub/S3 if absent on local disk).
   */
  async ensureWorkspaceFileReady(relPath: string, timeoutMs = 12_000): Promise<boolean> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) return false;
    this.requireCloudFolder();
    await this.waitForInFlightUploads({ path: relPath, timeoutMs });
    const dest = resolveSafeLocalPath(this.getCloudFolderPath(), relPath);
    if (!dest) return false;
    if (existsSync(dest)) return true;
    if (isBehindLink(this.getCloudFolderPath(), dest)) return false;
    // It was here and was deleted: the Hub just hasn't heard yet.
    if (wasSyncedHere(this.workspaceStateFile, relPath)) return false;
    await this.fileTransport(conn).downloadFile("workspace", relPath, async (file, chunks) => {
      await saveFile(dest, chunks, {
        ...file,
        beforeReplace: () => {
          this.requireCloudFolder();
          if (existsSync(dest)) throw new Error("the file is there by now");
        },
      });
    }).catch((err: unknown) => {
      this.deps.logger?.warn("could not fetch a Cloud folder file from the Hub", { error: errorMessage(err) });
    });
    return existsSync(dest);
  }

  private get attachmentsStateFile(): string {
    return join(this.deps.dataDir, "hub-sync-attachments.json");
  }

  private get workspaceStateFile(): string {
    return join(this.deps.dataDir, "hub-sync-workspace.json");
  }

  /** Throws when the synced Cloud folder is not where it was, so nothing is written to what is there instead. A folder that isn't synced is just a folder. */
  requireCloudFolder(): void {
    if (!this.syncsCloudFolder) return;
    requireCloudFolder(this.getCloudFolderPath(), this.workspaceStateFile);
  }

  /** Delete a file or folder in the Cloud folder because the owner asked Helm to; it is then deleted on every device. */
  deleteCloudEntry(relPath: string): void {
    this.requireCloudFolder();
    const path = resolveSafeLocalPath(this.getCloudFolderPath(), relPath);
    if (!path) throw new Error("invalid path");
    rmSync(path, { recursive: true, force: true });
    this.deletedPaths.add(relPath);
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
    const limit = this.limit(REPORT_IDLE_MS);
    try {
      await this.fetchImpl(`${conn.url}/api/sync/transfers`, {
        method: "POST",
        signal: limit.signal,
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
    } finally {
      limit.end();
    }
  }

  private async hubJson<T>(
    conn: { url: string; apiKey: string },
    path: string,
    opts: { method?: string; body?: unknown; allowStatus?: number[] } = {},
  ): Promise<{ status: number; data: T }> {
    const body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const limit = this.limit(REQUEST_IDLE_MS + (body?.length ?? 0) / LINE_BYTES_PER_MS);
    let res: Response;
    let text = "";
    try {
      res = await this.fetchImpl(`${conn.url}${path}`, {
        method: opts.method ?? "GET",
        signal: limit.signal,
        headers: {
          authorization: `Bearer ${conn.apiKey}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body,
      });
      const decoder = new TextDecoder();
      for await (const chunk of res.body ?? []) {
        limit.moved(REQUEST_IDLE_MS);
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
    } finally {
      limit.end();
    }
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

  /** What the secrets of the account are encrypted with. Never stored, because another account has another one. */
  private async ensureSyncKey(conn: { url: string; apiKey: string }): Promise<string> {
    if (this.syncKey?.url === conn.url && this.syncKey.apiKey === conn.apiKey) return this.syncKey.value;
    const { data } = await this.hubJson<{ syncKey?: string }>(conn, "/api/sync/key");
    if (!data.syncKey) throw new Error("Hub did not return a per-user syncKey");
    this.syncKey = { ...conn, value: data.syncKey };
    return data.syncKey;
  }

  /**
   * Exchange ops with the Hub now, without secrets, and with no files but the ones attached to the messages it sends. A call
   * during another one waits for a round of its own, so what was written before the call is always part of it.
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
        if (!data.hasMore || (res.applied === 0 && res.duplicates === 0 && !res.skipped)) break;
      }
    } finally {
      // Once per pull, and also when a later page failed: the pages before it are applied.
      if (needsReload) for (const p of receivedSyncProgress(received, pulled, new Date().toISOString())) this.deps.onProgress?.(p);
    }
    if (pulled > 0) this.deps.onOpsApplied?.(pulled);

    const curResp = await this.hubJson<{ cursor?: SyncCursor }>(conn, "/api/sync/cursor");
    let remoteCursor: SyncCursor = curResp.data.cursor ?? {};
    const attachmentsUntil = Date.now() + ATTACHMENTS_FIRST_MS;
    for (let page = 0; page < 100; page++) {
      const { ops, more } = core.exportOpsPage(remoteCursor, OP_PAGE_LIMIT, OP_PAGE_BYTES);
      if (ops.length === 0) break;
      await this.uploadAttachmentsOf(conn, ops, attachmentsUntil);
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

  /**
   * Uploads the files attached to the messages in `ops`, so that they are there when another machine gets the message and starts on it. Past
   * `until` the messages go anyway. The uploads that have begun go on, which the other machine sees and waits for.
   */
  private async uploadAttachmentsOf(conn: { url: string; apiKey: string }, ops: readonly OpLogEntry[], until: number): Promise<void> {
    if (Date.now() >= until) return;
    const store = new AttachmentStore(this.deps.attachmentsDir);
    const transport = this.fileTransport(conn);
    const files = new Map<string, string[]>();
    for (const { payload } of ops.toReversed()) {
      for (const id of attachmentIdsIn(payload)) {
        const file = files.size < MAX_ATTACHMENTS_FIRST && !files.has(id) ? store.get(id)?.path : undefined;
        if (!file) continue;
        const paths = [file, join(this.deps.attachmentsDir, `${id}.meta.json`)];
        if (!paths.every((path) => wasSyncedHere(this.attachmentsStateFile, basename(path)))) files.set(id, paths);
      }
    }
    if (!files.size) return;
    const upload = async (absPath: string) => {
      const { size: sizeBytes, mtimeMs } = statSync(absPath);
      await transport.uploadFile("attachments", { relPath: basename(absPath), absPath, sha256: await hashFile(absPath, sizeBytes), sizeBytes, mtimeMs, executable: false }, 0);
    };
    // What fails here is there already, or the pass over the files tries it again and reports it.
    await Promise.race([Promise.allSettled([...files.values()].flat().map(upload)), sleep(until - Date.now())]);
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
          userId?: string;
          files?: HubSyncFileEntry[];
          usedBytes?: number;
          quotaBytes?: number;
          storageBackend?: "s3" | "local";
          activeTransfers?: HubActiveTransfer[];
        }>(
          conn,
          `/api/sync/files/manifest?namespace=${encodeURIComponent(namespace)}&includeDeleted=1&versioned=1`,
        );
        if (Array.isArray(data.files) && !data.userId) {
          throw new HubUnavailableError(OLD_HUB_ERROR);
        }
        if (!data.userId || !Array.isArray(data.files)) throw new HubUnavailableError("Helm Hub did not say which files it has.");
        if (typeof data.usedBytes === "number") this.usedBytes = data.usedBytes;
        if (typeof data.quotaBytes === "number") this.quotaBytes = data.quotaBytes;
        if (data.storageBackend) this.storageBackend = data.storageBackend;
        if (namespace === "workspace" && Array.isArray(data.activeTransfers)) {
          this.activeTransfers = data.activeTransfers;
        }
        return { hub: `${conn.url} ${data.userId}`, files: data.files };
      },
      uploadFile: (namespace, file, expectedVersion) => this.shareUpload(JSON.stringify([conn.url, namespace, file.relPath, file.sha256, expectedVersion]), () =>
        this.withTransfer(conn, { namespace, path: file.relPath, direction: "upload", totalBytes: file.sizeBytes }, async (progress) => {
          const qs = new URLSearchParams({
            namespace,
            path: file.relPath,
            expectedVersion: String(expectedVersion),
            sha256: file.sha256,
            mtimeMs: String(Math.round(file.mtimeMs)),
            executable: file.executable ? "1" : "0",
            podId,
          });
          const chunks = readFileChunks(file.absPath, file.sizeBytes);
          const limit = this.limit(FILE_IDLE_MS);
          if (file.sizeBytes > LANES_UP_TO[0]!) limit.keep();
          let readError: unknown;
          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const next = await chunks.next();
                if (next.done) {
                  limit.moved(FILE_IDLE_MS + file.sizeBytes / STORE_BYTES_PER_MS);
                  return controller.close();
                }
                limit.moved();
                progress(next.value.byteLength);
                controller.enqueue(next.value);
              } catch (err) {
                readError = err;
                controller.error(err);
              }
            },
            async cancel() { await chunks.return(undefined); },
          });
          let res: Response;
          let answer: FileAnswer;
          try {
            res = await this.fetchFile(`${conn.url}/api/sync/files/content?${qs}`, {
              method: "PUT",
              signal: limit.signal,
              headers: { authorization: `Bearer ${conn.apiKey}`, "content-type": "application/octet-stream", "content-length": String(file.sizeBytes) },
              body,
              duplex: "half",
            } as RequestInit);
            answer = (await res.json().catch(() => ({}))) as FileAnswer;
            limit.signal.throwIfAborted();
          } catch (err) {
            throw readError ?? err;
          } finally {
            limit.end();
            await chunks.return(undefined);
          }
          if (!res.ok) throw refusal(res, answer);
          if (typeof answer.usedBytes === "number") this.usedBytes = answer.usedBytes;
          if (typeof answer.quotaBytes === "number") this.quotaBytes = answer.quotaBytes;
          return answer.entry!;
        })),
      downloadFile: (namespace, relPath, receive) =>
        this.withTransfer(conn, { namespace, path: relPath, direction: "download", totalBytes: 0 }, async (progress) => {
          const limit = this.limit(FILE_IDLE_MS);
          let content: Response["body"] = null;
          try {
            const res = await this.fetchFile(`${conn.url}/api/sync/files/content?${new URLSearchParams({ namespace, path: relPath })}`, {
              headers: { authorization: `Bearer ${conn.apiKey}` }, signal: limit.signal,
            });
            if (res.status === 404) return null;
            if (!res.ok) throw refusal(res, (await res.json().catch(() => ({}))) as FileAnswer);
            content = res.body;
            const total = Number(res.headers.get("content-length")) || 0;
            if (total > LANES_UP_TO[0]!) limit.keep();
            const chunks = async function* () {
              for await (const chunk of content ?? []) { // an empty file has no body
                limit.moved();
                progress(chunk.byteLength, total);
                yield chunk;
              }
            };
            const received = await receive({
              sha256: res.headers.get("x-helm-file-sha256") ?? "",
              mtimeMs: Number(res.headers.get("x-helm-file-mtime")),
              executable: res.headers.get("x-helm-file-executable") === "1",
              version: Number(res.headers.get("x-helm-file-version")),
            }, chunks());
            if (namespace === "workspace") this.expected.delete(relPath);
            return received;
          } finally {
            limit.end();
            await content?.cancel().catch(() => undefined);
          }
        }),
      deleteFile: async (namespace, relPath, expectedVersion) => {
        const qs = new URLSearchParams({ namespace, path: relPath, expectedVersion: String(expectedVersion), podId });
        const limit = this.limit(REQUEST_IDLE_MS);
        try {
          const res = await this.fetchFile(`${conn.url}/api/sync/files/entry?${qs}`, { method: "DELETE", headers: { authorization: `Bearer ${conn.apiKey}` }, signal: limit.signal });
          const answer = (await res.json().catch(() => ({}))) as FileAnswer;
          limit.signal.throwIfAborted();
          if (!res.ok) throw refusal(res, answer);
          return answer.entry!;
        } finally {
          limit.end();
        }
      },
    };
  }

  private shareUpload(key: string, start: () => Promise<HubSyncFileEntry>): Promise<HubSyncFileEntry> {
    let upload = this.uploads.get(key);
    if (!upload) {
      upload = start().finally(() => this.uploads.delete(key));
      this.uploads.set(key, upload);
    }
    return upload;
  }

  private async fetchFile(url: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, init);
    } catch (err) {
      throw new HubUnavailableError(`Helm Hub can't be reached: ${errorMessage(err)}`);
    }
    if (res.status === 401 || res.status === 403) throw new HubUnavailableError(`Helm Hub refused this pod's key (HTTP ${res.status})`);
    return res;
  }

  /** Tells the other pods about a transfer while it runs, so they wait for the file. */
  private async withTransfer<T>(
    conn: { url: string; apiKey: string },
    transfer: { namespace: HubSyncFileNamespace; path: string; direction: "upload" | "download"; totalBytes: number },
    run: (progress: (bytes: number, totalBytes?: number) => void) => Promise<T>,
  ): Promise<T> {
    const report = { ...transfer, transferId: `${transfer.direction}_${crypto.randomUUID()}`, bytesDone: 0 };
    await this.reportTransfer(conn, { ...report, state: "active" });
    let reportedAt = Date.now();
    let state: "completed" | "failed" = "failed";
    try {
      const result = await run((bytes, totalBytes) => {
        report.bytesDone += bytes;
        if (totalBytes) report.totalBytes = totalBytes;
        if (Date.now() - reportedAt < TRANSFER_REPORT_MS) return;
        reportedAt = Date.now();
        void this.reportTransfer(conn, { ...report, state: "active" });
      });
      state = "completed";
      return result;
    } finally {
      await this.reportTransfer(conn, { ...report, state });
    }
  }

  /**
   * On-demand attachment pull: if a pod receives a message referencing an attachment uploaded
   * on another device before the next periodic sync tick, pull `<id>.meta.json` and its payload from Hub!
   */
  async pullAttachmentOnDemand(attachmentId: string): Promise<"saved" | "absent" | "failed"> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) return "failed";
    const transport = this.fileTransport(conn);
    try {
      const metaName = `${attachmentId}.meta.json`;
      const metaBytes = await transport.downloadFile("attachments", metaName, async (_file, chunks) => Buffer.concat(await Array.fromAsync(chunks)));
      if (!metaBytes) return "absent";
      const meta = JSON.parse(metaBytes.toString("utf8")) as { file?: string };
      if (!meta.file || meta.file.includes("/") || meta.file.includes("..")) return "failed";
      mkdirSync(this.deps.attachmentsDir, { recursive: true, mode: 0o700 });
      const payload = join(this.deps.attachmentsDir, meta.file);
      const saved = await transport.downloadFile("attachments", meta.file, async ({ sha256 }, chunks) => {
        await saveFile(payload, chunks, { sha256, mode: 0o600 });
        return true;
      });
      if (!saved) return "absent";
      writeFileSync(join(this.deps.attachmentsDir, metaName), metaBytes, { mode: 0o600 });
      return "saved";
    } catch {
      return "failed";
    }
  }

  /**
   * The OpLog and the secrets: small, and never held up by files. A pass already under way may have pulled the messages before the one the
   * caller needs was there, so everyone who asks during it shares the one that follows.
   */
  private syncRecords(conn: { url: string; apiKey: string }): Promise<HubRecordsResult> {
    if (!this.recordsInflight) return this.startRecords(conn);
    this.recordsNext ??= this.recordsInflight
      .catch(() => undefined)
      .then(() => {
        this.recordsNext = undefined;
        return this.recordsInflight ?? this.startRecords(conn);
      });
    return this.recordsNext;
  }

  private startRecords(conn: { url: string; apiKey: string }): Promise<HubRecordsResult> {
    this.recordsInflight = (async () => ({ opLog: await this.syncOps(), secrets: await this.syncSecrets(conn) }))()
      .finally(() => { this.recordsInflight = undefined; });
    return this.recordsInflight;
  }

  /**
   * Sync rounds until everything that was there when `syncNow` was last called is through. Each round looks at the folders anew, so a small
   * file made meanwhile goes before the larger ones that still wait.
   */
  private async runRounds(opts: HubSyncOptions): Promise<HubSyncRunResult> {
    let total: HubSyncRunResult | undefined;
    try {
      for (;;) {
        this.next = undefined as HubSyncOptions | undefined;
        try {
          const { result, unfinished } = await this.runRound(opts);
          total = total ? addResults(total, result) : result;
          if (!unfinished && !this.next) return total;
        } catch (err) {
          if (!this.next) throw err;
        }
        opts = this.next ?? {};
      }
    } finally {
      // Not in a `finally` of the promise: a call between the last look at `next` and that would be lost.
      this.inflight = undefined;
    }
  }

  private async runRound(opts: HubSyncOptions): Promise<{ result: HubSyncRunResult; unfinished: boolean }> {
    const conn = this.deps.hubClient.getActiveConnection();
    if (!conn) {
      throw new Error("Helm Hub is not configured or disabled");
    }
    try {
      // Account-scoped auto-mesh discovery (non-fatal so older Hub servers still sync data cleanly).
      if (this.deps.mesh) {
        await this.announceMesh().catch((err) => {
          this.deps.logger?.warn("hub auto-mesh announce failed", { error: errorMessage(err) });
        });
      }
      const { opLog, secrets } = await this.syncRecords(conn);
      const { attachments, files, unfinished, larger } = await this.syncFiles(conn, 0, opts);
      for (let lane = 1; lane < LANES_UP_TO.length; lane++) {
        if (larger.some((size) => size > LANES_UP_TO[lane - 1]! && size <= LANES_UP_TO[lane]!)) this.startLane(lane);
        else if (!this.lanes.has(lane)) this.problems.delete(lane);
      }

      this.lastSyncedAt = new Date().toISOString();
      this.decision = files?.heldDeletes ? { kind: "deletes", count: files.heldDeletes } : null;
      this.lastError = this.decision
        ? `${this.decision.count} files are gone from the Cloud folder. They were not deleted on your other devices, because that many at once can be a mistake.`
        : null;
      return {
        result: {
          ok: true,
          opLog,
          secrets,
          attachments: { uploaded: attachments.uploaded, downloaded: attachments.downloaded },
          files: {
            uploaded: files?.uploaded ?? 0,
            downloaded: files?.downloaded ?? 0,
            deleted: files?.deleted ?? 0,
            conflicts: files?.conflicts ?? 0,
          },
          status: this.getStatus(),
        },
        unfinished,
      };
    } catch (err) {
      this.lastError = errorMessage(err);
      if (err instanceof CloudFolderUnavailableError) {
        this.decision = { kind: "folder", count: 0 };
        this.problems.clear();
      }
      throw err;
    }
  }

  /** The larger files of one lane, on their own: nothing waits for them. */
  private startLane(lane: number): void {
    if (this.lanes.has(lane)) return;
    this.lanes.add(lane);
    void (async () => {
      try {
        for (let unfinished = true; unfinished;) {
          const cfg = this.deps.hubClient.getConfig();
          const conn = this.deps.hubClient.getActiveConnection();
          if (!cfg.enabled || cfg.syncData === false || !conn) return;
          ({ unfinished } = await this.syncFiles(conn, lane));
        }
      } catch (err) {
        this.problems.set(lane, [{ path: `Files over ${LANES_UP_TO[lane - 1]! / 1024 ** 2} MB`, message: errorMessage(err) }]);
        this.deps.logger?.warn("syncing larger files with the hub failed", { error: errorMessage(err) });
      } finally {
        this.lanes.delete(lane);
      }
    })();
  }

  /** One pass over the attachments and the Cloud folder, for the files of one lane. */
  private async syncFiles(conn: { url: string; apiKey: string }, lane: number, opts: HubSyncOptions = {}) {
    const common = {
      podId: this.deps.core.podId,
      transport: this.fileTransport(conn),
      sizes: { over: LANES_UP_TO[lane - 1] ?? -1, upTo: LANES_UP_TO[lane]! },
      maxMs: ROUND_MS,
    };
    const attachments = await syncDirectoryWithHub({
      ...common,
      namespace: "attachments",
      localDir: this.deps.attachmentsDir,
      stateFile: this.attachmentsStateFile,
      noLocalDeletes: true,
    });
    this.attachmentCount = Math.floor(attachments.fileCount / 2);

    let files: DirectorySyncResult | null = null;
    if (this.deps.hubClient.getConfig().cloudFolderEnabled !== false) {
      const deletedPaths = [...this.deletedPaths];
      files = await syncDirectoryWithHub({
        ...common,
        ...opts,
        namespace: "workspace",
        localDir: this.getCloudFolderPath(),
        stateFile: this.workspaceStateFile,
        onExpected: (files) => {
          this.expected.clear();
          for (const { path, sizeBytes } of files) this.expected.set(path, sizeBytes);
        },
        deletedOnPurpose: (relPath) => deletedPaths.some((path) => relPath === path || relPath.startsWith(`${path}/`)),
      });
      // Deletes are all in the first lane.
      if (lane === 0) for (const path of deletedPaths) this.deletedPaths.delete(path);
      this.fileCount = files.fileCount;
    }
    this.problems.set(lane, [
      ...attachments.problems.map(({ path, message }) => ({ path: `Chat attachment ${path}`, message })),
      ...(files?.problems ?? []),
    ]);
    return {
      attachments,
      files,
      unfinished: attachments.unfinished || (files?.unfinished ?? false),
      larger: [...attachments.larger, ...(files?.larger ?? [])],
    };
  }
}

function addResults(a: HubSyncRunResult, b: HubSyncRunResult): HubSyncRunResult {
  return {
    ok: true,
    opLog: { pulled: a.opLog.pulled + b.opLog.pulled, pushed: a.opLog.pushed + b.opLog.pushed },
    secrets: { merged: a.secrets.merged || b.secrets.merged, applied: a.secrets.applied + b.secrets.applied, deleted: a.secrets.deleted + b.secrets.deleted },
    attachments: { uploaded: a.attachments.uploaded + b.attachments.uploaded, downloaded: a.attachments.downloaded + b.attachments.downloaded },
    files: {
      uploaded: a.files.uploaded + b.files.uploaded,
      downloaded: a.files.downloaded + b.files.downloaded,
      deleted: a.files.deleted + b.files.deleted,
      conflicts: a.files.conflicts + b.files.conflicts,
    },
    status: b.status,
  };
}
