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

interface PeerState {
  baseUrl: string;
  podId?: string;
  lastOkAt?: number;
  lastError?: string;
  failures: number;
  /** Peer's op-log cursor as of its last heartbeat (what it has from each pod). */
  cursor: SyncCursor;
  source: "config" | "tailscale" | "heartbeat";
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
      meshToken: string;
      peers: string[];
      tailscale: boolean;
      port: number;
      intervalMs: number;
      browserCapabilities: () => BrowserCapability[];
      logger: Logger;
      fetch?: typeof fetch;
      onPodStatus?: (pod: PodNode) => void;
    },
  ) {
    for (const url of opts.peers) this.addPeer(url, "config");
  }

  private get fetchImpl(): typeof fetch {
    return this.opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  get mode(): "standalone" | "mesh" {
    return this.peers.size ? "mesh" : "standalone";
  }

  addPeer(baseUrl: string, source: PeerState["source"] = "config"): void {
    const url = baseUrl.replace(/\/$/, "");
    if (!/^https?:\/\//.test(url) || url === this.opts.selfUrl().replace(/\/$/, "")) return;
    if (!this.peers.has(url)) this.peers.set(url, { baseUrl: url, failures: 0, cursor: {}, source });
  }

  removePeer(baseUrl: string): void {
    this.peers.delete(baseUrl.replace(/\/$/, ""));
  }

  peerStates(): { baseUrl: string; podId?: string; lastOkAt?: string; lastError?: string; failures: number; source: string }[] {
    return [...this.peers.values()].map((p) => ({
      baseUrl: p.baseUrl,
      podId: p.podId,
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
    return {
      "content-type": "application/json",
      [MESH_TOKEN_HEADER]: this.opts.meshToken,
      [SIGNATURE_HEADER]: signBody(this.opts.meshToken, body),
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
    if (res.ok && !verifyBody(this.opts.meshToken, await res.clone().text(), res.headers.get(SIGNATURE_HEADER))) {
      throw new Error("peer response signature invalid");
    }
    return res;
  }

  private async getFromPeer(baseUrl: string, path: string): Promise<unknown> {
    const res = await this.fetchImpl(`${baseUrl}${path}`, {
      headers: { [MESH_TOKEN_HEADER]: this.opts.meshToken },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    if (!verifyBody(this.opts.meshToken, text, res.headers.get(SIGNATURE_HEADER))) throw new Error("peer response signature invalid");
    return JSON.parse(text);
  }

  private async syncPeer(peer: PeerState): Promise<SyncStats> {
    try {
      const hb = await this.postToPeer(peer.baseUrl, "/api/mesh/heartbeat", { pod: this.selfInfo(), cursor: this.opts.core.getSyncCursor() });
      const hbText = await hb.text();
      if (!hb.ok) throw new Error(`heartbeat HTTP ${hb.status}: ${hbText.slice(0, 200)}`);
      const remote = HeartbeatBody.parse(JSON.parse(hbText));
      this.acceptHeartbeat(remote, peer.source === "config" ? "config" : peer.source);
      peer.podId = remote.pod.id;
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

  /** Handle a peer's heartbeat: register it, learn its URL, reply with our info + cursor. */
  acceptHeartbeat(body: HeartbeatBody, source: PeerState["source"] = "heartbeat"): HeartbeatBody {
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
    if (source === "heartbeat") {
      this.addPeer(body.pod.baseUrl, "heartbeat");
      const state = this.peers.get(body.pod.baseUrl.replace(/\/$/, ""));
      if (state) {
        state.podId = body.pod.id;
        state.cursor = body.cursor;
      }
    }
    return { pod: this.selfInfo(), cursor: this.opts.core.getSyncCursor() };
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
