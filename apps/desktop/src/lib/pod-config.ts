import { NOBODY } from "@helm/protocol";
import { getDesktopBridge } from "./desktop-bridge";
import { normalizeDaemonUrl } from "./helm-client";

/**
 * Shared pod config: `~/.helm/pods.json`, written by helmd (itself, paired
 * peers, the mesh token) and by Helm's app (pods it sees, with their tokens).
 * The app's hidden page reads / writes it through the Electron main process
 * (`electron/pods.ts`); in a browser or tests it falls back to localStorage,
 * which never stores tokens.
 */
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
  meshToken?: string;
  pods: SharedPod[];
}

const STORAGE_KEY = "helm.pods";

export const emptyPodConfig = (): SharedPodConfig => ({ version: 1, pods: [] });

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
  try { return parsePodConfig(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null")); } catch { return emptyPodConfig(); /* storage may be disabled or corrupt */ }
}

export async function loadPodConfig(): Promise<SharedPodConfig> {
  const local = readCachedPodConfig();
  const bridge = getDesktopBridge();
  if (!bridge) return local;
  try {
    const file = parsePodConfig(await bridge.pods.read());
    // The file decides the tokens; localStorage only adds pods it never saw.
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
    return host === "localhost" || host === "helm.localhost" || host === "[::1]" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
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
}

/** Pod id running on this computer, when known (connected via loopback or recorded as a local pod). */
export function localPodId(state: Pick<PodLabelState, "origin" | "connectedPodId" | "podConfig">): string | undefined {
  if (state.connectedPodId && isLoopbackUrl(state.origin)) return state.connectedPodId;
  for (const entry of state.podConfig?.pods ?? []) {
    if (entry.podId && (entry.isLocal || isLoopbackUrl(entry.baseUrl))) return entry.podId;
  }
  return undefined;
}

/** The computer's name where it stands alone, in a list or on a button. */
export function computerName(podId: string, state: PodLabelState): string {
  const { label, isLocal } = podMachineLabel(podId, state)!;
  return isLocal ? "This machine" : label;
}

/** Resolve any `podId` to its quiet machine label (`"this machine"` for the local computer, else pod name). */
export function podMachineLabel(podId: string | undefined, state: PodLabelState): PodMachineLabel | undefined {
  if (!podId || podId === NOBODY) return undefined;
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
