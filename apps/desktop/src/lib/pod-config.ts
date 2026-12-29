import { MESH_JOIN_PREFIX, parseMeshJoinCode } from "@helm/protocol";
import { getDesktopBridge } from "./desktop-bridge";
import { DEFAULT_DAEMON, normalizeDaemonUrl, readPodBookmarks } from "./helm-client";

/**
 * Shared pod config: `~/.helm/pods.json`, written by helmd (itself, paired
 * peers, the mesh token) and by Desktop (selection mode, hand-entered pods).
 * In Helm Desktop it is read / written by the Electron main process
 * (`electron/pods.ts`); in a browser or tests it falls back to localStorage,
 * which never stores tokens.
 */
export type PodMode = "auto" | "pinned";

export interface SharedPod {
  podId?: string;
  name: string;
  baseUrl: string;
  token?: string;
  isLocal?: boolean;
  lastSeenAt?: string;
}

export interface SharedPodConfig {
  version: 1;
  mode: PodMode;
  pinnedUrl?: string;
  meshToken?: string;
  pods: SharedPod[];
}

const STORAGE_KEY = "helm.pods";

export const emptyPodConfig = (): SharedPodConfig => ({ version: 1, mode: "auto", pods: [] });

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

function normalized(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try { return normalizeDaemonUrl(url); } catch { return undefined; }
}

/** Lenient parse: unknown fields drop, URLs normalize, duplicates (by URL) merge. */
export function parsePodConfig(raw: unknown): SharedPodConfig {
  const config = emptyPodConfig();
  if (!raw || typeof raw !== "object") return config;
  const input = raw as Record<string, unknown>;
  if (input.mode === "pinned") config.mode = "pinned";
  const pinned = normalized(input.pinnedUrl);
  if (pinned) config.pinnedUrl = pinned;
  const mesh = text(input.meshToken);
  if (mesh) config.meshToken = mesh;
  for (const item of Array.isArray(input.pods) ? input.pods : []) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const baseUrl = normalized(entry.baseUrl);
    if (!baseUrl) continue;
    const pod: SharedPod = { name: text(entry.name) ?? "", baseUrl };
    const podId = text(entry.podId); if (podId) pod.podId = podId;
    const token = text(entry.token); if (token) pod.token = token;
    if (entry.isLocal === true) pod.isLocal = true;
    const seen = text(entry.lastSeenAt); if (seen) pod.lastSeenAt = seen;
    const existing = config.pods.find((other) => other.baseUrl === baseUrl);
    if (existing) Object.assign(existing, { ...pod, name: pod.name || existing.name, token: pod.token ?? existing.token });
    else config.pods.push(pod);
  }
  return config;
}

/** Overlay `extra` onto `base` (base wins on tokens / ids; extra fills gaps and adds pods). */
function overlay(base: SharedPodConfig, extra: SharedPodConfig): SharedPodConfig {
  const pods = base.pods.map((pod) => ({ ...pod }));
  for (const pod of extra.pods) {
    const existing = pods.find((item) => item.baseUrl === pod.baseUrl);
    if (!existing) pods.push({ ...pod });
    else {
      existing.name ||= pod.name;
      existing.podId ??= pod.podId;
      existing.token ??= pod.token;
    }
  }
  return { ...base, pods };
}

/** Synchronous best-effort read (localStorage only). */
export function readCachedPodConfig(): SharedPodConfig {
  let config = emptyPodConfig();
  try { config = parsePodConfig(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null")); } catch { /* storage may be disabled or corrupt */ }
  // Pods bookmarked before the shared config existed.
  for (const bookmark of readPodBookmarks()) {
    if (bookmark.origin === DEFAULT_DAEMON || config.pods.some((pod) => pod.baseUrl === bookmark.origin)) continue;
    config.pods.push({ name: bookmark.name ?? "", baseUrl: bookmark.origin });
  }
  return config;
}

export async function loadPodConfig(): Promise<SharedPodConfig> {
  const local = readCachedPodConfig();
  const bridge = getDesktopBridge();
  if (!bridge) return local;
  try {
    const file = parsePodConfig(await bridge.pods.read());
    // The file decides mode and tokens; localStorage only adds pods it never saw.
    return overlay(file, { ...local, pods: local.pods.map(({ token: _token, ...pod }) => pod) });
  } catch {
    return local;
  }
}

export async function savePodConfig(config: SharedPodConfig): Promise<void> {
  try {
    const { meshToken: _mesh, ...rest } = config;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...rest, pods: rest.pods.map(({ token: _token, ...pod }) => pod) }));
  } catch { /* storage may be disabled */ }
  await getDesktopBridge()?.pods.write(JSON.stringify(config));
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch { return false; }
}

