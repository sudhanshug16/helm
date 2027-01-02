import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import {
  DaemonSystemMethods, HelmClientFrame, HelmServerFrame, isHubKey, LARGE_BODY_BYTES, PROTOCOL_VERSION, RpcMethods, RpcResponse,
  newId, parseRpcParams, uploadLimitMs, uploadRequest, type DaemonSystemInput, type DaemonSystemMethod, type DaemonSystemOutput, type HelmStreamEvent,
  type RpcInput, type RpcMethod, type RpcOutput, type SyncCursor, type TaskId,
} from "@helm/protocol";
import { getPhoneDeviceName, getPhoneIdentity } from "./device-name";
import { reconcileArray, sameValue } from "./equality";
import { podRoutes, podSettings, streamUrl, type PodSettings } from "./pod-address";
import { covers, freshest } from "./pod-choice";
import {
  purgeMobileCompanyData,
  remoteSignOutNotice,
  type MobileCompanyPurgeReason,
} from "./company-data";
import { migrateDraftScope, setActiveDraftScope } from "./drafts";
import { localTimezone } from "./timezone";

export { localTimezone };

/** Origin of the pod the owner chose (non-secret). Another one can stand in for it while it is unreachable. */
const ORIGIN_KEY = "helm.pod.origin";
/** Non-secret saved pod metadata (`SavedPod[]` JSON). Tokens never live here. */
export const PODS_LIST_KEY = "helm.pods.list";
/** Persisted pending-purge records so a crash mid-sign-out finishes purging on next launch. */
export const PENDING_PURGE_KEY = "helm.pods.pending_purge";
/** Unread remote sign-out notice shown to the person after a computer signs this phone out. */
export const REMOTE_SIGNOUT_NOTICE_KEY = "helm.pods.remote_signout_notice";
const TOKEN_KEY_PREFIX = "helm.pod.token.";
/** Non-secret auto-failover preference (`"true"` / `"false"`, defaults to on). */
export const AUTO_FAILOVER_KEY = "helm.pods.auto_failover";
const HEALTH_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;
/** Per-pod probe budget while looking for a failover target. */
const FAILOVER_PROBE_TIMEOUT_MS = 4_000;
/** Minimum gap between automatic failover sweeps, so a flapping network never thrashes pods. */
const FAILOVER_COOLDOWN_MS = 15_000;
/** A chosen pod that answers but keeps lacking data the phone has is used again after this long. */
const RETURN_ANYWAY_MS = 2 * 60_000;
/** Minimum gap between automatic mesh peer discoveries for one pod. */
const MESH_SYNC_THROTTLE_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
const MAX_SAVED_PODS = 20;
const MAX_QUEUE = 30;
/** How long to look for a message whose reply was lost, before saying that sending failed. */
const SENT_CHECK_TIMEOUT_MS = 3_000;

export type PodState = "unpaired" | "checking" | "online" | "offline";
export interface PodSnapshot {
  state: PodState;
  revision: number;
  url: string;
  /** Without the uptime, which differs in every reply: see `getUptimeMinutes`. */
  health?: Omit<RpcOutput<"system.health">, "uptimeSec">;
  streaming: boolean;
  error?: string;
  /** Shown when a computer remotely signed this phone out (e.g. `"This phone was signed out. 2 unsent messages were deleted."`). */
  remoteSignOutNotice?: string;
}

/** Non-secret metadata about a paired pod. The token for each pod lives in SecureStore. */
export interface SavedPod {
  url: string;
  name?: string;
  /** Pod id reported by the pod's mesh status (filled in once known). */
  podId?: string;
  /** Shared mesh/account id linking computers that belong to the same person/account. */
  meshId?: string;
  /** Learned automatically from the active pod's mesh instead of added by hand. */
  discoveredViaMesh?: boolean;
  lastLatencyMs?: number;
  lastOkAt?: string;
  lastError?: string;
}

interface PendingPurgeRecord {
  url: string;
  urls: string[];
  meshKey: string;
  reason: "disconnect" | "remote_sign_out";
  unsentCount?: number;
}

/** A computer answers, but does not know this phone (any more), and did not say that it was signed out. */
export const UNKNOWN_PHONE = "The pod rejected this access token";

/** What a 401 says when this phone's key was stopped, by a computer or by the Hub. */
const SIGNED_OUT = new Set(["signed_out", "account_disabled", "account_reset"]);

/** The pod answered and refused the request. Timeouts and network failures are plain errors. */
export class PodRpcError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PodRpcError";
  }
}

type NativeSocket = new (url: string, protocols?: string[], options?: { headers: Record<string, string> }) => WebSocket;
export type PendingTask = {
  id: string;
  /** The pod the task was added for. It is never sent to another one. */
  podUrl: string;
  title: string;
  input: RpcInput<"tasks.create">;
  state: "queued" | "sending" | "failed";
  /** Route the task to an agent (`board.dispatch`) after it is created. */
  dispatch?: boolean;
  /** Set once the task exists on the pod, so a retry only re-dispatches it. */
  taskId?: RpcOutput<"tasks.create">["task"]["id"];
  error?: string;
};

export type QuickAddResult = RpcOutput<"tasks.create"> & {
  dispatched?: DaemonSystemOutput<"board.dispatch">;
  dispatchError?: string;
};

/** Every stream topic a mobile screen or store handles. `mesh` resyncs the chat list after a peer sync; `trigger` refreshes schedules; `hub` delivers sign-out/offboarding events. */
export const STREAM_TOPICS = [
  "task", "breadcrumb", "memory", "thread", "message", "agent", "run", "project",
  "secret_request", "skill", "mesh", "trigger", "hub",
] as const;

const methodTimeouts: Partial<Record<DaemonSystemMethod, number>> = {
  "dictation.transcribe": 65_000,
  "dictation.retry": 65_000,
  "automations.run": 90_000,
  "automations.renderUi": 90_000,
  "automations.runUiAction": 90_000,
  "automations.publish": 90_000,
  "chats.uiAction": 90_000,
  "chats.uis": 30_000,
  "apps.keep": 30_000,
  "apps.page": 45_000,
  "apps.action": 100_000,
  "apps.autoPage": 45_000,
  "apps.check": 45_000,
  "apps.connections": 30_000,
  "apps.recordHistory": 30_000,
  "apps.recordComments": 30_000,
  "apps.catalogue": 30_000,
  "apps.install": 30_000,
  "apps.sharePreview": 30_000,
  "apps.share": 60_000,
  "apps.updateCheck": 45_000,
  "company.setup.status": 30_000,
  "company.setup.sync": 60_000,
  "company.setup.give": 60_000,
  "company.setup.releases": 30_000,
  "company.approvals.list": 30_000,
  "company.approvals.decide": 30_000,
  "mesh.sync": 60_000,
  "mesh.add_peer": 60_000,
  "hub.test": 30_000,
  "hub.syncNow": 30_000,
};

/** Default timeout for a daemon system method (long-running transcription, automations, apps, mesh). */
export function systemMethodTimeout(method: DaemonSystemMethod): number {
  return methodTimeouts[method] ?? 15_000;
}

/** Deterministic 32-bit FNV-1a hash, hex encoded. */
function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** SecureStore key for one pod's token. Android/iOS keys only allow `[A-Za-z0-9._-]`. */
export function podTokenKey(url: string): string {
  const slug = url.replace(/^https?:\/\//i, "").replace(/[^A-Za-z0-9.-]/g, "_").slice(0, 80);
  return `${TOKEN_KEY_PREFIX}${slug}.${fnv1a(url)}`;
}

async function readSecure(key: string): Promise<string | null> {
  if (Platform.OS === "web") return globalThis.sessionStorage?.getItem(key) ?? null;
  return SecureStore.getItemAsync(key);
}

async function writeSecure(key: string, value: string | null) {
  if (Platform.OS === "web") {
    if (value === null) globalThis.sessionStorage?.removeItem(key);
    else globalThis.sessionStorage?.setItem(key, value);
  } else if (value === null) {
    await SecureStore.deleteItemAsync(key);
  } else {
    await SecureStore.setItemAsync(key, value);
  }
}

function sanitizePods(value: unknown): SavedPod[] {
  if (!Array.isArray(value)) return [];
  const pods: SavedPod[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || typeof (entry as SavedPod).url !== "string") continue;
    const raw = entry as Record<string, unknown>;
    const pod: SavedPod = { url: raw.url as string };
    if (typeof raw.name === "string" && raw.name.trim()) pod.name = raw.name.trim().slice(0, 80);
    if (typeof raw.podId === "string" && raw.podId) pod.podId = raw.podId.slice(0, 120);
    if (typeof raw.meshId === "string" && raw.meshId) pod.meshId = raw.meshId.slice(0, 160);
    if (raw.discoveredViaMesh === true) pod.discoveredViaMesh = true;
    if (typeof raw.lastLatencyMs === "number") pod.lastLatencyMs = raw.lastLatencyMs;
    if (typeof raw.lastOkAt === "string") pod.lastOkAt = raw.lastOkAt;
    if (typeof raw.lastError === "string") pod.lastError = raw.lastError;
    if (!pods.some((existing) => existing.url === pod.url)) pods.push(pod);
  }
  return pods.slice(0, MAX_SAVED_PODS);
}

