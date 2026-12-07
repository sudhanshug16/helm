import { ANCHOR_LEASE, type HelmCore, type SyncCursor } from "@helm/core";
import { PodCapabilities, type BrowserCapability, type OpLogEntry, type PodNode, type PodStatus } from "@helm/protocol";
import { arch, platform } from "node:os";
import { z } from "zod";
import type { BrowserPeer, BrowserPeerDirectory } from "../browser/router";
import { hmacSha256Hex, safeEqual } from "../util/crypto";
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

export type PeerSource = "config" | "manual" | "tailscale" | "heartbeat";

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
}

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

/** First IPv4 from `tailscale ip -4`, or undefined when Tailscale is absent / stopped. */
export async function detectTailscaleIpv4(timeoutMs = 3000): Promise<string | undefined> {
  const bin = Bun.which("tailscale");
  if (!bin) return undefined;
  try {
    const proc = Bun.spawn([bin, "ip", "-4"], { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const text = await new Response(proc.stdout as ReadableStream).text();
    clearTimeout(timer);
    if ((await proc.exited) !== 0) return undefined;
    return text
      .split(/\s+/)
      .map((l) => l.trim())
      .find((l) => /^\d{1,3}(\.\d{1,3}){3}$/.test(l));
  } catch {
    return undefined;
  }
}

export interface SyncStats {
  pulled: number;
  pushed: number;
}

export function localOs(): PodCapabilities["os"] {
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
 * (`GET /api/mesh/ops`), pushes ops the peer lacks (`POST /api/mesh/ops`),
 * and re-elects the anchor: the current holder while it stays online, else the
 * lowest online pod id — so a dead anchor fails over within one lease TTL.
 * Every mesh body is HMAC-signed with the shared mesh token.
 */
export class SyncManager implements BrowserPeerDirectory {
  private readonly peers = new Map<string, PeerState>();
  private timer?: ReturnType<typeof setInterval>;
  private discoverTimer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private tailscaleIp?: string;

  constructor(
    private readonly opts: {
      core: HelmCore;
      selfUrl: () => string;
      podName: string;
      version: string;
      /** Read on every call so a live mesh-token change (joining another mesh) takes effect immediately. */
      meshToken: () => string;
      peers: string[] | { url: string; source: PeerSource; podId?: string; podName?: string }[];
      tailscale: boolean;
      port: number;
      intervalMs: number;
      browserCapabilities: () => BrowserCapability[];
      logger: Logger;
      fetch?: typeof fetch;
      onPodStatus?: (pod: PodNode) => void;
      /** Persist a peer learned from an authenticated heartbeat. */
      onPeerLearned?: (peer: { url: string; podId: string; podName: string }) => void;
      /** Owner removed this peer: do not re-learn it from heartbeats. */
      isForgotten?: (url: string, podId: string) => boolean;
    },
  ) {
    for (const p of opts.peers) {
      if (typeof p === "string") this.addPeer(p, "config");
      else {
        this.addPeer(p.url, p.source);
        const state = this.peers.get(p.url.replace(/\/$/, ""));
        if (state) {
          state.podId ??= p.podId;
          state.podName ??= p.podName;
        }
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
    return true;
  }

  hasPeer(baseUrl: string): boolean {
    return this.peers.has(baseUrl.replace(/\/$/, ""));
  }

  removePeer(baseUrl: string): void {
    this.peers.delete(baseUrl.replace(/\/$/, ""));
  }

  /** Remove peers by URL and/or pod id; returns removed URLs. */
  removePeers(match: { url?: string; podId?: string }): string[] {
    const url = match.url?.replace(/\/$/, "");
    const removed: string[] = [];
    for (const [key, p] of this.peers) {
      if ((url && key === url) || (match.podId && p.podId === match.podId)) {
        this.peers.delete(key);
        removed.push(key);
      }
    }
    return removed;
  }

  peerStates(): { baseUrl: string; podId?: string; podName?: string; lastOkAt?: string; lastError?: string; failures: number; source: PeerSource }[] {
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
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.discoverTimer);
  }

  /** One full round: self heartbeat, all peers heartbeat + sync, anchor election. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.registerSelf();
      await Promise.all([...this.peers.values()].map((p) => this.syncPeer(p).catch(() => undefined)));
      this.electAnchor();
    } finally {
      this.ticking = false;
    }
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

  async postToPeer(baseUrl: string, path: string, body: unknown, timeoutMs = 15_000): Promise<Response> {
    const text = JSON.stringify(body);
    const res = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}${path}`, {
      method: "POST",
      headers: this.signedHeaders(text),
      body: text,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok && !verifyBody(this.opts.meshToken(), await res.clone().text(), res.headers.get(SIGNATURE_HEADER))) {
      throw new Error("peer response signature invalid");
    }
    return res;
  }

  private async getFromPeer(baseUrl: string, path: string): Promise<unknown> {
    const res = await this.fetchImpl(`${baseUrl}${path}`, {
      headers: { [MESH_TOKEN_HEADER]: this.opts.meshToken() },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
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
      throw new MeshPeerError(`Can't reach a Helm pod at ${peer.baseUrl} (${why}). Check the address, that helmd listens on a reachable interface (e.g. --host 0.0.0.0), and Tailscale.`, "unreachable");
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

  private async syncPeer(peer: PeerState): Promise<SyncStats> {
    try {
      const remote = await this.heartbeatPeer(peer);
      this.acceptHeartbeat(remote, peer.source === "heartbeat" ? "peer-reply" : peer.source);
      peer.podId = remote.pod.id;
      peer.podName = remote.pod.name;
      peer.cursor = remote.cursor;

      // Pull what we are missing, page by page.
      let pulled = 0;
      for (let page = 0; page < 100; page++) {
        const cursor = encodeURIComponent(JSON.stringify(this.opts.core.getSyncCursor()));
        const body = (await this.getFromPeer(peer.baseUrl, `/api/mesh/ops?cursors=${cursor}`)) as { ops: OpLogEntry[]; more: boolean };
        if (!body.ops.length) break;
        const r = this.opts.core.applyRemoteOps(body.ops);
        pulled += body.ops.length;
        if (!body.more || !r) break;
      }

      // Push what the peer is missing.
      let pushed = 0;
      for (let page = 0; page < 100; page++) {
        const ops = this.opts.core.exportOpsSince(peer.cursor, 2000);
        if (!ops.length) break;
        const res = await this.postToPeer(peer.baseUrl, "/api/mesh/ops", { ops });
        const text = await res.text();
        if (!res.ok) throw new Error(`push HTTP ${res.status}: ${text.slice(0, 200)}`);
        const ack = JSON.parse(text) as { cursor: SyncCursor };
        pushed += ops.length;
        const before = JSON.stringify(peer.cursor);
        peer.cursor = ack.cursor;
        if (ops.length < 2000 || JSON.stringify(ack.cursor) === before) break;
      }
      peer.lastOkAt = Date.now();
      peer.failures = 0;
      peer.lastError = undefined;
      return { pulled, pushed };
    } catch (e) {
      peer.failures++;
      peer.lastError = errorMessage(e);
      if (peer.failures === 1 || peer.failures % 20 === 0) this.opts.logger.warn("mesh sync failed", { peer: peer.baseUrl, error: peer.lastError });
      throw e;
    }
  }

  /** Heartbeat + pull + push with one peer now (`mesh.add_peer`). Throws `MeshPeerError` on failure. */
  async syncPeerNow(baseUrl: string): Promise<SyncStats & { podId?: string; podName?: string }> {
    const peer = this.peers.get(baseUrl.replace(/\/$/, ""));
    if (!peer) throw new MeshPeerError(`${baseUrl} is not a peer of this pod.`, "protocol");
    this.registerSelf();
    const stats = await this.syncPeer(peer);
    this.electAnchor();
    return { ...stats, podId: peer.podId, podName: peer.podName };
  }

  /** Sync with every peer now (tests / `mesh.sync` RPC). */
  async syncNow(): Promise<Record<string, SyncStats | { error: string }>> {
    this.registerSelf();
    const out: Record<string, SyncStats | { error: string }> = {};
    await Promise.all(
      [...this.peers.values()].map(async (p) => {
        try {
          out[p.baseUrl] = await this.syncPeer(p);
        } catch (e) {
          out[p.baseUrl] = { error: errorMessage(e) };
        }
      }),
    );
    this.electAnchor();
    return out;
  }

  /* ------------------------------- inbound -------------------------------- */

  /**
   * Handle a peer's heartbeat: register it, learn its URL (two-way pairing:
   * a pod that heartbeats us becomes our peer too), reply with our info +
   * cursor. `source` is "heartbeat" for inbound requests; replies to our own
   * heartbeats register the pod without re-adding peers.
   */
  acceptHeartbeat(body: HeartbeatBody, source: PeerSource | "peer-reply" = "heartbeat", meta: { remoteIp?: string } = {}): HeartbeatBody {
    const pod = this.opts.core.registerPod({
      id: body.pod.id as PodNode["id"],
      name: body.pod.name,
      baseUrl: body.pod.baseUrl,
      tailscaleIp: body.pod.tailscaleIp,
      capabilities: body.pod.capabilities,
      version: body.pod.version,
      status: body.pod.status,
    });
    this.opts.onPodStatus?.(pod);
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

  exportOps(cursor: SyncCursor, limit = 2000): { podId: string; ops: OpLogEntry[]; more: boolean; cursor: SyncCursor } {
    const ops = this.opts.core.exportOpsSince(cursor, limit);
    return { podId: this.opts.core.podId, ops, more: ops.length >= limit, cursor: this.opts.core.getSyncCursor() };
  }

  importOps(ops: unknown[]): { applied: unknown; cursor: SyncCursor } {
    const applied = this.opts.core.applyRemoteOps(ops);
    return { applied, cursor: this.opts.core.getSyncCursor() };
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
      return desired;
    }
    if (current) core.releaseLease(ANCHOR_LEASE, current.holderPodId, current.fenceToken);
    const r = core.acquireLease(ANCHOR_LEASE, desired, ttl);
    if (r.ok && current) this.opts.logger.info("anchor changed", { from: current.holderPodId, to: desired, fence: r.lease.fenceToken });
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
