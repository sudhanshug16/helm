import { normalizePodUrl, PairExchangeResult, parsePhonePairInput } from "@helm/protocol";
import { httpUrl, localConnectHost, resolveConfig, storeMeshToken, type DaemonConfigInput } from "../config";
import { MeshPeerStore } from "./peer-store";

export const JOIN_USAGE = `Usage: helmd join <helm-pair:...|helm://pair?...|http://host:4242> [--token <meshToken>] [--data-dir DIR] [--port N]

Pairs this computer with another computer using a one-time pairing code from
Settings › Computers › Add a computer (works once, for 10 minutes).
With a running local helmd the pairing happens live (mesh.add_peer: exchange the
one-time ticket, adopt the mesh token, heartbeat, two-way sync). Otherwise the
ticket is exchanged now and the peer + mesh token are saved to
<data>/mesh-peers.json and <data>/credentials.json for the next start.`;

export interface JoinResult {
  mode: "live" | "offline";
  peerUrl: string;
  meshTokenChanged: boolean;
  podName?: string;
  syncedOps?: { pulled: number; pushed: number };
}

/**
 * `helmd join`: call the local daemon's `mesh.add_peer` when one is running on
 * the configured port, else exchange the one-time ticket and write the pairing
 * to disk for the next start.
 */
export async function runJoin(
  target: string,
  opts: { token?: string; config?: DaemonConfigInput; env?: Record<string, string | undefined>; fetch?: typeof fetch } = {},
): Promise<JoinResult> {
  const pair = parsePhonePairInput(target);
  const peerUrl = normalizePodUrl(pair?.url ?? target);
  const cfg = resolveConfig(opts.config, opts.env ?? process.env);
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const local = httpUrl(localConnectHost(cfg.host), cfg.port);

  let response: Response | undefined;
  try {
    const params = pair
      ? { pairCode: target.trim() }
      : { url: peerUrl, ...(opts.token ? { meshToken: opts.token } : {}) };
    response = await doFetch(`${local}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.ownerToken}` },
      body: JSON.stringify({ id: `join-${Date.now()}`, method: "mesh.add_peer", params }),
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

  let meshToken = opts.token;
  let podName = pair?.podName;
  if (pair) {
    const res = await doFetch(`${peerUrl}/api/pair/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket: pair.ticket, deviceName: cfg.podName, kind: "computer" }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
    if (!res.ok) {
      throw new Error(body?.error || `The other computer refused this pairing code (HTTP ${res.status}).`);
    }
    const exchanged = PairExchangeResult.parse(body);
    if (!exchanged.meshToken) {
      throw new Error("The other computer did not return computer pairing access. Use a code from Add a computer.");
    }
    meshToken = exchanged.meshToken;
    podName = exchanged.podName || podName;
  }

  const current = cfg.meshToken;
  const meshTokenChanged = !!meshToken && meshToken !== current;
  if (meshToken && meshTokenChanged) storeMeshToken(cfg.dataDir, meshToken);
  MeshPeerStore.forDataDir(cfg.dataDir).upsert({ url: peerUrl, source: "manual", ...(podName ? { podName } : {}) });
  return { mode: "offline", peerUrl, meshTokenChanged, ...(podName ? { podName } : {}) };
}
