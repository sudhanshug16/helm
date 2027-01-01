import { ANCHOR_LEASE, receivedSyncProgress, REPLICATION_EVENT_LIMIT, type ApplyResult, type HelmCore, type SyncCursor } from "@helm/core";
import {
  isSyncActive,
  PodCapabilities,
  type BrowserCapability,
  type PodHarness,
  type MeshPeerState,
  type MeshSyncStats,
  type OpLogEntry,
  type PeerSyncProgress,
  type PodNode,
  type PodStatus,
} from "@helm/protocol";
import { arch, platform } from "node:os";
import { z } from "zod";
import type { BrowserPeer, BrowserPeerDirectory } from "../browser/router";
import type { SecretStore } from "../secrets";
import { hmacSha256Hex, safeEqual } from "../util/crypto";
import { decryptSecretsPayload, encryptSecretsPayload, MESH_SECRETS_PATH, MeshSecretsBody } from "./secrets-sync";
import { errorMessage, type Logger } from "../util/log";

export const SIGNATURE_HEADER = "x-helm-signature";
export const MESH_TOKEN_HEADER = "x-helm-mesh-token";

export const MeshPodInfo = z.object({
  id: z.string(),
  name: z.string(),
  baseUrl: z.string(),
  tailscaleIp: z.string().optional(),
  capabilities: z.record(z.string(), z.unknown()),
  version: z.string(),
  status: z.enum(["online", "degraded", "offline"]).default("online"),
});
export type MeshPodInfo = z.infer<typeof MeshPodInfo>;

export const HeartbeatBody = z.object({ pod: MeshPodInfo, cursor: z.record(z.string(), z.number()).default({}) });
export type HeartbeatBody = z.infer<typeof HeartbeatBody>;

export type PeerSource = MeshPeerState["source"];

interface PeerState {
  baseUrl: string;
  podId?: string;
  podName?: string;
  lastOkAt?: number;
  lastError?: string;
  failures: number;
  /** Peer's op-log cursor as of its last heartbeat (what it has from each pod). */
  cursor: SyncCursor;
  source: PeerSource;
  /** The sync run in flight with this peer (one at a time; callers join it). */
  running?: SyncRun;
}

/** A pod part-way through pulling our log. While its pages arrive, pushing to it would send the same ops again. */
interface PeerPull {
  /** What the pod holds once the last page we served has landed. */
  served: SyncCursor;
  /** Requests in a row that came back without the page served before. */
  misses: number;
  /** When to stop waiting for the next request. */
  until: number;
  startedMs: number;
  /** For our own progress display: ops the pod was missing, and how many are left after the last page. */
  total: number;
  remaining: number;
}

/** One heartbeat + chunked pull + chunked push round with a peer. */
interface SyncRun {
  /** Settles once the heartbeat proved the link (auth, reachability, not-self). */
  handshake: Promise<void>;
  done: Promise<MeshSyncStats>;
  progress: PeerSyncProgress;
  /** Published to the stream: owner-initiated, or a background run that found work clients must hear about. */
  visible: boolean;
  /** Owner-initiated: always pull and push, whatever the heartbeat cursors say. */
  full: boolean;
  /** The heartbeat showed the peer has nothing new, so this run did not pull. */
  pullSkipped?: boolean;
  /** The peer is pulling the same ops from us, so this run left its push out. */
  pushDeferred?: boolean;
  lastEmitAt: number;
  startedMs: number;
}

/** Chunking / pacing knobs for backfill sync. */
export interface SyncTuning {
  /** Ops per `GET /api/mesh/ops` page. */
  pullChunk: number;
  /** Ops per `POST /api/mesh/ops` batch. */
  pushChunk: number;
  /** A page or batch also ends at about this many bytes of JSON (never below one op), so a slow link can finish it. */
  pageBytes: number;
  /** Minimum gap between per-chunk `mesh.sync.progress` events (phase changes always emit). */
  progressIntervalMs: number;
  /** Safety cap on pages per direction per run. */
  maxPages: number;
}

export const DEFAULT_SYNC_TUNING: SyncTuning = { pullChunk: 500, pushChunk: 500, pageBytes: 1_000_000, progressIntervalMs: 150, maxPages: 10_000 };

/** Slowest upload a push waits for. `fetch` does not report upload progress, so the time allowed grows with the body. */
const MIN_PUSH_BYTES_PER_SEC = 8_000;
const pushTimeoutMs = (bytes: number) => 60_000 + (bytes / MIN_PUSH_BYTES_PER_SEC) * 1000;

/**
 * Longest gap between two page requests of a pull that still counts as running. The gap is one page's transfer plus
 * its apply, so it gets what a push of a full page gets: about 3 minutes. Ending early only sends some ops twice.
 */
export const PULL_GAP_MS = pushTimeoutMs(DEFAULT_SYNC_TUNING.pageBytes);
/** One lost page is a dropped connection. After two in a row the pod's pulls do not work, and it needs our pushes. */
const MAX_PULL_MISSES = 1;

/** Let timers, sockets and RPCs run between chunks of a large backfill. */
const yieldToLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Whether the holder of `ours` has ops the holder of `theirs` lacks, for any
 * origin pod. A pod missing from `theirs` counts as never seen.
 */
export const isAhead = (ours: SyncCursor, theirs: SyncCursor): boolean =>
  Object.entries(ours).some(([pod, seq]) => seq > (theirs[pod] ?? 0));

