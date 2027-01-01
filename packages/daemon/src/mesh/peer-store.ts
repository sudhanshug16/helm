import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateJson } from "../config";

export const MESH_PEERS_FILE = "mesh-peers.json";

const StoredPeer = z.object({
  url: z.string(),
  source: z.enum(["manual", "heartbeat", "hub"]).default("manual"),
  podId: z.string().optional(),
  podName: z.string().optional(),
  addedAt: z.string().optional(),
});
export type StoredPeer = z.infer<typeof StoredPeer>;

const Forgotten = z.object({ url: z.string().optional(), podId: z.string().optional(), at: z.string().optional() });
type Forgotten = z.infer<typeof Forgotten>;

const PeerFile = z.object({
  version: z.literal(1).default(1),
  peers: z.array(StoredPeer).default([]),
  /** Peers the owner removed: heartbeats from them do not re-add them until they are added again explicitly. */
  forgotten: z.array(Forgotten).default([]),
});
type PeerFile = z.infer<typeof PeerFile>;

const trim = (url: string) => url.replace(/\/$/, "");

/**
 * `<dataDir>/mesh-peers.json` (0600): peers added live (UI / `helmd join`) or
 * learned from authenticated heartbeats, merged with `HELM_PEERS` at startup
 * so pairing survives restarts.
 */
export class MeshPeerStore {
  private data: PeerFile;

  constructor(readonly file: string) {
    this.data = MeshPeerStore.read(file);
  }

  static forDataDir(dataDir: string): MeshPeerStore {
    return new MeshPeerStore(join(dataDir, MESH_PEERS_FILE));
  }

  static read(file: string): PeerFile {
    try {
      return PeerFile.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      return { version: 1, peers: [], forgotten: [] };
    }
  }

  peers(): StoredPeer[] {
    return this.data.peers.map((p) => ({ ...p }));
  }

  /** Add or refresh a peer. An explicit (manual) add clears any earlier removal. */
  upsert(peer: StoredPeer): void {
    const url = trim(peer.url);
    if (peer.source === "manual") {
      this.data.forgotten = this.data.forgotten.filter((f) => f.url !== url && !(peer.podId && f.podId === peer.podId));
    }
    const existing = this.data.peers.find((p) => p.url === url);
    if (existing) {
      if (peer.source === "manual") existing.source = "manual";
      else if (peer.source === "hub" && existing.source === "heartbeat") existing.source = "hub";
      if (peer.podId) existing.podId = peer.podId;
      if (peer.podName) existing.podName = peer.podName;
    } else {
      this.data.peers.push({ ...peer, url, addedAt: peer.addedAt ?? new Date().toISOString() });
    }
    this.save();
  }

  /** Remove stale Hub-discovered URLs for `podId` when its advertised IP changes (without forgetting the pod). */
  pruneStaleHubPeerUrls(podId: string, keepUrl: string): string[] {
    const keep = trim(keepUrl);
    const removed: string[] = [];
    this.data.peers = this.data.peers.filter((p) => {
      if (p.source === "hub" && p.podId === podId && p.url !== keep) {
        removed.push(p.url);
        return false;
      }
      return true;
    });
    if (removed.length) this.save();
    return removed;
  }

  /** Remove peers without remembering it: they come back when Helm Hub lists them again. */
  drop(urls: ReadonlySet<string>): void {
    const kept = this.data.peers.filter((p) => !urls.has(p.url));
    if (kept.length === this.data.peers.length) return;
    this.data.peers = kept;
    this.save();
  }

  /** Remove matching peers and remember them as forgotten. Returns removed URLs. */
  remove(match: { url?: string; podId?: string }): string[] {
    const url = match.url ? trim(match.url) : undefined;
    const hit = (p: StoredPeer) => (!!url && p.url === url) || (!!match.podId && p.podId === match.podId);
    const removed = this.data.peers.filter(hit);
    this.data.peers = this.data.peers.filter((p) => !hit(p));
    const at = new Date().toISOString();
    const forget: Forgotten[] = [
      ...(url || match.podId ? [{ ...(url ? { url } : {}), ...(match.podId ? { podId: match.podId } : {}), at }] : []),
      ...removed.map((p) => ({ url: p.url, ...(p.podId ? { podId: p.podId } : {}), at })),
    ];
    this.data.forgotten = [...this.data.forgotten, ...forget].slice(-200);
    this.save();
    return removed.map((p) => p.url);
  }

  isForgotten(url: string, podId?: string): boolean {
    const u = trim(url);
    return this.data.forgotten.some((f) => f.url === u || (!!podId && f.podId === podId));
  }

  private save(): void {
    writePrivateJson(this.file, this.data);
  }
}