/** Token to present to a pod: none on loopback, else its own saved token, else the shared mesh token. */
export function tokenForPod(config: SharedPodConfig, baseUrl: string): string | undefined {
  if (isLoopbackUrl(baseUrl)) return undefined;
  return config.pods.find((pod) => pod.baseUrl === baseUrl)?.token ?? config.meshToken;
}

/** Add / refresh pods (e.g. from `mesh.pods.list`), keeping tokens and local flags. */
export function mergePodsIntoConfig(
  config: SharedPodConfig,
  pods: { podId?: string; name?: string; baseUrl: string; isLocal?: boolean; lastSeenAt?: string; token?: string }[],
): SharedPodConfig {
  const next = { ...config, pods: config.pods.map((pod) => ({ ...pod })) };
  for (const item of pods) {
    const baseUrl = normalized(item.baseUrl);
    if (!baseUrl) continue;
    const existing = next.pods.find((pod) => pod.baseUrl === baseUrl);
    if (!existing) {
      next.pods.push({
        name: item.name ?? "", baseUrl,
        ...(item.podId && { podId: item.podId }), ...(item.isLocal && { isLocal: true }),
        ...(item.lastSeenAt && { lastSeenAt: item.lastSeenAt }), ...(item.token && { token: item.token }),
      });
      continue;
    }
    if (item.podId) existing.podId = item.podId;
    if (item.name) existing.name = item.name;
    if (item.isLocal) existing.isLocal = true;
    if (item.lastSeenAt) existing.lastSeenAt = item.lastSeenAt;
    if (item.token) existing.token = item.token;
  }
  return next;
}

export function removePodFromConfig(config: SharedPodConfig, baseUrl: string): SharedPodConfig {
  return { ...config, pods: config.pods.filter((pod) => pod.baseUrl !== baseUrl),
    ...(config.pinnedUrl === baseUrl && { mode: "auto" as const, pinnedUrl: undefined }) };
}

/* ------------------------------------------------------------------------ */
/* Probing                                                                  */
/* ------------------------------------------------------------------------ */

