import { normalizePodUrl, parseMeshJoinCode } from "@helm/protocol";
import { resolveConfig, storeMeshToken, type DaemonConfigInput } from "../config";
import { MeshPeerStore } from "./peer-store";

export const JOIN_USAGE = `Usage: helmd join <helm-mesh:...|http://host:4242> [--token <meshToken>] [--data-dir DIR] [--port N]

Pairs this pod with another pod's mesh. With a running local helmd the pairing
happens live (mesh.add_peer: adopt the mesh token, heartbeat, two-way sync).
Otherwise the peer and mesh token are written to <data>/mesh-peers.json and
<data>/credentials.json and take effect on the next start.`;

export interface JoinResult {
  mode: "live" | "offline";
  peerUrl: string;
  meshTokenChanged: boolean;
  podName?: string;
  syncedOps?: { pulled: number; pushed: number };
}

/**
 * `helmd join`: call the local daemon's `mesh.add_peer` when one is running on
 * the configured port, else write the pairing to disk for the next start.
 */
export async function runJoin(
  target: string,
  opts: { token?: string; config?: DaemonConfigInput; env?: Record<string, string | undefined>; fetch?: typeof fetch } = {},
): Promise<JoinResult> {
  const join = target.trim().startsWith("helm-mesh:") ? parseMeshJoinCode(target) : undefined;
  const peerUrl = normalizePodUrl(join?.url ?? target);
  const meshToken = opts.token ?? join?.meshToken;
  const cfg = resolveConfig(opts.config, opts.env ?? process.env);
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const host = cfg.host === "0.0.0.0" || cfg.host === "::" ? "127.0.0.1" : cfg.host;
  const local = `http://${host.includes(":") ? `[${host}]` : host}:${cfg.port}`;

  let response: Response | undefined;
  try {
    response = await doFetch(`${local}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.ownerToken}` },
      body: JSON.stringify({ id: `join-${Date.now()}`, method: "mesh.add_peer", params: { url: peerUrl, ...(meshToken ? { meshToken } : {}) } }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    response = undefined; // no local helmd: fall through to the offline path
  }

  if (response) {
    const body = (await response.json().catch(() => undefined)) as
      | { ok: true; result: { peerUrl: string; meshTokenChanged: boolean; podName?: string; syncedOps: { pulled: number; pushed: number } } }
      | { ok: false; error: { message: string } }
      | undefined;
    if (!body) throw new Error(`helmd at ${local} answered HTTP ${response.status} instead of Helm RPC.`);
    if (!body.ok) throw new Error(body.error.message);
    return { mode: "live", ...body.result };
  }

  const current = cfg.meshToken;
  const meshTokenChanged = !!meshToken && meshToken !== current;
  if (meshTokenChanged) storeMeshToken(cfg.dataDir, meshToken);
  MeshPeerStore.forDataDir(cfg.dataDir).upsert({ url: peerUrl, source: "manual", ...(join?.podName ? { podName: join.podName } : {}) });
  return { mode: "offline", peerUrl, meshTokenChanged, ...(join?.podName ? { podName: join.podName } : {}) };
}
