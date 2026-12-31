import { PodCapabilities, PodNode, type PodId, type PodStatus } from "@helm/protocol";
import { badRequest, notFound } from "../util/errors";
import { compact, opt, parseJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface PodRow {
  id: string;
  name: string;
  tailscale_ip: string | null;
  base_url: string;
  capabilities_json: string;
  status: string;
  last_heartbeat_at: string;
  version: string;
  registered_at: string;
}

interface LeaseRow {
  resource_key: string;
  holder_pod_id: string;
  fence_token: number;
  expires_at: string;
  acquired_at: string;
  renewed_at: string;
}

export interface Lease {
  resourceKey: string;
  holderPodId: string;
  /** Strictly increases every time a different holder (or the same holder after expiry) acquires. */
  fenceToken: number;
  expiresAt: string;
  acquiredAt: string;
  renewedAt: string;
}

export type LeaseResult = { ok: true; lease: Lease } | { ok: false; reason: string; holder?: Lease };

/** The lease whose holder is the mesh's sequencing authority and connector owner. */
export const ANCHOR_LEASE = "anchor";

const leaseFromRow = (r: LeaseRow): Lease => ({
  resourceKey: r.resource_key,
  holderPodId: r.holder_pod_id,
  fenceToken: r.fence_token,
  expiresAt: r.expires_at,
  acquiredAt: r.acquired_at,
  renewedAt: r.renewed_at,
});

export interface RegisterPodInput {
  id: PodId;
  name: string;
  baseUrl: string;
  tailscaleIp?: string;
  capabilities: PodCapabilities | Record<string, unknown>;
  version?: string;
  status?: PodStatus;
}

/**
 * Pod registry and fenced leases. Leases are decided by this database (the
 * standalone pod, or the anchor in a mesh): a holder must present its fence
 * token on every renew / release / guarded write, so a pod that lost its
 * lease (partition, GC pause) can never act on stale authority.
 */
export class MeshRepository {
  constructor(
    private readonly ctx: CoreContext,
    private readonly offlineAfterMs = 60_000,
  ) {}

  /* --------------------------------- pods -------------------------------- */

  registerPod(input: RegisterPodInput): PodNode {
    const caps = PodCapabilities.parse(input.capabilities);
    const now = nowOf(this.ctx);
    const node = PodNode.parse({
      id: input.id,
      name: input.name,
      baseUrl: input.baseUrl,
      tailscaleIp: input.tailscaleIp,
      capabilities: caps,
      status: input.status ?? "online",
      isAnchor: false,
      lastHeartbeatAt: now,
      version: input.version ?? "0.0.0",
    });
    this.ctx.db.run(
      `INSERT INTO pods (id, name, tailscale_ip, base_url, capabilities_json, status, last_heartbeat_at, version, registered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, tailscale_ip = excluded.tailscale_ip, base_url = excluded.base_url,
         capabilities_json = excluded.capabilities_json, status = excluded.status,
         last_heartbeat_at = excluded.last_heartbeat_at, version = excluded.version`,
      node.id,
      node.name,
      node.tailscaleIp ?? null,
      node.baseUrl,
      JSON.stringify(node.capabilities),
      node.status,
      node.lastHeartbeatAt,
      node.version,
      now,
    );
    return this.getPod(node.id) as PodNode;
  }

  heartbeat(podId: string, status: PodStatus = "online"): PodNode {
    const res = this.ctx.db.run(
      "UPDATE pods SET last_heartbeat_at = ?, status = ? WHERE id = ?",
      nowOf(this.ctx),
      status,
      podId,
    );
    if (res.changes === 0) throw notFound("pod", podId);
    return this.getPod(podId) as PodNode;
  }

  /** A pod that said it leaves, or that nobody hears any more. Its next heartbeat brings it back. */
  setOffline(id: string): void {
    this.ctx.db.run("UPDATE pods SET status = 'offline' WHERE id = ?", id);
  }

  unregisterPod(id: string): boolean {
    return this.ctx.db.run("DELETE FROM pods WHERE id = ?", id).changes > 0;
  }

  getPod(id: string): PodNode | undefined {
    const r = this.ctx.db.get<PodRow>("SELECT * FROM pods WHERE id = ?", id);
    return r ? this.podFromRow(r) : undefined;
  }

  /** `mesh.pods.list`: stale heartbeats read as `offline`; `isAnchor` reflects the live anchor lease. */
  listPods(): { pods: PodNode[] } {
    return { pods: this.ctx.db.all<PodRow>("SELECT * FROM pods ORDER BY registered_at, id").map((r) => this.podFromRow(r)) };
  }

  private podFromRow(r: PodRow): PodNode {
    const stale = this.ctx.clock().getTime() - Date.parse(r.last_heartbeat_at) > this.offlineAfterMs;
    const anchor = this.getLease(ANCHOR_LEASE);
    return compact({
      id: r.id as PodId,
      name: r.name,
      tailscaleIp: opt(r.tailscale_ip),
      baseUrl: r.base_url,
      capabilities: parseJson<PodCapabilities>(r.capabilities_json, PodCapabilities.parse({ os: "linux", arch: "x64" })),
      status: stale ? "offline" : (r.status as PodStatus),
      isAnchor: !!anchor && anchor.holderPodId === r.id,
      lastHeartbeatAt: r.last_heartbeat_at,
      version: r.version,
    });
  }

  /* -------------------------------- leases ------------------------------- */

  /** Current unexpired lease, if any. */
  getLease(resourceKey: string): Lease | undefined {
    const r = this.ctx.db.get<LeaseRow>("SELECT * FROM leases WHERE resource_key = ?", resourceKey);
    if (!r || r.expires_at <= nowOf(this.ctx)) return undefined;
    return leaseFromRow(r);
  }

  /**
   * Acquire `resourceKey` for `podId`. Succeeds when free, expired, or already
   * held by `podId` (then it is extended with the same fence token). A new
   * holder always gets `previous fence + 1`.
   */
  acquireLease(resourceKey: string, podId: string, ttlMs: number): LeaseResult {
    if (!(ttlMs > 0)) throw badRequest("ttlMs must be positive");
    return this.ctx.db.tx(() => {
      const now = this.ctx.clock();
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      const row = this.ctx.db.get<LeaseRow>("SELECT * FROM leases WHERE resource_key = ?", resourceKey);
      if (row && row.expires_at > nowIso && row.holder_pod_id !== podId) {
        return { ok: false, reason: `held by ${row.holder_pod_id} until ${row.expires_at}`, holder: leaseFromRow(row) };
      }
      if (row && row.expires_at > nowIso && row.holder_pod_id === podId) {
        this.ctx.db.run("UPDATE leases SET expires_at = ?, renewed_at = ? WHERE resource_key = ?", expiresAt, nowIso, resourceKey);
      } else {
        this.ctx.db.run(
          `INSERT INTO leases (resource_key, holder_pod_id, fence_token, expires_at, acquired_at, renewed_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(resource_key) DO UPDATE SET holder_pod_id = excluded.holder_pod_id, fence_token = excluded.fence_token,
             expires_at = excluded.expires_at, acquired_at = excluded.acquired_at, renewed_at = excluded.renewed_at`,
          resourceKey,
          podId,
          (row?.fence_token ?? 0) + 1,
          expiresAt,
          nowIso,
          nowIso,
        );
      }
      return { ok: true, lease: this.getLease(resourceKey) as Lease };
    });
  }

  /** Extend a lease; requires the caller to still hold it with the same fence token. */
  renewLease(resourceKey: string, podId: string, fenceToken: number, ttlMs: number): LeaseResult {
    return this.ctx.db.tx(() => {
      const now = this.ctx.clock();
      const row = this.ctx.db.get<LeaseRow>("SELECT * FROM leases WHERE resource_key = ?", resourceKey);
      const check = this.checkHolder(row, podId, fenceToken, now.toISOString());
      if (check) return check;
      const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      this.ctx.db.run(
        "UPDATE leases SET expires_at = ?, renewed_at = ? WHERE resource_key = ?",
        expiresAt,
        now.toISOString(),
        resourceKey,
      );
      return { ok: true, lease: this.getLease(resourceKey) as Lease };
    });
  }

  /** Release early. The fence token is retained so the next holder still gets a higher one. */
  releaseLease(resourceKey: string, podId: string, fenceToken: number): LeaseResult {
    return this.ctx.db.tx(() => {
      const nowIso = nowOf(this.ctx);
      const row = this.ctx.db.get<LeaseRow>("SELECT * FROM leases WHERE resource_key = ?", resourceKey);
      const check = this.checkHolder(row, podId, fenceToken, nowIso);
      if (check) return check;
      this.ctx.db.run("UPDATE leases SET expires_at = ? WHERE resource_key = ?", nowIso, resourceKey);
      return { ok: true, lease: leaseFromRow({ ...(row as LeaseRow), expires_at: nowIso }) };
    });
  }

  /** Guard for fenced writes: true only for the current, unexpired fence token. */
  checkFence(resourceKey: string, fenceToken: number): boolean {
    const lease = this.getLease(resourceKey);
    return !!lease && lease.fenceToken === fenceToken;
  }

  private checkHolder(row: LeaseRow | undefined, podId: string, fenceToken: number, nowIso: string): LeaseResult | undefined {
    if (!row) return { ok: false, reason: "no such lease" };
    if (row.holder_pod_id !== podId || row.fence_token !== fenceToken) {
      return { ok: false, reason: `stale fence: lease is held by ${row.holder_pod_id} with fence ${row.fence_token}`, holder: leaseFromRow(row) };
    }
    if (row.expires_at <= nowIso) return { ok: false, reason: "lease expired", holder: leaseFromRow(row) };
    return undefined;
  }
}