export interface PodProbe {
  baseUrl: string;
  ok: boolean;
  podId?: string;
  version?: string;
  latencyMs?: number;
  error?: string;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** `GET /health` (public, no token): RTT, podId and version. */
export async function probePod(baseUrl: string, request: FetchLike = globalThis.fetch.bind(globalThis), timeoutMs = 4000): Promise<PodProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  try {
    const response = await request(`${baseUrl}/health`, { method: "GET", signal: controller.signal, redirect: "error", cache: "no-store" });
    const body = await response.json().catch(() => undefined) as { ok?: unknown; podId?: unknown; version?: unknown } | undefined;
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    if (!response.ok || !body || body.ok !== true || typeof body.podId !== "string") {
      return { baseUrl, ok: false, latencyMs, error: `HTTP ${response.status}` };
    }
    return { baseUrl, ok: true, podId: body.podId, latencyMs, ...(typeof body.version === "string" && { version: body.version }) };
  } catch (error) {
    return { baseUrl, ok: false, error: controller.signal.aborted ? "Timed out" : error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

export function probePods(urls: string[], request?: FetchLike, timeoutMs?: number): Promise<PodProbe[]> {
  return Promise.all([...new Set(urls)].map((url) => probePod(url, request, timeoutMs)));
}

/**
 * Probe in parallel but don't wait out unreachable pods: once one pod answers,
 * give the rest a short grace window (`graceMs`, default 2× that RTT, at
 * least 40ms) to beat it, then resolve with what answered. Late probes still
 * report through `onProbe`.
 */
export function probeUntilFastest(urls: string[], opts: {
  request?: FetchLike; timeoutMs?: number; onProbe?: (probe: PodProbe) => void; graceMs?: (firstLatencyMs: number) => number;
} = {}): Promise<PodProbe[]> {
  const unique = [...new Set(urls)];
  const done: PodProbe[] = [];
  return new Promise((resolve) => {
    if (!unique.length) return resolve([]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve([...done]); } };
    for (const url of unique) {
      void probePod(url, opts.request, opts.timeoutMs).then((probe) => {
        opts.onProbe?.(probe);
        if (settled) return;
        done.push(probe);
        if (done.length === unique.length) return finish();
        if (probe.ok && !timer) {
          const grace = opts.graceMs?.(probe.latencyMs ?? 0) ?? Math.max(40, 2 * (probe.latencyMs ?? 0));
          timer = setTimeout(finish, grace);
        }
      });
    }
  });
}

const rank = (probe: PodProbe) => (isLoopbackUrl(probe.baseUrl) ? 0 : 1);
const byPreference = (a: PodProbe, b: PodProbe) => rank(a) - rank(b) || (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity);

/** Healthy probes, one per pod: the same podId on several URLs keeps loopback first, then the lowest latency. */
export function dedupeProbes(probes: PodProbe[]): PodProbe[] {
  const best = new Map<string, PodProbe>();
  for (const probe of probes) {
    if (!probe.ok) continue;
    const key = probe.podId ?? probe.baseUrl;
    const current = best.get(key);
    if (!current || byPreference(probe, current) < 0) best.set(key, probe);
  }
  return [...best.values()];
}

/** The pod to use: the lowest-latency healthy pod (loopback wins ties, and always wins for its own pod). */
export function selectFastest(probes: PodProbe[]): PodProbe | undefined {
  return dedupeProbes(probes).sort((a, b) => (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity) || rank(a) - rank(b))[0];
}

/** Probe targets: the local pod plus every saved / paired pod. */
export function candidateUrls(config: SharedPodConfig): string[] {
  return [...new Set([DEFAULT_DAEMON, ...config.pods.map((pod) => pod.baseUrl)])];
}

/* ------------------------------------------------------------------------ */
/* Pod list for the UI                                                      */
/* ------------------------------------------------------------------------ */

export interface PodChoice {
  /** podId when known, else the URL. */
  key: string;
  podId?: string;
  name: string;
  /** URL to connect with. */
  baseUrl: string;
  urls: string[];
  isLocal: boolean;
  latencyMs?: number;
  /** undefined: not probed yet. */
  reachable?: boolean;
  hasToken: boolean;
  custom: boolean;
}

export const hostOf = (url: string) => url.replace(/^https?:\/\//, "");

/**
 * One row per pod: entries sharing a podId (the loopback URL and the same
 * machine's Tailscale URL) collapse; the row connects via the active URL,
 * else loopback, else the fastest URL.
 */
export function podChoices(input: {
  config: SharedPodConfig;
  meshPods?: { id: string; name: string; baseUrl: string }[];
  probes?: Record<string, PodProbe>;
  origin?: string;
  connectedPodId?: string;
  includeLocal?: boolean;
}): PodChoice[] {
  const { config, probes = {}, origin, connectedPodId } = input;
  const entries: (SharedPod & { custom: boolean })[] = config.pods.map((pod) => ({ ...pod, custom: !pod.podId && !pod.isLocal }));
  for (const pod of input.meshPods ?? []) {
    const baseUrl = normalized(pod.baseUrl);
    if (baseUrl && !entries.some((entry) => entry.baseUrl === baseUrl)) entries.push({ podId: pod.id, name: pod.name, baseUrl, custom: false });
  }
  if (origin && !entries.some((entry) => entry.baseUrl === origin)) {
    entries.push({ name: "", baseUrl: origin, custom: false, ...(connectedPodId && { podId: connectedPodId }) });
  }
  if (input.includeLocal && !entries.some((entry) => isLoopbackUrl(entry.baseUrl))) {
    entries.unshift({ name: "Local pod", baseUrl: DEFAULT_DAEMON, isLocal: true, custom: false });
  }
  // A probe tells us the podId behind a URL even when the config does not.
  for (const entry of entries) entry.podId ??= probes[entry.baseUrl]?.podId;
  // The connected URL belongs to the connected pod.
  for (const entry of entries) if (origin && entry.baseUrl === origin && connectedPodId) entry.podId = connectedPodId;

  const groups = new Map<string, (SharedPod & { custom: boolean })[]>();
  for (const entry of entries) {
    const key = entry.podId ?? entry.baseUrl;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const meshNames = new Map((input.meshPods ?? []).map((pod) => [pod.id, pod.name]));
  return [...groups.entries()].map(([key, group]) => {
    const urls = group.map((entry) => entry.baseUrl);
    const probed = urls.map((url) => probes[url]).filter((probe): probe is PodProbe => !!probe);
    const healthy = probed.filter((probe) => probe.ok).sort(byPreference);
    const baseUrl = (origin && urls.includes(origin) ? origin : undefined)
      ?? urls.find(isLoopbackUrl) ?? healthy[0]?.baseUrl ?? urls[0]!;
    const isLocal = group.some((entry) => entry.isLocal || isLoopbackUrl(entry.baseUrl));
    const podId = group.find((entry) => entry.podId)?.podId;
    const latencies = healthy.map((probe) => probe.latencyMs ?? Infinity);
    const name = (podId && meshNames.get(podId)) || group.find((entry) => entry.name)?.name || (isLocal ? "Local pod" : hostOf(baseUrl));
    return {
      key, name, baseUrl, urls, isLocal,
      ...(podId && { podId }),
      ...(latencies.length && Number.isFinite(Math.min(...latencies)) && { latencyMs: Math.min(...latencies) }),
      ...(probed.length && { reachable: healthy.length > 0 }),
      hasToken: isLocal || group.some((entry) => !!entry.token) || !!config.meshToken,
      custom: group.every((entry) => entry.custom),
    };
  }).sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name));
}

export const latencyText = (ms?: number) => (ms === undefined ? "" : ms < 1 ? "<1ms" : `${Math.round(ms)}ms`);

/**
 * Accept either a pod URL (`http://100.x:4242`) or a `helm-mesh:...` join code.
 * A join code unpacks the pod URL, mesh token, and optional name in one paste.
 */
export function parsePodTarget(raw: string, explicitToken?: string): { baseUrl: string; token?: string; meshToken?: string; name?: string } {
  const value = raw.trim();
  if (value.startsWith(MESH_JOIN_PREFIX)) {
    const join = parseMeshJoinCode(value);
    const baseUrl = normalizeDaemonUrl(join.url);
    return {
      baseUrl,
      token: explicitToken?.trim() || join.meshToken,
      meshToken: join.meshToken,
      ...(join.podName && { name: join.podName }),
    };
  }
  return {
    baseUrl: normalizeDaemonUrl(value || DEFAULT_DAEMON),
    ...(explicitToken?.trim() && { token: explicitToken.trim() }),
  };
}

/** Active pod's display name: matched by the connected podId, never by falling back to the anchor. */
export function activePodName(state: { pods: { id: string; name: string }[]; connectedPodId?: string; origin: string; podConfig: { pods: { baseUrl: string; podId?: string; name: string }[] } }) {
  const { pods, connectedPodId, origin, podConfig } = state;
  return (connectedPodId && pods.find((item) => item.id === connectedPodId)?.name)
    || (connectedPodId && podConfig.pods.find((item) => item.podId === connectedPodId && item.name)?.name)
    || podConfig.pods.find((item) => item.baseUrl === origin && item.name)?.name
    || "helmd";
}

export interface PodMachineLabel {
  /** `"this machine"` for this computer's local pod, otherwise the pod's display name (or short id). */
  label: string;
  /** Detailed hover text (e.g. `This machine (sudhanshu-mba.local)` or `cloud-pod (pod_01...)`). */
  title: string;
  isLocal: boolean;
}

export interface PodLabelState {
  origin: string;
  connectedPodId?: string;
  pods: readonly { id: string; name: string }[];
  podNames?: Record<string, string>;
  podConfig?: { pods: readonly { baseUrl: string; podId?: string; name?: string; isLocal?: boolean }[] };
  podProbes?: Record<string, { podId?: string } | undefined>;
}

/** Pod id running on this computer, when known (connected via loopback or recorded as a local pod). */
export function localPodId(state: Pick<PodLabelState, "origin" | "connectedPodId" | "podConfig" | "podProbes">): string | undefined {
  if (state.connectedPodId && isLoopbackUrl(state.origin)) return state.connectedPodId;
  for (const entry of state.podConfig?.pods ?? []) {
    if (!entry.isLocal && !isLoopbackUrl(entry.baseUrl)) continue;
    const id = entry.podId ?? state.podProbes?.[entry.baseUrl]?.podId;
    if (id) return id;
  }
  return undefined;
}

/** Resolve any `podId` to its quiet machine label (`"this machine"` for the local computer, else pod name). */
export function podMachineLabel(podId: string | undefined, state: PodLabelState): PodMachineLabel | undefined {
  if (!podId) return undefined;
  const rawName = (
    state.pods.find((item) => item.id === podId)?.name
    ?? state.podNames?.[podId]
    ?? state.podConfig?.pods.find((item) => item.podId === podId && item.name)?.name
  )?.trim();
  const localId = localPodId(state);
  if (localId && podId === localId) {
    return {
      label: "this machine",
      title: rawName ? `This machine (${rawName})` : "This machine",
      isLocal: true,
    };
  }
  const shortId = podId.length > 14 ? `${podId.slice(0, 12)}…` : podId;
  return {
    label: rawName || shortId,
    title: rawName ? `${rawName} (${podId})` : podId,
    isLocal: false,
  };
}