/** A heartbeat cursor we can compare. Older pods omit it, which parses as `{}`. */
const isUsableCursor = (cursor: SyncCursor): boolean => {
  const seqs = Object.values(cursor);
  return seqs.length > 0 && seqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0);
};

/** Failure talking to a peer, with a message meant for the owner. */
export class MeshPeerError extends Error {
  constructor(
    message: string,
    readonly reason: "unreachable" | "unauthorized" | "self" | "protocol",
  ) {
    super(message);
    this.name = "MeshPeerError";
  }
}

const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
const isLoopbackIp = (ip?: string) => !!ip && (ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127."));
export const isLoopbackUrl = (url: string): boolean => {
  try {
    return LOOPBACK_HOST.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

function localOs(): PodCapabilities["os"] {
  const p = platform();
  return p === "darwin" ? "macos" : p === "win32" ? "windows" : p === "android" ? "android" : "linux";
}

export function localArch(): PodCapabilities["arch"] {
  return arch() === "arm64" ? "arm64" : "x64";
}

/** Sign a request/response body with the mesh secret. */
export const signBody = (secret: string, body: string): string => `sha256=${hmacSha256Hex(secret, body)}`;
export const verifyBody = (secret: string, body: string, signature: string | null): boolean =>
  !!signature && safeEqual(signBody(secret, body), signature);

/**
 * Multi-pod sync over plain HTTP (Tailscale or any private network).
 *
 * Standalone mode (no peers) needs nothing: the pod registers itself and holds
 * the anchor lease. In mesh mode each tick heartbeats every peer (exchanging
 * pod info, browser capabilities and op-log cursors), pulls missing ops
 * (`GET /api/mesh/ops`), pushes ops the peer lacks (`POST /api/mesh/ops`) —
 * each only when the cursors show there is something to move —
 * and re-elects the anchor: the current holder while it stays online, else the
 * lowest online pod id — so a dead anchor fails over within one lease TTL.
 * Every mesh body is HMAC-signed with the shared mesh token.
 */
export class SyncManager implements BrowserPeerDirectory {
  private readonly peers = new Map<string, PeerState>();
  private timer?: ReturnType<typeof setInterval>;
  private discoverTimer?: ReturnType<typeof setInterval>;
  private tailscaleIp?: string;
  private readonly tuning: SyncTuning;
  /** Last published progress per peer URL. */
  private readonly progress = new Map<string, PeerSyncProgress>();
  private electedAnchor?: string;
  /** Pods pulling from us, by pod id: one pod can have several addresses, and several pods can share one. */
  private readonly pulls = new Map<string, PeerPull>();

  constructor(
    private readonly opts: {
      core: HelmCore;
      selfUrl: () => string;
      podName: string;
      version: string;
      /** Read on every call so a live mesh-token change (joining another mesh) takes effect immediately. */
      meshToken: () => string;
      peers: { url: string; source: PeerSource; podId?: string; podName?: string }[];
      tailscale: boolean;
      port: number;
      intervalMs: number;
      browserCapabilities: () => BrowserCapability[];
      /** Harnesses this pod can run now. */
      harnesses?: () => PodHarness[];
      logger: Logger;
      fetch?: typeof fetch;
      onAnchorChanged?: () => void;
      /** Persist a peer learned from an authenticated heartbeat. */
      onPeerLearned?: (peer: { url: string; podId: string; podName: string }) => void;
      /** Owner removed this peer: do not re-learn it from heartbeats. */
      isForgotten?: (url: string, podId: string) => boolean;
      /** Live per-peer sync progress (published as `mesh.sync.progress`). */
      onProgress?: (progress: PeerSyncProgress) => void;
      sync?: Partial<SyncTuning>;
      /** Pod secrets exchanged (AES-256-GCM encrypted, never via the op log) with each peer after op sync. */
      secrets?: SecretStore;
    },
  ) {
    this.tuning = { ...DEFAULT_SYNC_TUNING, ...opts.sync };
    for (const p of opts.peers) {
      this.addPeer(p.url, p.source);
      const state = this.peers.get(p.url.replace(/\/$/, ""));
      if (state) {
        state.podId ??= p.podId;
        state.podName ??= p.podName;
      }
    }
  }

  private get fetchImpl(): typeof fetch {
    return this.opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  get mode(): "standalone" | "mesh" {
    return this.peers.size ? "mesh" : "standalone";
  }

  /** Add a peer; returns false when the URL is invalid or this pod. A manual add upgrades a learned peer's source. */
  addPeer(baseUrl: string, source: PeerSource = "config"): boolean {
    const url = baseUrl.replace(/\/$/, "");
    if (!/^https?:\/\//.test(url) || url === this.opts.selfUrl().replace(/\/$/, "")) return false;
    const existing = this.peers.get(url);
    if (!existing) this.peers.set(url, { baseUrl: url, failures: 0, cursor: {}, source });
    else if (source === "manual" && existing.source !== "config") existing.source = "manual";
    else if (source === "hub" && existing.source === "heartbeat") existing.source = "hub";
    return true;
  }

  hasPeer(baseUrl: string): boolean {
    return this.peers.has(baseUrl.replace(/\/$/, ""));
  }

  removePeer(baseUrl: string): void {
    const url = baseUrl.replace(/\/$/, "");
    this.peers.delete(url);
    this.progress.delete(url);
  }

  /** Remove peers by URL and/or pod id; returns removed URLs. */
  removePeers(match: { url?: string; podId?: string }): string[] {
    const url = match.url?.replace(/\/$/, "");
    const removed: string[] = [];
    for (const [key, p] of this.peers) {
      if ((url && key === url) || (match.podId && p.podId === match.podId)) {
        this.peers.delete(key);
        this.progress.delete(key);
        removed.push(key);
      }
    }
    return removed;
  }

  peerStates(): MeshPeerState[] {
    return [...this.peers.values()].map((p) => ({
      baseUrl: p.baseUrl,
      podId: p.podId,
      podName: p.podName,
      lastOkAt: p.lastOkAt ? new Date(p.lastOkAt).toISOString() : undefined,
      lastError: p.lastError,
      failures: p.failures,
      source: p.source,
    }));
  }

  selfInfo(): MeshPodInfo {
    return {
      id: this.opts.core.podId,
      name: this.opts.podName,
      baseUrl: this.opts.selfUrl(),
      ...(this.tailscaleIp ? { tailscaleIp: this.tailscaleIp } : {}),
      capabilities: PodCapabilities.parse({
        browsers: this.opts.browserCapabilities(),
        harnesses: this.opts.harnesses?.() ?? [],
        os: localOs(),
        arch: localArch(),
        hasAndroidControl: false,
        hasT3: false,
        labels: [],
      }),
      version: this.opts.version,
      status: "online",
    };
  }

  /** Register / refresh this pod in its own registry (standalone + mesh). */
  registerSelf(): PodNode {
    const self = this.selfInfo();
    return this.opts.core.registerPod({ ...self, id: self.id as PodNode["id"], status: self.status as PodStatus });
  }

  start(): void {
    this.registerSelf();
    this.electAnchor();
    if (this.opts.tailscale) {
      void this.discoverTailscale();
      this.discoverTimer = setInterval(() => void this.discoverTailscale(), 60_000);
    }
    // It writes to the database each time, which fails while the disk is full. That is said once, not every five seconds.
    let failure: string | undefined;
    this.timer = setInterval(() => {
      void this.tick().then(() => {
        if (failure) this.opts.logger.info("mesh tick works again");
        failure = undefined;
      }, (e) => {
        const error = errorMessage(e);
        if (error !== failure) this.opts.logger.warn("mesh tick failed", { error });
        failure = error;
      });
    }, this.opts.intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.discoverTimer);
  }

  /**
   * One full round: self heartbeat, all peers heartbeat + sync, anchor election. A peer still syncing from an
   * earlier round is left to finish: on a slow link that takes minutes, and must not hold up the other peers.
   */
  async tick(): Promise<void> {
    this.registerSelf();
    const idle = [...this.peers.values()].filter((p) => !p.running);
    await Promise.all(idle.map((p) => this.syncPeer(p).done.catch(() => undefined)));
    this.electAnchor();
  }

  /* ------------------------------ transport ------------------------------ */

  private signedHeaders(body: string): Record<string, string> {
    const token = this.opts.meshToken();
    return {
      "content-type": "application/json",
      [MESH_TOKEN_HEADER]: token,
      [SIGNATURE_HEADER]: signBody(token, body),
    };
  }

  async postToPeer(baseUrl: string, path: string, body: unknown, timeoutMs: number | ((bodyBytes: number) => number) = 15_000): Promise<Response> {
    const text = JSON.stringify(body);
    const res = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}${path}`, {
      method: "POST",
      headers: this.signedHeaders(text),
      body: text,
      redirect: "error",
      signal: AbortSignal.timeout(typeof timeoutMs === "number" ? timeoutMs : Math.ceil(timeoutMs(Buffer.byteLength(text)))),
    });
    if (res.ok && !verifyBody(this.opts.meshToken(), await res.clone().text(), res.headers.get(SIGNATURE_HEADER))) {
      throw new Error("peer response signature invalid");
    }
    return res;
  }

  /** `timeoutMs` is the longest wait without receiving anything: a large reply on a slow link may take longer overall. */
  async getFromPeer(baseUrl: string, path: string, timeoutMs = 30_000): Promise<unknown> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new DOMException("The operation timed out.", "TimeoutError")), timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(`${baseUrl}${path}`, {
        headers: { [MESH_TOKEN_HEADER]: this.opts.meshToken() },
        redirect: "error",
        signal: abort.signal,
      });
      const chunks: Uint8Array[] = [];
      for await (const chunk of res.body ?? []) {
        timer.refresh();
        chunks.push(chunk);
      }
      text = Buffer.concat(chunks).toString("utf8");
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    if (!verifyBody(this.opts.meshToken(), text, res.headers.get(SIGNATURE_HEADER))) throw new Error("peer response signature invalid");
    return JSON.parse(text);
  }

  /** Heartbeat a peer with crisp, owner-facing errors (unreachable / wrong mesh token / not helmd / self). */
  private async heartbeatPeer(peer: PeerState): Promise<HeartbeatBody> {
    let hb: Response;
    try {
      hb = await this.postToPeer(peer.baseUrl, "/api/mesh/heartbeat", { pod: this.selfInfo(), cursor: this.opts.core.getSyncCursor() });
    } catch (e) {
      const msg = errorMessage(e);
      if (/signature/i.test(msg)) throw new MeshPeerError(`${peer.baseUrl} answered with an invalid mesh signature — it uses a different mesh token.`, "unauthorized");
      const why = /timed? ?out|abort/i.test(msg)
        ? "timed out"
        : /ECONNREFUSED|Unable to connect|refused/i.test(msg)
          ? "connection refused"
          : /ENOTFOUND|getaddrinfo|resolve|DNS/i.test(msg)
            ? "host not found"
            : msg;
      throw new MeshPeerError(`Can't reach a Helm pod at ${peer.baseUrl} (${why}). Check the address, that Tailscale is up on both machines (helmd listens on its Tailscale IP by default), or that helmd listens on a reachable interface.`, "unreachable");
    }
    const hbText = await hb.text();
    if (hb.status === 401) throw new MeshPeerError(`${peer.baseUrl} rejected this pod's mesh token. Use a join code copied from that pod (or its mesh token).`, "unauthorized");
    if (!hb.ok) throw new MeshPeerError(`${peer.baseUrl} answered heartbeat with HTTP ${hb.status}: ${hbText.slice(0, 200)}`, "protocol");
    let remote: HeartbeatBody;
    try {
      remote = HeartbeatBody.parse(JSON.parse(hbText));
    } catch {
      throw new MeshPeerError(`${peer.baseUrl} is not a compatible helmd pod (bad heartbeat reply).`, "protocol");
    }
    if (remote.pod.id === this.opts.core.podId) {
      this.peers.delete(peer.baseUrl);
      throw new MeshPeerError(`${peer.baseUrl} is this pod. Pair with a different pod.`, "self");
    }
    return remote;
  }

  /**
   * Start (or join) a sync run with `peer`: heartbeat, then pull missing ops
   * page by page, then push what the peer lacks in batches, yielding to the
   * event loop between chunks so huge backfills never starve RPCs or time out
   * a single HTTP request. `announce` makes the run visible on the stream even
   * when it turns out to have nothing to move (owner-initiated syncs), and
   * makes it a full round even when the cursors already match.
   */
  private syncPeer(peer: PeerState, announce = false): SyncRun {
    const existing = peer.running;
    // An owner sync cannot join a run that already skipped its pull or its push: it runs right after it.
    if (existing && !(announce && (existing.pullSkipped || existing.pushDeferred))) {
      if (announce) existing.full = true;
      if (announce && !existing.visible) {
        existing.visible = true;
        this.publish(existing, true);
      }
      return existing;
    }
    let handshakeOk!: () => void;
    let handshakeFailed!: (e: unknown) => void;
    const handshake = new Promise<void>((resolve, reject) => {
      handshakeOk = resolve;
      handshakeFailed = reject;
    });
    handshake.catch(() => undefined);
    const now = Date.now();
    const run: SyncRun = {
      handshake,
      done: Promise.resolve({ pulled: 0, pushed: 0 }),
      visible: announce,
      full: announce,
      lastEmitAt: 0,
      startedMs: now,
      progress: {
        peerUrl: peer.baseUrl,
        ...(peer.podId ? { peerPodId: peer.podId } : {}),
        ...(peer.podName ? { peerName: peer.podName } : {}),
        phase: "connecting",
        pulledOps: 0,
        appliedOps: 0,
        pushedOps: 0,
        startedAt: iso(now),
        updatedAt: iso(now),
        ...(this.progress.get(peer.baseUrl)?.lastSyncedAt ? { lastSyncedAt: this.progress.get(peer.baseUrl)?.lastSyncedAt } : {}),
      },
    };
    peer.running = run;
    const start = () => this.runSync(peer, run, handshakeOk, handshakeFailed);
    run.done = (existing ? existing.done.then(start, start) : start()).finally(() => {
      if (peer.running === run) peer.running = undefined;
    });
    if (run.visible) this.publish(run, true);
    return run;
  }

  private async runSync(peer: PeerState, run: SyncRun, handshakeOk: () => void, handshakeFailed: (e: unknown) => void): Promise<MeshSyncStats> {
    const p = run.progress;
    const core = this.opts.core;
    const { pullChunk, pushChunk, pageBytes, maxPages } = this.tuning;
    try {
      let remote: HeartbeatBody;
      try {
        remote = await this.heartbeatPeer(peer);
      } catch (e) {
        handshakeFailed(e);
        throw e;
      }
      this.acceptHeartbeat(remote, peer.source === "heartbeat" ? "peer-reply" : peer.source);
      peer.podId = remote.pod.id;
      peer.podName = remote.pod.name;
      peer.cursor = remote.cursor;
      p.peerPodId = remote.pod.id;
      p.peerName = remote.pod.name;
      let local = core.getSyncCursor();
      const shouldPush = () => run.full || !isUsableCursor(peer.cursor) || isAhead(local, peer.cursor);
      if (isUsableCursor(peer.cursor) && !isAhead(local, peer.cursor)) this.pulls.delete(remote.pod.id);
      p.totalPushOps = shouldPush() ? core.countOpsSince(peer.cursor) : 0;
      handshakeOk();

      // Pull what we are missing, one chunk per request.
      run.pullSkipped = !run.full && isUsableCursor(remote.cursor) && !isAhead(remote.cursor, local);
      if (run.pullSkipped) p.totalRemoteOps = 0;
      else this.setPhase(run, "pulling");
      for (let page = 0; !run.pullSkipped && page < maxPages; page++) {
        const cursor = encodeURIComponent(JSON.stringify(core.getSyncCursor()));
        const body = (await this.getFromPeer(peer.baseUrl, `/api/mesh/ops?cursors=${cursor}&limit=${pullChunk}&pod=${core.podId}`)) as {
          ops: OpLogEntry[];
          more: boolean;
          remaining?: number;
          totalAvailable?: number;
        };
        const ops = Array.isArray(body.ops) ? body.ops : [];
        const remaining = typeof body.remaining === "number" ? body.remaining : undefined;
        if (page === 0) {
          p.totalRemoteOps = typeof body.totalAvailable === "number" ? body.totalAvailable : remaining !== undefined ? ops.length + remaining : undefined;
        } else if (remaining !== undefined) {
          // The peer gained ops mid-run: grow the denominator, never shrink it.
          p.totalRemoteOps = Math.max(p.totalRemoteOps ?? 0, p.pulledOps + ops.length + remaining);
        }
        if (!ops.length) break;
        if (ops.length > REPLICATION_EVENT_LIMIT) this.reveal(run);
        p.phase = "applying";
        this.publish(run);
        const r = core.applyRemoteOps(ops, { reportBulkProgress: false });
        p.pulledOps += ops.length;
        p.appliedOps += r.applied;
        // Clients reload when a visible run ends. Stay quiet if the events just streamed cover this page.
        if (r.applied > 0 && (r.needsReload || !peer.lastOkAt)) this.reveal(run);
        p.phase = "pulling";
        this.publish(run);
        if (!body.more || (r.applied === 0 && r.duplicates === 0)) break;
        await yieldToLoop();
      }

      // Push what the peer is missing, in batches. Ops may have landed here during the pull.
      if (!run.pullSkipped) local = core.getSyncCursor();
      for (let page = 0; page < maxPages && (page > 0 || shouldPush()); page++) {
        // Checked before every batch: the peer often starts pulling just after our first one.
        run.pushDeferred = !run.full && this.isPulling(remote.pod.id);
        if (run.pushDeferred) break;
        const { ops, more } = core.exportOpsPage(peer.cursor, pushChunk, pageBytes);
        if (!ops.length) break;
        // Revealing the run after a quiet pull would make clients reload for it: only worth it for a long push.
        if (!p.appliedOps || ops.length > REPLICATION_EVENT_LIMIT) this.reveal(run);
        if (page === 0) this.setPhase(run, "pushing");
        const res = await this.postToPeer(peer.baseUrl, "/api/mesh/ops", { ops }, pushTimeoutMs);
        const text = await res.text();
        if (!res.ok) throw new Error(`push HTTP ${res.status}: ${text.slice(0, 200)}`);
        const ack = JSON.parse(text) as { cursor: SyncCursor };
        p.pushedOps += ops.length;
        p.totalPushOps = Math.max(p.totalPushOps ?? 0, p.pushedOps);
        const before = JSON.stringify(peer.cursor);
        peer.cursor = ack.cursor;
        this.publish(run);
        if (!more || JSON.stringify(ack.cursor) === before) break;
        await yieldToLoop();
      }

      await this.syncPeerSecrets(peer);

      peer.lastOkAt = Date.now();
      peer.failures = 0;
      peer.lastError = undefined;
      const stats = { pulled: p.pulledOps, pushed: p.pushedOps };
      const pull = run.pushDeferred ? this.pulls.get(remote.pod.id) : undefined;
      // Clients reload when a visible run that applied ops turns idle, so such a run finishes first.
      if (!pull || (run.visible && p.appliedOps)) this.finish(run, peer);
      if (pull) this.publishServed(run, pull);
      return stats;
    } catch (e) {
      peer.failures++;
      peer.lastError = errorMessage(e);
      if (peer.failures === 1 || peer.failures % 20 === 0) this.opts.logger.warn("mesh sync failed", { peer: peer.baseUrl, error: peer.lastError });
      const wasError = this.progress.get(peer.baseUrl)?.phase === "error";
      p.phase = "error";
      p.error = peer.lastError;
      delete p.etaSec;
      // Errors from background ticks emit once (on the transition), not every tick.
      if (run.visible || !wasError) this.publish(run, true, true);
      else this.store(run);
      this.publishReceivedOps(p.pulledOps, p.appliedOps);
      throw e;
    }
  }

  /**
   * Exchange encrypted pod secrets with `peer` (both directions in one round
   * trip). A peer without the endpoint (older helmd, 404) is skipped, and a
   * failure here never fails the op-log sync. Values are never logged.
   */
  private async syncPeerSecrets(peer: PeerState): Promise<void> {
    const store = this.opts.secrets;
    if (!store) return;
    try {
      const token = this.opts.meshToken();
      const res = await this.postToPeer(peer.baseUrl, MESH_SECRETS_PATH, { encrypted: encryptSecretsPayload(token, store.exportSyncState()) });
      if (res.status === 404) return;
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = MeshSecretsBody.parse(JSON.parse(text));
      store.mergeSyncState(decryptSecretsPayload(token, body.encrypted));
    } catch (e) {
      this.opts.logger.warn("mesh secret sync failed", { peer: peer.baseUrl, error: errorMessage(e) });
    }
  }

  /** A background run found work: make it visible from here on. */
  private reveal(run: SyncRun): void {
    if (run.visible) return;
    run.visible = true;
    this.publish(run, true);
  }

  private setPhase(run: SyncRun, phase: PeerSyncProgress["phase"]): void {
    if (run.progress.phase === phase) return;
    run.progress.phase = phase;
    this.publish(run, true);
  }

  /** The peer is still pulling from us: show how far it is, and leave the sync open until a later round finds it done. */
  private publishServed(run: SyncRun, pull: PeerPull): void {
    run.startedMs = pull.startedMs;
    Object.assign(run.progress, {
      phase: "pushing",
      startedAt: iso(pull.startedMs),
      pulledOps: 0,
      appliedOps: 0,
      totalRemoteOps: 0,
      pushedOps: pull.total - pull.remaining,
      totalPushOps: pull.total,
      percent: undefined,
    });
    this.publish(run, true, true);
  }

  private finish(run: SyncRun, peer: PeerState): void {
    const p = run.progress;
    const now = Date.now();
    const moved = p.pulledOps + p.pushedOps;
    const previous = this.progress.get(peer.baseUrl);
    // Clients still show an error, or the progress of a pull we served.
    const stale = !!previous && previous.phase !== "idle";
    p.phase = "idle";
    p.lastSyncedAt = iso(now);
    delete p.error;
    if (!run.visible && moved === 0) {
      // Nothing to do: keep the last real run's counters, refresh the timestamp quietly.
      const next: PeerSyncProgress = previous
        ? {
            ...previous,
            phase: "idle",
            peerPodId: p.peerPodId,
            peerName: p.peerName,
            lastSyncedAt: p.lastSyncedAt,
            updatedAt: iso(now),
            ...(previous.phase === "pushing" ? { pushedOps: previous.totalPushOps ?? previous.pushedOps, percent: 100, etaSec: 0 } : {}),
          }
        : { ...this.stamp(run, now), percent: 100, etaSec: 0 };
      delete next.error;
      this.progress.set(peer.baseUrl, next);
      if (stale) this.emit(next);
      return;
    }
    // A quiet run: record it, and publish it only to clear what clients still show.
    const quiet = !run.visible && !stale;
    p.totalRemoteOps = Math.max(p.totalRemoteOps ?? 0, p.pulledOps);
    p.totalPushOps = Math.max(p.totalPushOps ?? 0, p.pushedOps);
    if (quiet) this.store(run);
    else this.publish(run, true, true);
  }

  /** Recompute derived stats (percent, rate, ETA). Percent never goes backwards within a run. */
  private stamp(run: SyncRun, now = Date.now()): PeerSyncProgress {
    const p = run.progress;
    const total = (p.totalRemoteOps ?? 0) + (p.totalPushOps ?? 0);
    const done = p.pulledOps + p.pushedOps;
    const elapsed = (now - run.startedMs) / 1000;
    p.updatedAt = iso(now);
    if (p.phase === "idle") {
      p.percent = 100;
      p.etaSec = 0;
    } else if (total > 0) {
      const pct = Math.min(100, Math.floor((done / total) * 1000) / 10);
      p.percent = Math.max(p.percent ?? 0, pct);
    }
    if (elapsed > 0.05 && done > 0) {
      p.opsPerSec = Math.round(done / elapsed);
      if (p.phase !== "idle" && p.phase !== "error" && total > 0 && p.opsPerSec > 0) {
        p.etaSec = Math.ceil(Math.max(0, total - done) / p.opsPerSec);
      }
    }
    return { ...p };
  }

  private store(run: SyncRun): PeerSyncProgress {
    const snapshot = this.stamp(run);
    if (this.peers.has(snapshot.peerUrl)) this.progress.set(snapshot.peerUrl, snapshot);
    return snapshot;
  }

  /** Record progress and, for visible runs, emit it (throttled unless `force`). */
  private publish(run: SyncRun, force = false, always = false): void {
    // Not stored either: a client reading `mesh.sync_status` mid-run would wait for an idle event that never comes.
    if (!run.visible && !always) return;
    const snapshot = this.store(run);
    const now = Date.now();
    if (!force && now - run.lastEmitAt < this.tuning.progressIntervalMs) return;
    run.lastEmitAt = now;
    this.emit(snapshot);
  }

  private emit(progress: PeerSyncProgress): void {
    try {
      this.opts.onProgress?.(progress);
    } catch {
      // progress listeners never break sync
    }
  }

  /**
   * Start a sync with one peer now (`mesh.add_peer`): `handshake` settles once
   * the heartbeat proves the link; `done` when the chunked backfill finishes.
   * Rejections are `MeshPeerError`s for handshake failures.
   */
  startPeerSync(baseUrl: string): { handshake: Promise<void>; done: Promise<MeshSyncStats & { podId?: string; podName?: string }>; progress: () => PeerSyncProgress } {
    const peer = this.peers.get(baseUrl.replace(/\/$/, ""));
    if (!peer) throw new MeshPeerError(`${baseUrl} is not a peer of this pod.`, "protocol");
    this.registerSelf();
    const run = this.syncPeer(peer, true);
    const done = run.done.then((stats) => {
      this.electAnchor();
      return { ...stats, podId: peer.podId, podName: peer.podName };
    });
    done.catch(() => undefined);
    return { handshake: run.handshake, done, progress: () => ({ ...run.progress }) };
  }

  /** Sync with every peer now (tests / `mesh.sync` RPC). */
  async syncNow(): Promise<Record<string, MeshSyncStats | { error: string }>> {
    this.registerSelf();
    const out: Record<string, MeshSyncStats | { error: string }> = {};
    await Promise.all(
      [...this.peers.values()].map(async (p) => {
        try {
          out[p.baseUrl] = await this.syncPeer(p, true).done;
        } catch (e) {
          out[p.baseUrl] = { error: errorMessage(e) };
        }
      }),
    );
    this.electAnchor();
    return out;
  }

  /** `mesh.sync_status`: live progress for every peer, plus the combined percent of in-flight syncs. */
  syncStatus(): { active: boolean; overallPercent?: number; peers: PeerSyncProgress[] } {
    const nowIso = iso(Date.now());
    const peers = [...this.peers.values()].map((peer): PeerSyncProgress => {
      const lastOk = peer.lastOkAt ? iso(peer.lastOkAt) : undefined;
      const known = peer.running?.visible ? { ...peer.running.progress } : this.progress.get(peer.baseUrl);
      if (known) {
        const lastSyncedAt = [known.lastSyncedAt, lastOk].filter((v): v is string => !!v).sort().at(-1);
        return {
          ...known,
          ...(known.peerPodId ?? peer.podId ? { peerPodId: known.peerPodId ?? peer.podId } : {}),
          ...(known.peerName ?? peer.podName ? { peerName: known.peerName ?? peer.podName } : {}),
          ...(lastSyncedAt ? { lastSyncedAt } : {}),
        };
      }
      return {
        peerUrl: peer.baseUrl,
        ...(peer.podId ? { peerPodId: peer.podId } : {}),
        ...(peer.podName ? { peerName: peer.podName } : {}),
        phase: peer.lastError ? "error" : "idle",
        pulledOps: 0,
        appliedOps: 0,
        pushedOps: 0,
        updatedAt: nowIso,
        ...(lastOk ? { lastSyncedAt: lastOk } : {}),
        ...(peer.lastError ? { error: peer.lastError } : {}),
      };
    });
    const active = peers.filter(isSyncActive);
    let total = 0;
    let done = 0;
    for (const p of active) {
      total += (p.totalRemoteOps ?? 0) + (p.totalPushOps ?? 0);
      done += p.pulledOps + p.pushedOps;
    }
    return {
      active: active.length > 0,
      ...(active.length && total > 0 ? { overallPercent: Math.min(100, Math.floor((done / total) * 1000) / 10) } : {}),
      peers,
    };
  }

  /* ------------------------------- inbound -------------------------------- */

  /**
   * Handle a peer's heartbeat: register it, learn its URL (two-way pairing:
   * a pod that heartbeats us becomes our peer too), reply with our info +
   * cursor. `source` is "heartbeat" for inbound requests; replies to our own
   * heartbeats register the pod without re-adding peers.
   */
  acceptHeartbeat(body: HeartbeatBody, source: PeerSource | "peer-reply" = "heartbeat", meta: { remoteIp?: string } = {}): HeartbeatBody {
    this.opts.core.registerPod({
      id: body.pod.id as PodNode["id"],
      name: body.pod.name,
      baseUrl: body.pod.baseUrl,
      tailscaleIp: body.pod.tailscaleIp,
      capabilities: body.pod.capabilities,
      version: body.pod.version,
      status: body.pod.status,
    });
    if (source === "heartbeat") this.learnPeer(body, meta.remoteIp);
    return { pod: this.selfInfo(), cursor: this.opts.core.getSyncCursor() };
  }

  private learnPeer(body: HeartbeatBody, remoteIp?: string): void {
    const url = body.pod.baseUrl.replace(/\/$/, "");
    if (body.pod.id === this.opts.core.podId || !/^https?:\/\//.test(url)) return;
    const known = this.peers.get(url) ?? [...this.peers.values()].find((p) => p.podId === body.pod.id);
    if (known) {
      known.podId = body.pod.id;
      known.podName = body.pod.name;
      known.cursor = body.cursor;
      return;
    }
    // A loopback URL from another machine would point back at ourselves.
    if (isLoopbackUrl(url) && remoteIp && !isLoopbackIp(remoteIp)) return;
    if (this.opts.isForgotten?.(url, body.pod.id)) return;
    if (!this.addPeer(url, "heartbeat")) return;
    const state = this.peers.get(url)!;
    state.podId = body.pod.id;
    state.podName = body.pod.name;
    state.cursor = body.cursor;
    this.opts.logger.info("mesh peer learned from heartbeat", { peer: url, podId: body.pod.id });
    this.opts.onPeerLearned?.({ url, podId: body.pod.id, podName: body.pod.name });
  }

  /**
   * One page for `GET /api/mesh/ops`: the ops, `remaining` beyond this page,
   * and `totalAvailable` (everything `cursor` is missing) for the puller's
   * progress denominator. `puller` is the pod asking; older pods do not say.
   */
  exportOps(
    cursor: SyncCursor,
    limit = 2000,
    puller?: string,
  ): { podId: string; ops: OpLogEntry[]; more: boolean; remaining: number; totalAvailable: number; cursor: SyncCursor } {
    const page = this.opts.core.exportOpsPage(cursor, limit, this.tuning.pageBytes);
    if (puller) this.notePull(puller, cursor, page);
    return { podId: this.opts.core.podId, ...page, cursor: this.opts.core.getSyncCursor() };
  }

  private notePull(podId: string, cursor: SyncCursor, page: ReturnType<HelmCore["exportOpsPage"]>): void {
    // The last page: whatever comes next is an ordinary push.
    if (!page.more) return void this.pulls.delete(podId);
    const last = this.pulls.get(podId);
    const now = Date.now();
    const lapsed = !last || now >= last.until;
    // Once its pulls count as broken, our pushes move the cursor too, so only reaching the end proves they work again.
    const missed = !!last && (last.misses > MAX_PULL_MISSES || isAhead(last.served, cursor));
    const served = { ...cursor };
    for (const op of page.ops) served[op.podId] = op.seq;
    this.pulls.set(podId, {
      served,
      misses: missed ? last.misses + 1 : 0,
      until: now + PULL_GAP_MS,
      startedMs: lapsed ? now : last.startedMs,
      total: Math.max(lapsed ? 0 : last.total, page.totalAvailable),
      remaining: page.remaining,
    });
  }

  private isPulling(podId: string): boolean {
    const pull = this.pulls.get(podId);
    return !!pull && pull.misses <= MAX_PULL_MISSES && Date.now() < pull.until;
  }

  importOps(ops: unknown[]): { applied: ApplyResult; cursor: SyncCursor } {
    const { needsReload, ...applied } = this.opts.core.applyRemoteOps(ops, { reportBulkProgress: false });
    if (needsReload) this.publishReceivedOps(ops.length, applied.applied);
    return { applied, cursor: this.opts.core.getSyncCursor() };
  }

  private publishReceivedOps(received: number, applied: number): void {
    if (applied > 0) {
      for (const progress of receivedSyncProgress(received, applied, iso(Date.now()))) this.emit(progress);
    }
  }

  /* ------------------------------- anchor --------------------------------- */

  /**
   * Deterministic anchor election over this pod's view of online pods: the
   * lowest online pod id holds the anchor lease. Every pod converges on the
   * same holder once heartbeats agree; when the holder stops heartbeating it
   * drops out of the online set and the next-lowest pod takes over. The lease
   * (with its fence token) is recorded locally so guarded work can check it.
   */
  electAnchor(): string {
    const core = this.opts.core;
    const online = new Set(
      core
        .listPods()
        .pods.filter((p) => p.status !== "offline")
        .map((p) => p.id as string),
    );
    online.add(core.podId);
    const desired = [...online].sort()[0] as string;
    const ttl = Math.max(this.opts.intervalMs * 3, 15_000);
    const current = core.getLease(ANCHOR_LEASE);
    if (current && current.holderPodId === desired) {
      core.renewLease(ANCHOR_LEASE, desired, current.fenceToken, ttl);
    } else {
      if (current) core.releaseLease(ANCHOR_LEASE, current.holderPodId, current.fenceToken);
      const r = core.acquireLease(ANCHOR_LEASE, desired, ttl);
      if (r.ok && current) this.opts.logger.info("anchor changed", { from: current.holderPodId, to: desired, fence: r.lease.fenceToken });
    }
    if (this.electedAnchor !== desired) {
      this.electedAnchor = desired;
      this.opts.onAnchorChanged?.();
    }
    return desired;
  }

  anchorPodId(): string | undefined {
    return this.opts.core.getLease(ANCHOR_LEASE)?.holderPodId;
  }

  isAnchor(): boolean {
    return (this.anchorPodId() ?? this.electAnchor()) === this.opts.core.podId;
  }

  /* --------------------------- browser directory -------------------------- */

  browserPeers(): BrowserPeer[] {
    return this.opts.core
      .listPods()
      .pods.filter((p) => p.id !== this.opts.core.podId && p.status !== "offline" && p.capabilities.browsers.length > 0)
      .map((p) => ({ podId: p.id, baseUrl: p.baseUrl, browsers: p.capabilities.browsers }));
  }

  /* ------------------------------ tailscale ------------------------------- */

  async discoverTailscale(): Promise<string[]> {
    const bin = Bun.which("tailscale");
    if (!bin) return [];
    try {
      const proc = Bun.spawn([bin, "status", "--json"], { stdout: "pipe", stderr: "ignore" });
      const timer = setTimeout(() => proc.kill(), 5000);
      const text = await new Response(proc.stdout as ReadableStream).text();
      clearTimeout(timer);
      if ((await proc.exited) !== 0) return [];
      const status = JSON.parse(text) as {
        Self?: { TailscaleIPs?: string[] };
        Peer?: Record<string, { TailscaleIPs?: string[]; Online?: boolean; HostName?: string; Tags?: string[] }>;
      };
      this.tailscaleIp = status.Self?.TailscaleIPs?.find((ip) => ip.includes(".")) ?? status.Self?.TailscaleIPs?.[0];
      const found: string[] = [];
      for (const peer of Object.values(status.Peer ?? {})) {
        if (!peer.Online || !peer.Tags?.includes("tag:helm")) continue;
        const ip = peer.TailscaleIPs?.find((x) => x.includes("."));
        if (!ip) continue;
        const url = `http://${ip}:${this.opts.port}`;
        found.push(url);
      }
      // Only keep tailnet peers that actually answer as helmd.
      await Promise.all(
        found.map(async (url) => {
          if (this.peers.has(url)) return;
          try {
            const res = await this.fetchImpl(`${url}/health`, { signal: AbortSignal.timeout(1500) });
            const body = (await res.json()) as { service?: string };
            if (res.ok && body.service === "helmd") this.addPeer(url, "tailscale");
          } catch {
            // not a helmd pod
          }
        }),
      );
      return found;
    } catch {
      return [];
    }
  }
}