const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

/** A phone can never reach another machine's loopback or wildcard address. */
function loopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || host === "::" ||
    /^127\./.test(host);
}

/**
 * Origin a phone can use to reach a mesh peer: its advertised `baseUrl`, or (when that is loopback-only)
 * its Tailscale IP on the same port. Returns `undefined` when neither is reachable.
 */
export function meshPeerOrigin(baseUrl: string, tailscaleIp?: string): string | undefined {
  let url: URL;
  try { url = new URL(baseUrl); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (!loopbackHost(url.hostname)) return url.origin;
  if (!tailscaleIp) return undefined;
  const ip = tailscaleIp.includes(":") ? `[${tailscaleIp}]` : tailscaleIp;
  return `http://${ip}${url.port ? `:${url.port}` : ""}`;
}

interface MeshCandidate { url: string; podId?: string; name?: string }

export class PodClient {
  private settings?: PodSettings;
  private snapshot: PodSnapshot = { state: "unpaired", revision: 0, url: "", streaming: false };
  private socket?: WebSocket;
  private healthTimer?: ReturnType<typeof setInterval>;
  private helloTimer?: ReturnType<typeof setTimeout>;
  private socketRetry?: ReturnType<typeof setTimeout>;
  private session = new AbortController();
  private enabled = false;
  private healthPending = false;
  private uptimeSec = 0;
  private nextId = 0;
  private cache = new Map<string, unknown>();
  private listeners = new Set<() => void>();
  private stateListeners = new Set<() => void>();
  private events = new Set<(event: HelmStreamEvent) => void>();
  private queue: PendingTask[] = [];
  /** Session whose flush is running. */
  private draining?: AbortSignal;
  private queueListeners = new Set<() => void>();
  private pods: SavedPod[] = [];
  private podListeners = new Set<() => void>();
  /** Serializes pod list writes so concurrent edits never interleave. */
  private podWrites: Promise<unknown> = Promise.resolve();
  /** Single queue serializing everything that mutates saved computers, keys, pending purges, or mesh membership. */
  private podLock: Promise<unknown> = Promise.resolve();
  private autoFailover = true;
  private failoverPending = false;
  private lastFailoverAt = 0;
  /** The pod the owner chose. `settings` differs from it only while another pod stands in. */
  private chosenUrl?: string;
  /** Since when the chosen pod answers again while another one stands in for it. */
  private chosenBackAt?: number;
  /** Requests to the active pod that have no answer yet. */
  private inFlight = 0;
  /** What the phone holds, to tell whether a pod has newer or older data. */
  known: () => Promise<SyncCursor | undefined> = async () => undefined;
  /** Optional host hook to purge every cache/store on this phone (defaults to `purgeMobileCompanyData` for this pod). */
  onPurgeCompanyData?: (reason: MobileCompanyPurgeReason, podUrl?: string, meshKey?: string) => void | Promise<void>;
  /** Optional host hook called when switching between different meshes/accounts (clears in-memory views without deleting the old mesh's isolated stores). */
  onMeshSwitch?: (fromMesh: string, toMesh: string) => void;
  /** Optional host hook called when a pod discovers its shared mesh id (migrates isolated SQLite/outbox entries). */
  onMeshMigrate?: (fromMesh: string, toMesh: string) => void;
  /** Optional host hook called once on `restore()` to stamp pre-upgrade unscoped outbox entries with the last-used mesh. */
  onLegacyUnscopedMesh?: (meshKey: string) => void;
  /** Optional host hook returning how many unsent outbox messages belong to `meshKey`. */
  countUnsentForMesh?: (meshKey: string) => number;
  private activeMesh = "";
  private readonly signingOut = new Set<string>();
  private meshSync?: Promise<number>;
  private lastMeshSyncAt = new Map<string, number>();
  /** `url\0token` combinations that already reported this phone's kind/name during this session. */
  private reportedPhoneIdentity = new Set<string>();
  private lastSeq?: number;
  private streamId?: string;

  getSnapshot = () => this.snapshot;
  /** How long the pod had been up at the last health check. */
  getUptimeMinutes = () => Math.floor(this.uptimeSec / 60);
  getQueued = () => this.queue;
  getSettings = () => this.settings;
  getPods = () => this.pods;
  getAutoFailover = () => this.autoFailover;
  /** Runs after every health check too, even when that left the snapshot as it was. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  /** Runs only when `getSnapshot()` actually changed, never on unchanged 15 s health polls. */
  subscribeState = (listener: () => void) => {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  };
  onEvent = (listener: (event: HelmStreamEvent) => void) => {
    this.events.add(listener);
    return () => { this.events.delete(listener); };
  };
  subscribeQueue = (listener: () => void) => {
    this.queueListeners.add(listener);
    return () => { this.queueListeners.delete(listener); };
  };
  subscribePods = (listener: () => void) => {
    this.podListeners.add(listener);
    return () => { this.podListeners.delete(listener); };
  };

  private update(snapshot: Partial<PodSnapshot>) {
    const next = { ...this.snapshot, ...snapshot };
    // Every screen reads the snapshot: keep the object when nothing in it changed, so they do not re-render.
    const changed = !sameValue(next, this.snapshot);
    if (changed) {
      this.snapshot = next;
      this.stateListeners.forEach((listener) => listener());
    }
    this.listeners.forEach((listener) => listener());
  }

  private setQueue(queue: PendingTask[]) {
    const reconciled = reconcileArray(this.queue, queue, (entry) => entry.id);
    if (reconciled === this.queue) return;
    this.queue = reconciled;
    this.queueListeners.forEach((listener) => listener());
  }

  /** Account/mesh key for `url` (or the active pod). Computers sharing a mesh/Hub account share one key. */
  meshKey = (url?: string): string => {
    if (!url && this.settings && this.activeMesh) return this.activeMesh;
    const target = url ?? this.settings?.url;
    if (!target) return "";
    const saved = this.pods.find((entry) => entry.url === target);
    if (saved?.meshId) return saved.meshId;
    if (/\/pods\/me\/?$/i.test(target)) {
      return `hub:${target.replace(/\/pods\/me\/?$/i, "").toLowerCase()}`;
    }
    return `pod:${target}`;
  };

  /** All saved pods belonging to the same mesh/account as `meshKey`. */
  podsInMesh(meshKey: string): SavedPod[] {
    if (!meshKey) return [];
    return this.pods.filter((entry) => this.meshKey(entry.url) === meshKey);
  }

  /** Clears the remote sign-out notice banner once the person dismisses it. */
  dismissRemoteSignOutNotice() {
    void AsyncStorage.removeItem(REMOTE_SIGNOUT_NOTICE_KEY).catch(() => undefined);
    if (this.snapshot.remoteSignOutNotice !== undefined) {
      this.update({ remoteSignOutNotice: undefined });
    }
  }

  /** Tells every listener about a change this phone made, as if the pod had announced it. */
  emit(event: HelmStreamEvent) {
    if (event.type === "hub.signed_out") {
      // The computer left its company Hub: remove company data only; own chats, drafts, and unsent messages stay.
      void this.triggerCompanyPurge("sign_out", this.settings?.url, this.meshKey(this.settings?.url));
    }
    this.events.forEach((listener) => listener(event));
  }

  /* ---------------------------------------------------------------------- */
  /* Saved pods                                                             */
  /* ---------------------------------------------------------------------- */

  private setPods(pods: SavedPod[]) {
    const reconciled = reconcileArray(this.pods, pods, (entry) => entry.url);
    if (reconciled === this.pods) return;
    this.pods = reconciled;
    this.podListeners.forEach((listener) => listener());
  }

  private persistPods(pods: SavedPod[]) {
    this.setPods(pods);
    const write = this.podWrites.catch(() => undefined).then(() => AsyncStorage.setItem(PODS_LIST_KEY, JSON.stringify(pods)));
    this.podWrites = write;
    return write;
  }

  private async readPods(): Promise<SavedPod[]> {
    const raw = await AsyncStorage.getItem(PODS_LIST_KEY);
    if (!raw) return [];
    try { return sanitizePods(JSON.parse(raw)); } catch { return []; }
  }

  private async readPendingPurges(): Promise<PendingPurgeRecord[]> {
    const raw = await AsyncStorage.getItem(PENDING_PURGE_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is PendingPurgeRecord =>
        Boolean(item && typeof item === "object" && typeof item.url === "string" && typeof item.meshKey === "string"),
      );
    } catch {
      return [];
    }
  }

  private async writePendingPurges(records: PendingPurgeRecord[]): Promise<void> {
    if (records.length === 0) await AsyncStorage.removeItem(PENDING_PURGE_KEY);
    else await AsyncStorage.setItem(PENDING_PURGE_KEY, JSON.stringify(records));
  }

  private async addPendingPurge(record: PendingPurgeRecord): Promise<void> {
    const existing = await this.readPendingPurges();
    const next = [...existing.filter((item) => item.url !== record.url), record];
    await this.writePendingPurges(next);
  }

  private async clearPendingPurge(url: string): Promise<void> {
    const existing = await this.readPendingPurges();
    const next = existing.filter((item) => item.url !== url);
    if (next.length !== existing.length) await this.writePendingPurges(next);
  }

  /** Serializes every operation that changes saved computers, keys, pending purges, or mesh membership. */
  private withPodLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.podLock.catch(() => undefined).then(task);
    this.podLock = run.catch(() => undefined);
    return run;
  }

  /** Completes any sign-out or disconnect that was interrupted before all stores finished purging. */
  private async finishPendingPurgesLocked(onlyUrl?: string): Promise<void> {
    const pending = await this.readPendingPurges();
    const matching = onlyUrl
      ? pending.filter((item) => item.url === onlyUrl || item.urls?.includes(onlyUrl))
      : pending;
    if (!matching.length) return;
    let saved = this.pods.length ? [...this.pods] : await this.readPods();
    const origin = await AsyncStorage.getItem(ORIGIN_KEY);
    let clearOrigin = false;
    for (const item of matching) {
      const urls = item.urls?.length ? item.urls : [item.url];
      for (const u of urls) {
        await writeSecure(podTokenKey(u), null);
        if (origin === u) clearOrigin = true;
      }
      saved = saved.filter((entry) => !urls.includes(entry.url));
      await this.persistPods(saved);
      if (clearOrigin) await AsyncStorage.removeItem(ORIGIN_KEY);
      for (const u of urls) await this.triggerCompanyPurge(item.reason, u, item.meshKey);
      if (item.reason === "remote_sign_out" && !onlyUrl) {
        const notice = remoteSignOutNotice(item.unsentCount ?? 0);
        await AsyncStorage.setItem(REMOTE_SIGNOUT_NOTICE_KEY, notice);
        this.update({ remoteSignOutNotice: notice });
      }
      await this.clearPendingPurge(item.url);
    }
  }

  async restore() {
    const signal = this.session.signal;
    await this.withPodLock(() => this.finishPendingPurgesLocked());
    if (signal.aborted) return;
    const [pods, origin, failover, savedNotice] = await Promise.all([
      this.readPods(), AsyncStorage.getItem(ORIGIN_KEY), AsyncStorage.getItem(AUTO_FAILOVER_KEY),
      AsyncStorage.getItem(REMOTE_SIGNOUT_NOTICE_KEY),
    ]);
    if (signal.aborted) return;
    if (savedNotice && !this.snapshot.remoteSignOutNotice) {
      this.update({ remoteSignOutNotice: savedNotice });
    }
    if (failover === "false" || failover === "true") {
      this.autoFailover = failover === "true";
      this.podListeners.forEach((listener) => listener());
    }
    this.setPods(pods);
    const active = pods.find((pod) => pod.url === origin) ?? (origin ? undefined : pods[0]);
    if (!active) return;
    const token = await readSecure(podTokenKey(active.url));
    if (signal.aborted || !token) return;
    try {
      this.chosenUrl = active.url;
      this.use(podSettings(active.url, token));
      if (origin !== active.url) await AsyncStorage.setItem(ORIGIN_KEY, active.url);
      // One-time assignment at start: pre-upgrade unscoped outbox entries belong to the computer last used.
      this.onLegacyUnscopedMesh?.(this.meshKey(active.url));
    } catch {
      // A stored origin that no longer validates stays listed so the owner can remove it.
    }
  }

  async addPod(value: string, token: string, name?: string, activate = true): Promise<SavedPod> {
    const settings = podSettings(value, token);
    return this.withPodLock(async () => {
      // Finish any interrupted purge that names this address first, so nothing of the new session is deleted later.
      await this.finishPendingPurgesLocked(settings.url);
      const existing = this.pods.find((pod) => pod.url === settings.url);
      if (!existing && this.pods.length >= MAX_SAVED_PODS) throw new Error(`Save up to ${MAX_SAVED_PODS} pods`);
      const trimmed = name?.trim().slice(0, 80);
      const pod: SavedPod = existing
        ? { ...existing, ...(trimmed !== undefined && { name: trimmed || undefined }), lastError: undefined }
        : { url: settings.url, ...(trimmed && { name: trimmed }) };
      await writeSecure(podTokenKey(settings.url), settings.token);
      await this.persistPods(existing ? this.pods.map((entry) => entry.url === pod.url ? pod : entry) : [...this.pods, pod]);
      if (activate) {
        await this.choose(settings.url);
        this.use(settings);
      }
      return pod;
    });
  }

  /** Makes a pod the owner's choice. */
  async selectPod(url: string) {
    if (this.settings?.url !== url) this.use(await this.savedSettings(url));
    await this.choose(url);
  }

  private async savedSettings(url: string): Promise<PodSettings> {
    if (!this.pods.some((entry) => entry.url === url)) throw new Error("That pod is not saved on this device");
    const token = await readSecure(podTokenKey(url));
    if (!token) throw new Error("Re-enter this pod's access token");
    return podSettings(url, token);
  }

  private async choose(url: string) {
    this.chosenUrl = url;
    this.chosenBackAt = undefined;
    await AsyncStorage.setItem(ORIGIN_KEY, url);
  }

  /** Clears in-memory RPC responses cached by this client. */
  clearResponseCache() {
    this.cache.clear();
    this.lastMeshSyncAt.clear();
  }

  private async triggerCompanyPurge(reason: MobileCompanyPurgeReason, podUrl?: string, meshKey?: string) {
    if (this.onPurgeCompanyData) {
      await this.onPurgeCompanyData(reason, podUrl, meshKey);
    } else {
      await purgeMobileCompanyData({ reason, podUrl, ...(meshKey !== undefined ? { meshKey } : {}), pod: this });
    }
  }

  /**
   * Crash-safe removal order (R15-F2d, R16-F3, R16-F6):
   * 1. Persist pending-purge marker first.
   * 2. Delete SecureStore token and remove the pod from `PODS_LIST_KEY` next.
   * 3. Purge the leaving mesh FIRST (before switching, so the next mesh's memory caches are untouched).
   * 4. Switch to another remaining pod (or unpair).
   * 5. Clear the pending-purge marker (or resume automatically on next `restore()`).
   */
  removePod(url: string): Promise<void> {
    return this.withPodLock(() => this.removePodLocked(url));
  }

  private async removePodLocked(url: string) {
    const meshKey = this.meshKey(url);
    // While another computer of the same person stays, so does everything that is theirs.
    const last = !this.pods.some((pod) => pod.url !== url && this.meshKey(pod.url) === meshKey);
    // 1. Pending-purge mark first
    if (last) await this.addPendingPurge({ url, urls: [url], meshKey, reason: "disconnect" });
    // 2. Token and pod list next
    await writeSecure(podTokenKey(url), null);
    const remaining = this.pods.filter((pod) => pod.url !== url);
    await this.persistPods(remaining);
    if (this.queue.some((entry) => entry.podUrl === url)) this.setQueue(this.queue.filter((entry) => entry.podUrl !== url));
    const wasActive = this.settings?.url === url;
    // 3. Purge the leaving mesh FIRST, before switching active pods
    await this.triggerCompanyPurge(last ? "disconnect" : "sign_out", url, meshKey);
    // 4. Switch to another saved pod, or unpair
    if (wasActive) {
      let switched = false;
      for (const next of remaining) {
        try {
          await this.selectPod(next.url);
          switched = true;
          break;
        } catch {
          // Skip pods without a token, or whose stored origin no longer validates.
        }
      }
      if (!switched) {
        this.chosenUrl = undefined;
        await AsyncStorage.removeItem(ORIGIN_KEY);
        this.use(undefined);
      }
    } else if (this.chosenUrl === url && this.settings) {
      await this.choose(this.settings.url);
    }
    // 5. Clear pending-purge mark
    if (last) await this.clearPendingPurge(url);
  }

  /**
   * A computer (or the Hub) said that this phone was signed out. Wipes everything belonging to that mesh
   * (chats, drafts, unsent messages, files, caches, tokens) in crash-safe order without asking, then shows
   * how many unsent messages were deleted. A mesh that still has another key, as after connecting the phone
   * again or when it was paired with each computer by itself, only loses the computers with the old one.
   */
  private async handleRemoteSignOut(url: string, token: string) {
    // Several requests can come back refused at once.
    if (this.signingOut.has(token)) return;
    this.signingOut.add(token);
    try {
      await this.withPodLock(() => this.signOutRemotelyLocked(url, token));
    } finally {
      this.signingOut.delete(token);
    }
  }

  private async signOutRemotelyLocked(url: string, token: string) {
    // Refused with a key that was replaced or removed meanwhile.
    if (await readSecure(podTokenKey(url)) !== token) return;
    const meshKey = this.meshKey(url);
    const mesh = [...new Set([url, ...this.podsInMesh(meshKey).map((entry) => entry.url)])];
    const keys = new Map(await Promise.all(mesh.map(async (u) => [u, await readSecure(podTokenKey(u))] as const)));
    const doomedUrls = mesh.filter((u) => !keys.get(u) || keys.get(u) === token);
    if (doomedUrls.length < mesh.length) {
      for (const u of doomedUrls) await this.removePodLocked(u);
      return;
    }
    const unsentCount = this.countUnsentForMesh?.(meshKey) ?? 0;
    const notice = remoteSignOutNotice(unsentCount);
    // 1. Pending-purge mark first
    await this.addPendingPurge({ url, urls: doomedUrls, meshKey, reason: "remote_sign_out", unsentCount });
    // 2. Tokens and pod list next
    for (const u of doomedUrls) await writeSecure(podTokenKey(u), null);
    const remaining = this.pods.filter((pod) => !doomedUrls.includes(pod.url));
    await this.persistPods(remaining);
    if (this.queue.some((entry) => doomedUrls.includes(entry.podUrl))) {
      this.setQueue(this.queue.filter((entry) => !doomedUrls.includes(entry.podUrl)));
    }
    const wasActive = this.settings ? doomedUrls.includes(this.settings.url) : false;
    // 3. Purge the leaving mesh FIRST, before switching active pods
    for (const u of doomedUrls) await this.triggerCompanyPurge("remote_sign_out", u, meshKey);
    // 4. Switch to another saved pod, or unpair
    if (wasActive) {
      let switched = false;
      for (const next of remaining) {
        try {
          await this.selectPod(next.url);
          switched = true;
          break;
        } catch {
          // Skip pods without a token.
        }
      }
      if (!switched) {
        this.chosenUrl = undefined;
        await AsyncStorage.removeItem(ORIGIN_KEY);
        this.use(undefined);
      }
    } else if (this.chosenUrl && doomedUrls.includes(this.chosenUrl) && this.settings) {
      await this.choose(this.settings.url);
    }
    // 5. Record notice and clear pending-purge mark
    await AsyncStorage.setItem(REMOTE_SIGNOUT_NOTICE_KEY, notice);
    this.update({ remoteSignOutNotice: notice });
    await this.clearPendingPurge(url);
  }

  /** Probes one pod's `system.health` with its stored token, recording latency or the error. */
  private async probePod(pod: SavedPod, timeoutMs: number): Promise<SavedPod> {
    const started = Date.now();
    try {
      const token = await readSecure(podTokenKey(pod.url));
      if (!token) throw new Error("Access token missing");
      const health = RpcMethods["system.health"].output.parse(
        await this.postRpc({ url: pod.url, token }, "system.health", {}, timeoutMs),
      );
      if (!health.ok || health.protocolVersion !== PROTOCOL_VERSION) throw new Error("Pod protocol version differs from this app");
      return { ...pod, lastLatencyMs: Date.now() - started, lastOkAt: new Date().toISOString(), lastError: undefined };
    } catch (error) {
      return { ...pod, lastError: message(error, "Pod unavailable") };
    }
  }

  /** Writes probe results onto the current list, keeping edits that happened while probing (renames, removals). */
  private mergeProbes(results: SavedPod[]): Promise<SavedPod[]> {
    return this.withPodLock(async () => {
      const byUrl = new Map(results.map((pod) => [pod.url, pod]));
      const merged = this.pods.map((pod) => {
        const probed = byUrl.get(pod.url);
        return probed ? { ...pod, lastLatencyMs: probed.lastLatencyMs, lastOkAt: probed.lastOkAt, lastError: probed.lastError } : pod;
      });
      await this.persistPods(merged);
      return merged;
    });
  }

  /** Probes every saved pod's `system.health` in parallel (5s each) and records latency or the error. */
  async probePods(): Promise<SavedPod[]> {
    const results = await Promise.all(this.pods.map((pod) => this.probePod(pod, PROBE_TIMEOUT_MS)));
    return this.mergeProbes(results);
  }

  /* ---------------------------------------------------------------------- */
  /* Mesh discovery + automatic failover                                    */
  /* ---------------------------------------------------------------------- */

  /** Turns automatic failover to the freshest reachable saved pod on or off (persisted, defaults to on). */
  async setAutoFailover(enabled: boolean) {
    this.autoFailover = enabled;
    this.podListeners.forEach((listener) => listener());
    await AsyncStorage.setItem(AUTO_FAILOVER_KEY, enabled ? "true" : "false");
    if (enabled && this.snapshot.state === "offline") void this.failover();
  }

  /**
   * Learns the active pod's mesh (`mesh.status`) and saves every peer the phone can reach,
   * reusing this phone's own revocable access token (stored in SecureStore only; paired device
   * hashes replicate across the solo mesh). Best effort: returns the number of newly saved pods,
   * or `0` when the pod is offline, not meshed, or the call fails.
   */
  syncMeshPeers(): Promise<number> {
    this.meshSync ??= this.discoverMeshPeers().catch(() => 0).finally(() => { this.meshSync = undefined; });
    return this.meshSync;
  }

  /**
   * True when `url` accepts `token` on `system.health` (HTTP 200, valid protocol, matching `podId` if known).
   * Uses `fetchPod` directly so a 401 from another mesh never triggers remote sign-out.
   */
  private async acceptsKey(url: string, token: string, expectedPodId?: string): Promise<boolean> {
    try {
      const response = await this.fetchPod(
        { url, token },
        "/api/rpc",
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ id: "mesh-check", method: "system.health", params: {} }),
        },
        FAILOVER_PROBE_TIMEOUT_MS,
      );
      if (response.status !== 200) return false;
      const payload = await response.json();
      const envelope = RpcResponse.safeParse(payload);
      if (!envelope.success || !envelope.data.ok) return false;
      const health = RpcMethods["system.health"].output.parse(envelope.data.result);
      if (!health.ok || health.protocolVersion !== PROTOCOL_VERSION) return false;
      if (expectedPodId && health.podId !== expectedPodId) return false;
      return true;
    } catch {
      return false;
    }
  }

  private async discoverMeshPeers(): Promise<number> {
    const settings = this.settings;
    if (!settings || this.snapshot.state !== "online") return 0;
    const status = await this.callSystem("mesh.status", {}).catch(() => undefined);
    if (!status || this.settings?.url !== settings.url || this.settings?.token !== settings.token) return 0;

    const peerToken = settings.token.trim();
    const candidates = new Map<string, MeshCandidate>();
    const consider = (baseUrl: string, podId?: string, name?: string, tailscaleIp?: string) => {
      if (podId && podId === status.podId) return;
      const origin = meshPeerOrigin(baseUrl, tailscaleIp);
      if (!origin || origin === settings.url || !peerToken) return;
      try { podSettings(origin, peerToken); } catch { return; }
      const existing = candidates.get(origin);
      candidates.set(origin, { url: origin, podId: podId ?? existing?.podId, name: name ?? existing?.name });
    };
    for (const node of status.pods) consider(node.baseUrl, node.id, node.name, node.tailscaleIp);
    for (const peer of status.peers) consider(peer.baseUrl, peer.podId, peer.podName);

    const claimedPeerIds = new Set<string>([
      status.podId,
      ...status.pods.map((node) => node.id),
      ...status.peers.map((peer) => peer.podId),
      ...[...candidates.values()].map((c) => c.podId),
    ].filter((id): id is string => Boolean(id)));

    // Proof of shared mesh (R16-F1): probe any already-saved peer that has a different key and no conflicting meshId.
    const activeBefore = this.pods.find((pod) => pod.url === settings.url);
    const keyAcceptedByUrl = new Map<string, boolean>();
    const claimedSaved = this.pods.filter((pod) =>
      pod.url !== settings.url && (candidates.has(pod.url) || Boolean(pod.podId && claimedPeerIds.has(pod.podId))),
    );
    for (const pod of claimedSaved) {
      const savedToken = await readSecure(podTokenKey(pod.url));
      if (savedToken === peerToken) {
        keyAcceptedByUrl.set(pod.url, true);
        continue;
      }
      // Never adopt or probe into a saved computer that already belongs to another mesh with its own key.
      if (pod.meshId && pod.meshId !== activeBefore?.meshId) {
        keyAcceptedByUrl.set(pod.url, false);
        continue;
      }
      keyAcceptedByUrl.set(pod.url, await this.acceptsKey(pod.url, peerToken, pod.podId));
    }

    return this.withPodLock(async () => {
      if (this.settings?.url !== settings.url || this.settings?.token !== settings.token) return 0;
      const activePod = this.pods.find((pod) => pod.url === settings.url);
      if (!activePod) return 0;

      // Re-verify saved tokens under the lock so concurrent addPod/removePod cannot slip in between.
      const verifiedSameKey = new Set<string>();
      const verifiedSameMesh = new Set<string>();
      for (const pod of this.pods) {
        if (pod.url === settings.url) continue;
        const claimed = candidates.has(pod.url) || Boolean(pod.podId && claimedPeerIds.has(pod.podId));
        if (!claimed) continue;
        const savedToken = await readSecure(podTokenKey(pod.url));
        if (savedToken === peerToken) {
          verifiedSameKey.add(pod.url);
          verifiedSameMesh.add(pod.url);
          continue;
        }
        if (pod.meshId && pod.meshId !== activePod.meshId) continue;
        if (keyAcceptedByUrl.get(pod.url)) verifiedSameMesh.add(pod.url);
      }

      // Never take over a meshId from a computer belonging to another mesh; only reuse activePod's or a same-key peer's.
      const sameKeyMeshId = this.pods.find((pod) => verifiedSameKey.has(pod.url) && pod.meshId)?.meshId;
      const sharedMeshId = activePod.meshId ?? sameKeyMeshId ?? `mesh:${status.podId}`;

      // Write keys only for freshly discovered computers (or already-same-mesh discovered peers).
      const fresh: MeshCandidate[] = [];
      for (const candidate of candidates.values()) {
        const saved = this.pods.find((pod) => pod.url === candidate.url);
        if (saved) {
          if (saved.discoveredViaMesh && saved.meshId === sharedMeshId && verifiedSameMesh.has(saved.url)) {
            await writeSecure(podTokenKey(candidate.url), peerToken);
          }
          continue;
        }
        const sameMachine = candidate.podId && this.pods.some((pod) => pod.podId === candidate.podId && pod.url !== candidate.url);
        if (sameMachine || this.pods.length + fresh.length >= MAX_SAVED_PODS) continue;
        await writeSecure(podTokenKey(candidate.url), peerToken);
        fresh.push(candidate);
      }

      const prevMeshKeys = new Map<string, string>();
      for (const pod of this.pods) prevMeshKeys.set(pod.url, this.meshKey(pod.url));

      const refreshed = this.pods.map((pod): SavedPod => {
        if (pod.url === settings.url) {
          return {
            ...pod,
            podId: pod.podId ?? status.podId,
            meshId: sharedMeshId,
            name: pod.name ?? (status.podName.trim().slice(0, 80) || undefined),
          };
        }
        if (!verifiedSameMesh.has(pod.url)) return pod;
        const candidate = pod.discoveredViaMesh && pod.meshId === sharedMeshId ? candidates.get(pod.url) : undefined;
        if (candidate) {
          return {
            ...pod,
            meshId: sharedMeshId,
            ...(candidate.podId && { podId: candidate.podId }),
            ...(candidate.name?.trim() && { name: candidate.name.trim().slice(0, 80) }),
          };
        }
        return { ...pod, meshId: sharedMeshId };
      });
      const added = fresh.map((candidate): SavedPod => ({
        url: candidate.url, discoveredViaMesh: true, meshId: sharedMeshId,
        ...(candidate.podId && { podId: candidate.podId }),
        ...(candidate.name?.trim() && { name: candidate.name.trim().slice(0, 80) }),
      }));
      const next = [...refreshed, ...added];
      if (JSON.stringify(next) !== JSON.stringify(this.pods)) await this.persistPods(next);

      const migratedFrom = new Set<string>();
      for (const pod of next) {
        if (pod.meshId !== sharedMeshId) continue;
        const prev = prevMeshKeys.get(pod.url);
        if (prev && prev !== sharedMeshId && !migratedFrom.has(prev)) {
          migratedFrom.add(prev);
          await migrateDraftScope(prev, sharedMeshId);
          this.onMeshMigrate?.(prev, sharedMeshId);
          if (this.activeMesh === prev) {
            this.activeMesh = sharedMeshId;
            setActiveDraftScope(sharedMeshId);
          }
        }
      }
      return added.length;
    });
  }

  /**
   * Tell the Hub (or paired computer) this phone's `kind: "phone"`, recognisable name, and stable `clientId`
   * once per session. Upgrades phones that joined before this change on their next start without overwriting
   * a custom name the person set in Helm.
   */
  private async reportPhoneIdentity(settings: PodSettings): Promise<void> {
    const key = `${settings.url}\0${settings.token}`;
    if (this.reportedPhoneIdentity.has(key)) return;
    this.reportedPhoneIdentity.add(key);
    try {
      const name = getPhoneDeviceName();
      const { clientId, clientProof } = await getPhoneIdentity();
      if (isHubKey(settings.token) && /\/pods\/me\/?$/i.test(settings.url)) {
        const hubBase = settings.url.replace(/\/pods\/me\/?$/i, "");
        await fetch(`${hubBase}/api/me/keys/current`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${settings.token}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({ kind: "phone", label: name, clientId, clientProof, auto: true }),
        });
      } else if (settings.token.startsWith("hp_")) {
        await this.callSystem("mesh.devices.rename", { id: "self", name, clientId, clientProof, auto: true });
      }
    } catch {
      // Best-effort: older Hubs/daemons without the endpoint or transient network errors are harmless.
    }
  }

  /** Runs mesh discovery at most once per minute per pod, after it comes online. */
  private scheduleMeshSync(url: string) {
    const now = Date.now();
    if (now - (this.lastMeshSyncAt.get(url) ?? 0) < MESH_SYNC_THROTTLE_MS) return;
    this.lastMeshSyncAt.set(url, now);
    void this.syncMeshPeers();
  }

  /**
   * When the active pod is offline, probes the other saved pods in parallel and lets the one with the newest data (then
   * the fastest) stand in for it. Cooled down and single-flight so a flaky network never thrashes between pods.
   */
  private async failover() {
    const from = this.settings?.url;
    if (!this.autoFailover || !this.enabled || !from || this.failoverPending || this.snapshot.state !== "offline") return;
    if (Date.now() - this.lastFailoverAt < FAILOVER_COOLDOWN_MS) return;
    const fromMesh = this.meshKey(from);
    const others = this.pods.filter((pod) => pod.url !== from && this.meshKey(pod.url) === fromMesh);
    if (others.length === 0) return;
    this.failoverPending = true;
    this.lastFailoverAt = Date.now();
    try {
      const withTokens = (await Promise.all(others.map(async (pod) => await readSecure(podTokenKey(pod.url)) ? pod : undefined)))
        .filter((pod): pod is SavedPod => Boolean(pod));
      if (withTokens.length === 0) return;
      const results = await Promise.all(withTokens.map((pod) => this.probePod(pod, FAILOVER_PROBE_TIMEOUT_MS)));
      await this.mergeProbes(results);
      // The owner may have switched, or the active pod recovered, while we probed.
      if (!this.autoFailover || !this.enabled || this.settings?.url !== from || this.snapshot.state !== "offline") return;
      const reachable = results.filter((pod) => !pod.lastError && this.pods.some((saved) => saved.url === pod.url));
      const candidates = await Promise.all(reachable.map(async (pod) => ({
        url: pod.url, latencyMs: pod.lastLatencyMs ?? 0, cursor: await this.podCursor(pod.url).catch(() => undefined),
      })));
      const best = freshest(candidates);
      const settings = best && await this.savedSettings(best.url);
      if (!settings || !this.enabled || this.settings?.url !== from || this.snapshot.state !== "offline") return;
      this.chosenBackAt = undefined;
      this.use(settings);
    } catch {
      // Best effort: stay on the current pod and retry after the cooldown.
    } finally {
      this.failoverPending = false;
    }
  }

  private async podCursor(url: string): Promise<SyncCursor> {
    const result = await this.postRpc(await this.savedSettings(url), "mesh.cursor", {}, FAILOVER_PROBE_TIMEOUT_MS);
    return RpcMethods["mesh.cursor"].output.parse(result).cursor;
  }

  /**
   * While another pod stands in for the chosen one: goes back once the chosen pod answers and has everything the phone
   * has, or keeps answering for `RETURN_ANYWAY_MS`. Never while a request is under way, whose answer would be lost.
   */
  private async returnToChosen() {
    const { chosenUrl, settings } = this;
    if (!this.autoFailover || !chosenUrl || !settings || settings.url === chosenUrl || this.failoverPending) return;
    this.failoverPending = true;
    try {
      const chosen = await this.savedSettings(chosenUrl);
      const cursor = await this.podCursor(chosenUrl).catch(() => undefined);
      if (this.settings !== settings || this.chosenUrl !== chosenUrl) return;
      this.chosenBackAt = cursor && (this.chosenBackAt ?? Date.now());
      if (!cursor) return;
      const known = await this.known() ?? {};
      if (this.settings !== settings || this.chosenUrl !== chosenUrl || this.inFlight) return;
      if (!covers(cursor, known) && Date.now() - this.chosenBackAt! < RETURN_ANYWAY_MS) return;
      this.use(chosen);
    } catch {
      // Its token is gone, or its address no longer validates: the other pod stays.
    } finally {
      this.failoverPending = false;
    }
  }

  async forget() {
    const active = this.settings?.url;
    if (active) {
      await this.removePod(active);
      return;
    }
    await AsyncStorage.removeItem(ORIGIN_KEY);
    this.use(undefined);
  }

  /* ---------------------------------------------------------------------- */
  /* Connection lifecycle                                                   */
  /* ---------------------------------------------------------------------- */

  start() {
    if (this.enabled) return;
    this.enabled = true;
    this.healthTimer = setInterval(() => void this.refreshHealth(), HEALTH_INTERVAL_MS);
    void this.refreshHealth();
  }

  stop() {
    this.enabled = false;
    clearInterval(this.healthTimer);
    this.closeStream();
    this.endSession();
  }

  private endSession() {
    this.session.abort();
    this.session = new AbortController();
    this.healthPending = false;
    // An interrupted send may or may not have committed; surface it instead of replaying.
    if (this.queue.some((entry) => entry.state === "sending")) {
      this.setQueue(this.queue.map((entry) => entry.state === "sending"
        ? { ...entry, state: "failed", error: "Interrupted while sending; check the board before retrying" }
        : entry));
    }
  }

  private closeStream() {
    clearTimeout(this.socketRetry);
    clearTimeout(this.helloTimer);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    if (this.snapshot.streaming) this.update({ streaming: false });
  }

  private use(settings: PodSettings | undefined) {
    if (this.settings?.url === settings?.url && this.settings?.token === settings?.token) return;
    const prevMesh = this.activeMesh;
    const nextMesh = settings ? this.meshKey(settings.url) : "";
    this.closeStream();
    this.endSession();
    this.settings = settings;
    this.activeMesh = nextMesh;
    setActiveDraftScope(nextMesh);
    this.cache.clear();
    this.lastSeq = undefined;
    this.streamId = undefined;
    if (prevMesh && nextMesh && prevMesh !== nextMesh) {
      this.onMeshSwitch?.(prevMesh, nextMesh);
    }
    this.update({
      state: settings ? "checking" : "unpaired",
      revision: this.snapshot.revision + 1,
      url: settings?.url ?? "", health: undefined, error: undefined,
    });
    if (this.enabled) void this.refreshHealth();
  }

  async refreshHealth() {
    if (!this.enabled || !this.settings || this.healthPending) return;
    const session = this.session.signal;
    this.healthPending = true;
    try {
      const { uptimeSec, ...health } = await this.rpc("system.health", {});
      if (!health.ok || health.protocolVersion !== PROTOCOL_VERSION) throw new Error("Pod protocol version differs from this app");
      if (session.aborted) return;
      const recovered = this.snapshot.state !== "online";
      this.uptimeSec = uptimeSec;
      const activeUrl = this.settings?.url;
      if (activeUrl && health.podId) {
        const saved = this.pods.find((pod) => pod.url === activeUrl);
        if (saved && !saved.podId) {
          void this.withPodLock(async () => {
            const current = this.pods.find((pod) => pod.url === activeUrl);
            if (!current || current.podId) return;
            await this.persistPods(this.pods.map((pod) => pod.url === activeUrl ? { ...pod, podId: health.podId } : pod));
          });
        }
      }
      this.update({ state: "online", health, error: undefined });
      this.connectStream();
      void this.flushQueue();
      void this.returnToChosen();
      if (recovered && this.settings) {
        this.scheduleMeshSync(this.settings.url);
        void this.reportPhoneIdentity(this.settings);
      }
    } catch (error) {
      if (session.aborted) return;
      this.closeStream();
      this.update({ state: "offline", health: undefined, error: message(error, "Pod unavailable") });
      void this.failover();
    } finally {
      if (!session.aborted) this.healthPending = false;
    }
  }

  private connectStream() {
    const settings = this.settings;
    if (this.socket || !settings || !this.enabled || this.snapshot.state !== "online") return;
    clearTimeout(this.socketRetry);
    const url = streamUrl(settings);
    let socket: WebSocket;
    try {
      socket = Platform.OS === "web"
        ? new WebSocket(url)
        : new (WebSocket as unknown as NativeSocket)(url, undefined, {
            headers: {
              Authorization: `Bearer ${settings.token}`,
              // Android's RN WebSocketModule otherwise injects `Origin: http://<tailscale-ip>:<port>`,
              // which helmd rejects as a non-loopback browser origin (403 Forbidden origin).
              Origin: "",
            },
          });
    } catch {
      this.socketRetry = setTimeout(() => this.connectStream(), 15_000);
      return;
    }
    this.socket = socket;
    this.helloTimer = setTimeout(() => {
      if (this.socket === socket && !this.snapshot.streaming) socket.close();
    }, 8_000);

    socket.onmessage = (event) => {
      if (this.socket !== socket || typeof event.data !== "string" || event.data.length > 4_000_000) return;
      let data: unknown;
      try { data = JSON.parse(event.data); } catch { return; }
      const result = HelmServerFrame.safeParse(data);
      if (!result.success) return;
      const frame = result.data;
      if (frame.kind === "hello") {
        if (frame.protocolVersion !== PROTOCOL_VERSION || frame.podId !== this.snapshot.health?.podId) {
          socket.close();
          return;
        }
        clearTimeout(this.helloTimer);
        if (frame.streamId !== this.streamId) this.lastSeq = undefined;
        this.streamId = frame.streamId;
        // Start from here, so nothing published before the pod reads the subscription is missed.
        this.lastSeq ??= frame.seq;
        socket.send(JSON.stringify(HelmClientFrame.parse({
          kind: "subscribe",
          topics: [...STREAM_TOPICS],
          ...(this.lastSeq !== undefined && { sinceSeq: this.lastSeq }),
        })));
        this.update({ streaming: true });
      } else if (frame.kind === "event" && this.snapshot.streaming) {
        if (frame.event.type !== "message.live" && frame.event.type !== "run.checking" && this.lastSeq !== undefined && frame.seq <= this.lastSeq) return;
        this.lastSeq = frame.seq;
        this.emit(frame.event);
      }
    };
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      if (this.socket !== socket) return;
      clearTimeout(this.helloTimer);
      this.socket = undefined;
      this.update({ streaming: false });
      this.socketRetry = setTimeout(() => this.connectStream(), 10_000);
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Requests                                                               */
  /* ---------------------------------------------------------------------- */

  async request(path: string, options: RequestInit = {}): Promise<Response> {
    const settings = this.settings;
    if (!settings) throw new Error("Pair a pod on the Device tab");
    return this.fetchPod(settings, path, options, DEFAULT_REQUEST_TIMEOUT_MS, this.session.signal);
  }

  /** `timeoutMs` is how long nothing may happen: a large body that is still being sent restarts it. */
  private async fetchPod(settings: PodSettings, path: string, options: RequestInit, timeoutMs: number, session?: AbortSignal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const external = options.signal ?? undefined;
    session?.addEventListener("abort", abort, { once: true });
    external?.addEventListener("abort", abort, { once: true });
    if (session?.aborted || external?.aborted) abort();
    let timer = setTimeout(abort, timeoutMs);
    const moved = () => { clearTimeout(timer); timer = setTimeout(abort, timeoutMs); };
    const size = typeof options.body === "string" ? options.body.length : 0;
    const large = size > LARGE_BODY_BYTES;
    const whole = large ? setTimeout(abort, uploadLimitMs(size, timeoutMs)) : undefined;
    try {
      const headers = new Headers(options.headers);
      headers.set("Authorization", `Bearer ${settings.token}`);
      if (options.body) headers.set("Content-Type", "application/json");
      const url = `${settings.url}${path}`;
      const init = { ...options, headers, signal: controller.signal };
      const response = await (large ? uploadRequest(url, init, moved) : fetch(url, { ...init, redirect: "error" }));
      if (controller.signal.aborted) throw new Error("Pod connection changed");
      return response;
    } catch (error) {
      if (session?.aborted || external?.aborted) throw new Error("Pod request canceled");
      if (controller.signal.aborted) throw new Error("Pod request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
      clearTimeout(whole);
      session?.removeEventListener("abort", abort);
      external?.removeEventListener("abort", abort);
    }
  }

  /** Posts one JSON-RPC envelope and returns the raw (unvalidated) result. */
  private async postRpc(
    settings: PodSettings | undefined, method: string, params: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal?: AbortSignal,
  ): Promise<unknown> {
    if (!settings) throw new Error("Pair a pod on the Device tab");
    const active = settings === this.settings;
    const session = this.session.signal;
    const id = `mobile-${Date.now()}-${++this.nextId}`;
    const post = async () => {
      const response = await this.fetchPod(settings, podRoutes.rpc, {
        method: "POST", body: JSON.stringify({ id, method, params }), signal,
      }, timeoutMs, active ? session : undefined);
      return { response, payload: await response.json().catch(() => undefined) as unknown };
    };
    const { response, payload } = await (active ? this.track(post()) : post());
    if (active && session.aborted) throw new Error("Pod connection changed");
    if (response.status === 401) {
      // Only this wipes. A computer that does not know this phone yet, or any more, answers 401 as well.
      if (SIGNED_OUT.has((payload as { code?: string } | undefined)?.code ?? "")) await this.handleRemoteSignOut(settings.url, settings.token);
      throw new Error(UNKNOWN_PHONE);
    }
    const envelope = RpcResponse.safeParse(payload);
    if (!envelope.success || envelope.data.id !== id) throw new Error(`Unexpected pod RPC reply (HTTP ${response.status})`);
    if (!envelope.data.ok) {
      // `unauthorized` in here is about something the computer asked, such as an app that has to be signed in to.
      if (/account_disabled|hub_signed_out/i.test(envelope.data.error.message)) {
        await this.triggerCompanyPurge("sign_out", settings.url, this.meshKey(settings.url));
      }
      throw new PodRpcError(envelope.data.error.code, envelope.data.error.message);
    }
    if (!response.ok) throw new Error(`Pod RPC failed (HTTP ${response.status})`);
    return envelope.data.result;
  }

  private track<T>(request: Promise<T>): Promise<T> {
    this.inFlight++;
    return request.finally(() => { this.inFlight--; });
  }

  /** Runs a file transfer with the active pod, for which another one never takes over meanwhile. */
  async transfer<T>(task: (settings: PodSettings) => Promise<T>): Promise<T> {
    if (!this.settings) throw new Error("Pair a pod on the Device tab");
    return this.track(task(this.settings));
  }

  async rpc<M extends RpcMethod>(method: M, input: RpcInput<M>): Promise<RpcOutput<M>> {
    const params = parseRpcParams(method, input);
    const result = await this.postRpc(this.settings, method, params);
    const value = RpcMethods[method].output.parse(result) as RpcOutput<M>;
    if (method.endsWith(".list") || method === "threads.messages") {
      const key = JSON.stringify([method, input]);
      const prev = this.cache.get(key);
      if (prev === undefined || !sameValue(prev, value)) this.cache.set(key, value);
    }
    return value;
  }

  /** Owner-facing daemon system methods (`run.dispatch`, `dictation.*`, `secrets.requests.*`, …) over `/api/rpc`. */
  async callSystem<M extends DaemonSystemMethod>(method: M, input: DaemonSystemInput<M>, signal?: AbortSignal): Promise<DaemonSystemOutput<M>> {
    const { input: inputSchema, output } = DaemonSystemMethods[method];
    const params: unknown = inputSchema.parse(input);
    const result = await this.postRpc(this.settings, method, params, systemMethodTimeout(method), signal);
    return output.parse(result) as DaemonSystemOutput<M>;
  }

  /** Typed helpers for unified Apps (`apps.*`) bound to this pod client. */
  appsApi() {
    const call = <M extends DaemonSystemMethod>(m: M, p: DaemonSystemInput<M>, signal?: AbortSignal) => this.callSystem(m, p, signal);
    return {
      list: (params: DaemonSystemInput<"apps.list"> = {}, signal?: AbortSignal) => call("apps.list", params, signal),
      get: (appId: DaemonSystemInput<"apps.get">["appId"], signal?: AbortSignal) => call("apps.get", { appId }, signal),
      create: (input: DaemonSystemInput<"apps.create">, signal?: AbortSignal) => call("apps.create", input, signal),
      edit: (input: DaemonSystemInput<"apps.edit">, signal?: AbortSignal) => call("apps.edit", input, signal),
      saveDoc: (input: DaemonSystemInput<"apps.saveDoc">, signal?: AbortSignal) => call("apps.saveDoc", input, signal),
      delete: (appId: DaemonSystemInput<"apps.delete">["appId"], signal?: AbortSignal) => call("apps.delete", { appId }, signal),
      history: (appId: DaemonSystemInput<"apps.history">["appId"], limit?: number, signal?: AbortSignal) =>
        call("apps.history", limit !== undefined ? { appId, limit } : { appId }, signal),
      version: (appId: DaemonSystemInput<"apps.version">["appId"], versionId: DaemonSystemInput<"apps.version">["versionId"], signal?: AbortSignal) =>
        call("apps.version", { appId, versionId }, signal),
      undo: (appId: DaemonSystemInput<"apps.undo">["appId"], signal?: AbortSignal) => call("apps.undo", { appId }, signal),
      goBack: (input: DaemonSystemInput<"apps.goBack">, signal?: AbortSignal) => call("apps.goBack", input, signal),
      bindSlot: (input: DaemonSystemInput<"apps.bindSlot">, signal?: AbortSignal) => call("apps.bindSlot", input, signal),
      dismissNews: (appId: DaemonSystemInput<"apps.dismissNews">["appId"], signal?: AbortSignal) => call("apps.dismissNews", { appId }, signal),
      dismissNotice: (noticeId: string, signal?: AbortSignal) => call("apps.dismissNotice", { noticeId }, signal),
      keep: (input: DaemonSystemInput<"apps.keep">, signal?: AbortSignal) => call("apps.keep", input, signal),
      page: (input: DaemonSystemInput<"apps.page">, signal?: AbortSignal) => call("apps.page", input, signal),
      action: (input: DaemonSystemInput<"apps.action">, signal?: AbortSignal) => call("apps.action", input, signal),
      autoPage: (input: DaemonSystemInput<"apps.autoPage">, signal?: AbortSignal) => call("apps.autoPage", input, signal),
      promoteAutoPage: (input: DaemonSystemInput<"apps.promoteAutoPage">, signal?: AbortSignal) => call("apps.promoteAutoPage", input, signal),
      check: (input: DaemonSystemInput<"apps.check">, signal?: AbortSignal) => call("apps.check", input, signal),
      connections: (input: DaemonSystemInput<"apps.connections"> = {}, signal?: AbortSignal) => call("apps.connections", input, signal),
      recordHistory: (input: DaemonSystemInput<"apps.recordHistory">, signal?: AbortSignal) => call("apps.recordHistory", input, signal),
      recordComments: (input: DaemonSystemInput<"apps.recordComments">, signal?: AbortSignal) => call("apps.recordComments", input, signal),
      flagIssue: (input: DaemonSystemInput<"apps.flagIssue">, signal?: AbortSignal) => call("apps.flagIssue", input, signal),
      catalogue: (signal?: AbortSignal) => call("apps.catalogue", {}, signal),
      install: (hubAppId: DaemonSystemInput<"apps.install">["hubAppId"], signal?: AbortSignal) => call("apps.install", { hubAppId }, signal),
      sharePreview: (input: DaemonSystemInput<"apps.sharePreview">, signal?: AbortSignal) => call("apps.sharePreview", input, signal),
      share: (input: DaemonSystemInput<"apps.share">, signal?: AbortSignal) => call("apps.share", input, signal),
      updateCheck: (input: DaemonSystemInput<"apps.updateCheck"> = {}, signal?: AbortSignal) => call("apps.updateCheck", input, signal),
      resolveConflict: (input: DaemonSystemInput<"apps.resolveConflict">, signal?: AbortSignal) => call("apps.resolveConflict", input, signal),
    };
  }

  /** Typed helpers for Company Setup & approvals (`company.*`) bound to this pod client. */
  companyApi() {
    const call = <M extends DaemonSystemMethod>(m: M, p: DaemonSystemInput<M>, signal?: AbortSignal) => this.callSystem(m, p, signal);
    return {
      setupStatus: (signal?: AbortSignal) => call("company.setup.status", {}, signal),
      setupSync: (input: DaemonSystemInput<"company.setup.sync"> = {}, signal?: AbortSignal) => call("company.setup.sync", input, signal),
      setupGoBack: (input: DaemonSystemInput<"company.setup.goBack">, signal?: AbortSignal) => call("company.setup.goBack", input, signal),
      setupResolveConflict: (input: DaemonSystemInput<"company.setup.resolveConflict">, signal?: AbortSignal) =>
        call("company.setup.resolveConflict", input, signal),
      setupGive: (input: DaemonSystemInput<"company.setup.give">, signal?: AbortSignal) => call("company.setup.give", input, signal),
      setupReleases: (input: DaemonSystemInput<"company.setup.releases"> = {}, signal?: AbortSignal) => call("company.setup.releases", input, signal),
      approvalsList: (signal?: AbortSignal) => call("company.approvals.list", {}, signal),
      approvalsDecide: (input: DaemonSystemInput<"company.approvals.decide">, signal?: AbortSignal) => call("company.approvals.decide", input, signal),
    };
  }

  /**
   * `threads.send`. When it is unclear whether the message arrived, asks the pod before failing. If the pod
   * does not have it, the failure stands.
   */
  async sendMessage(input: RpcInput<"threads.send">): Promise<RpcOutput<"threads.send">["message"]> {
    const timezone = input.timezone ?? localTimezone();
    const payload: RpcInput<"threads.send"> = { ...input, from: "phone", ...(timezone && { timezone }) };
    try {
      return (await this.rpc("threads.send", payload)).message;
    } catch (error) {
      const { threadId, messageId } = payload;
      if (!messageId || error instanceof PodRpcError) throw error;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const found = await Promise.race([
        this.rpc("threads.message", { threadId, messageId }).catch(() => undefined),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), SENT_CHECK_TIMEOUT_MS); }),
      ]).finally(() => clearTimeout(timer));
      if (!found) throw error;
      return found.message;
    }
  }

  /**
   * `board.dispatch` for a task that was just created. `safe`: the pod kept our task id, so it also knows `requestId`
   * and asking again after a lost reply cannot dispatch twice.
   */
  private async dispatchNew(taskId: TaskId, safe: boolean) {
    const dispatch = () => this.callSystem("board.dispatch", { taskId, requestId: taskId, from: "phone" });
    try {
      return await dispatch();
    } catch (error) {
      if (!safe || error instanceof PodRpcError) throw error;
      return dispatch();
    }
  }

  cached<M extends RpcMethod>(method: M, input: RpcInput<M>): RpcOutput<M> | undefined {
    return this.cache.get(JSON.stringify([method, input])) as RpcOutput<M> | undefined;
  }

  /* ---------------------------------------------------------------------- */
  /* Quick add + offline queue                                              */
  /* ---------------------------------------------------------------------- */

  /**
   * Creates a task now (returns it) or queues it while the pod is unreachable (returns `undefined`).
   * With `dispatch`, the task is also routed to an agent via `board.dispatch` once it exists.
   * Pass the same `input.id` when adding the same draft again after a failure: the pod then keeps one task.
   */
  async quickAdd(input: RpcInput<"tasks.create">, options: { dispatch?: boolean } = {}): Promise<QuickAddResult | undefined> {
    const podUrl = this.settings?.url;
    if (!podUrl) throw new Error("Pair a pod to add a live task");
    const parsed = parseRpcParams("tasks.create", input);
    if (this.snapshot.state === "online") {
      const created = await this.rpc("tasks.create", parsed);
      if (!options.dispatch) return created;
      try {
        const dispatched = await this.dispatchNew(created.task.id, created.task.id === parsed.id);
        return { ...created, dispatched };
      } catch (error) {
        return { ...created, dispatchError: message(error, "Dispatch failed") };
      }
    }
    if (this.queue.filter((entry) => entry.podUrl === podUrl).length >= MAX_QUEUE) throw new Error("The offline task queue is full");
    this.setQueue([...this.queue, {
      id: `task-${++this.nextId}`, podUrl, title: parsed.title, input: { ...parsed, id: parsed.id ?? newId("task") }, state: "queued",
      ...(options.dispatch && { dispatch: true }),
    }]);
    return undefined;
  }

  /** Re-queues failed entries (only re-dispatching ones whose task already exists) and flushes when online. */
  retryFailedQueued() {
    if (!this.queue.some((entry) => entry.state === "failed")) return;
    this.setQueue(this.queue.map((entry) => entry.state === "failed" ? { ...entry, state: "queued", error: undefined } : entry));
    if (this.snapshot.state === "online") void this.flushQueue();
  }

  clearFailedQueued() {
    if (this.queue.some((entry) => entry.state === "failed")) this.setQueue(this.queue.filter((entry) => entry.state !== "failed"));
  }

  private patchQueued(id: string, patch: Partial<PendingTask>) {
    this.setQueue(this.queue.map((pending) => pending.id === id ? { ...pending, ...patch } : pending));
  }

  private async flushQueue() {
    const session = this.session.signal;
    const podUrl = this.settings?.url;
    if (this.draining === session) return;
    this.draining = session;
    try {
      while (!session.aborted && this.snapshot.state === "online") {
        const entry = this.queue.find((candidate) => candidate.podUrl === podUrl && candidate.state === "queued");
        if (!entry) break;
        this.patchQueued(entry.id, { state: "sending", error: undefined });
        let taskId = entry.taskId;
        try {
          if (!taskId) {
            const { task } = await this.rpc("tasks.create", entry.input);
            if (session.aborted) break;
            taskId = task.id;
            // The task exists; a retry must only re-dispatch it.
            this.patchQueued(entry.id, { taskId });
            this.emit({ type: "task.created", task });
          }
          if (entry.dispatch) {
            try {
              await this.dispatchNew(taskId, taskId === entry.input.id);
            } catch (error) {
              if (session.aborted) break;
              this.patchQueued(entry.id, { state: "failed", error: `Created, but dispatch failed: ${message(error, "unknown error")}` });
              continue;
            }
            if (session.aborted) break;
          }
          this.setQueue(this.queue.filter((pending) => pending.id !== entry.id));
        } catch (error) {
          if (session.aborted) break;
          // An ambiguous write can already be committed. Keep it visible without replaying it: only a pod that knows
          // the task id we chose returns that task on a retry, an older one adds it again.
          this.patchQueued(entry.id, { state: "failed", error: message(error, "Task could not be sent") });
        }
      }
    } finally {
      if (this.draining === session) this.draining = undefined;
    }
  }
}
