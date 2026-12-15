import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import {
  DaemonSystemMethods, HelmClientFrame, HelmServerFrame, PROTOCOL_VERSION, RpcMethods, RpcRequest, RpcResponse,
  parseRpcParams, type DaemonSystemInput, type DaemonSystemMethod, type DaemonSystemOutput, type HelmStreamEvent,
  type RpcInput, type RpcMethod, type RpcOutput,
} from "@helm/protocol";
import { podRoutes, podSettings, streamUrl, type PodSettings } from "./pod-address";

/** Active pod origin (non-secret). */
const ORIGIN_KEY = "helm.pod.origin";
/** Legacy single-pod secret (`{ url, token }` JSON). Migrated into per-pod token keys on restore. */
const TOKEN_KEY = "helm.pod.secret";
/** Non-secret saved pod metadata (`SavedPod[]` JSON). Tokens never live here. */
export const PODS_LIST_KEY = "helm.pods.list";
const TOKEN_KEY_PREFIX = "helm.pod.token.";
const HEALTH_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
const MAX_SAVED_PODS = 20;
const MAX_QUEUE = 30;

export type PodState = "unpaired" | "checking" | "online" | "offline";
export interface PodSnapshot {
  state: PodState;
  revision: number;
  url: string;
  health?: RpcOutput<"system.health">;
  streaming: boolean;
  error?: string;
}

/** Non-secret metadata about a paired pod. The token for each pod lives in SecureStore. */
export interface SavedPod {
  url: string;
  name?: string;
  lastLatencyMs?: number;
  lastOkAt?: string;
  lastError?: string;
}

type NativeSocket = new (url: string, protocols?: string[], options?: { headers: Record<string, string> }) => WebSocket;
export type PendingTask = {
  id: string;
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

/** Every stream topic the mobile app renders live. */
export const STREAM_TOPICS = [
  "task", "breadcrumb", "habit", "memory", "thread", "message", "agent", "run", "pod", "project",
  "secret_request", "quiet_time", "skill", "decision", "event", "system", "mesh",
] as const;

const methodTimeouts: Partial<Record<DaemonSystemMethod, number>> = {
  "dictation.transcribe": 65_000,
  "dictation.retry": 65_000,
  "automations.run": 90_000,
  "automations.renderUi": 90_000,
  "automations.runUiAction": 90_000,
  "automations.publish": 90_000,
  "studio.live.action": 100_000,
  "studio.live.page": 45_000,
  "studio.metadata": 45_000,
  "studio.publish": 45_000,
  "mesh.sync": 60_000,
  "mesh.add_peer": 60_000,
  "hub.test": 30_000,
  "hub.syncNow": 30_000,
  "hub.template.get": 30_000,
  "hub.template.apply": 30_000,
};

/** Default timeout for a daemon system method (long-running transcription, automations, Studio, mesh). */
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
    if (typeof raw.lastLatencyMs === "number") pod.lastLatencyMs = raw.lastLatencyMs;
    if (typeof raw.lastOkAt === "string") pod.lastOkAt = raw.lastOkAt;
    if (typeof raw.lastError === "string") pod.lastError = raw.lastError;
    if (!pods.some((existing) => existing.url === pod.url)) pods.push(pod);
  }
  return pods.slice(0, MAX_SAVED_PODS);
}

const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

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
  private nextId = 0;
  private cache = new Map<string, unknown>();
  private listeners = new Set<() => void>();
  private events = new Set<(event: HelmStreamEvent) => void>();
  private queue: PendingTask[] = [];
  private queueDraining = false;
  private queueListeners = new Set<() => void>();
  private pods: SavedPod[] = [];
  private podListeners = new Set<() => void>();
  /** Serializes pod list writes so concurrent edits never interleave. */
  private podWrites: Promise<unknown> = Promise.resolve();
  private lastSeq?: number;
  private streamId?: string;

  getSnapshot = () => this.snapshot;
  getQueued = () => this.queue;
  getSettings = () => this.settings;
  getPods = () => this.pods;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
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
    this.snapshot = { ...this.snapshot, ...snapshot };
    this.listeners.forEach((listener) => listener());
  }

  private setQueue(queue: PendingTask[]) {
    this.queue = queue;
    this.queueListeners.forEach((listener) => listener());
  }

  private emit(event: HelmStreamEvent) {
    this.events.forEach((listener) => listener(event));
  }

  /* ---------------------------------------------------------------------- */
  /* Saved pods                                                             */
  /* ---------------------------------------------------------------------- */

  private setPods(pods: SavedPod[]) {
    this.pods = pods;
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

  async restore() {
    const signal = this.session.signal;
    let [pods, origin] = await Promise.all([this.readPods(), AsyncStorage.getItem(ORIGIN_KEY)]);
    if (signal.aborted) return;
    if (pods.length === 0) {
      const migrated = await this.migrateLegacy(origin);
      if (signal.aborted) return;
      if (migrated) pods = [migrated];
    }
    this.setPods(pods);
    const active = pods.find((pod) => pod.url === origin) ?? (origin ? undefined : pods[0]);
    if (!active) return;
    const token = await readSecure(podTokenKey(active.url));
    if (signal.aborted || !token) return;
    try {
      this.use(podSettings(active.url, token));
      if (origin !== active.url) await AsyncStorage.setItem(ORIGIN_KEY, active.url);
    } catch {
      // A stored origin that no longer validates stays listed so the owner can remove it.
    }
  }

  /** Moves the pre-multi-pod `{ url, token }` secret into the per-pod layout. */
  private async migrateLegacy(origin: string | null): Promise<SavedPod | undefined> {
    const raw = await readSecure(TOKEN_KEY);
    if (!origin || !raw) return undefined;
    let secret: Partial<PodSettings>;
    try { secret = JSON.parse(raw) as Partial<PodSettings>; } catch { return undefined; }
    if (secret.url !== origin || typeof secret.token !== "string") return undefined;
    let settings: PodSettings;
    try { settings = podSettings(origin, secret.token); } catch { return undefined; }
    const pod: SavedPod = { url: settings.url };
    await writeSecure(podTokenKey(settings.url), settings.token);
    await AsyncStorage.setItem(PODS_LIST_KEY, JSON.stringify([pod]));
    await writeSecure(TOKEN_KEY, null);
    return pod;
  }

  async addPod(value: string, token: string, name?: string, activate = true): Promise<SavedPod> {
    const settings = podSettings(value, token);
    const existing = this.pods.find((pod) => pod.url === settings.url);
    if (!existing && this.pods.length >= MAX_SAVED_PODS) throw new Error(`Save up to ${MAX_SAVED_PODS} pods`);
    const trimmed = name?.trim().slice(0, 80);
    const pod: SavedPod = existing
      ? { ...existing, ...(trimmed !== undefined && { name: trimmed || undefined }), lastError: undefined }
      : { url: settings.url, ...(trimmed && { name: trimmed }) };
    await writeSecure(podTokenKey(settings.url), settings.token);
    await this.persistPods(existing ? this.pods.map((entry) => entry.url === pod.url ? pod : entry) : [...this.pods, pod]);
    if (activate) {
      await AsyncStorage.setItem(ORIGIN_KEY, settings.url);
      this.use(settings);
    }
    return pod;
  }

  async selectPod(url: string) {
    const pod = this.pods.find((entry) => entry.url === url);
    if (!pod) throw new Error("That pod is not saved on this device");
    if (this.settings?.url === url) return;
    const token = await readSecure(podTokenKey(url));
    if (!token) throw new Error("Re-enter this pod's access token");
    const settings = podSettings(url, token);
    await AsyncStorage.setItem(ORIGIN_KEY, settings.url);
    this.use(settings);
  }

  async removePod(url: string) {
    await writeSecure(podTokenKey(url), null);
    const remaining = this.pods.filter((pod) => pod.url !== url);
    await this.persistPods(remaining);
    if (this.settings?.url !== url) return;
    for (const next of remaining) {
      const token = await readSecure(podTokenKey(next.url));
      if (!token) continue;
      try {
        const settings = podSettings(next.url, token);
        await AsyncStorage.setItem(ORIGIN_KEY, settings.url);
        this.use(settings);
        return;
      } catch {
        // Skip pods whose stored origin no longer validates.
      }
    }
    await AsyncStorage.removeItem(ORIGIN_KEY);
    this.use(undefined);
  }

  async renamePod(url: string, name: string) {
    if (!this.pods.some((pod) => pod.url === url)) throw new Error("That pod is not saved on this device");
    const trimmed = name.trim().slice(0, 80);
    await this.persistPods(this.pods.map((pod) => pod.url === url ? { ...pod, name: trimmed || undefined } : pod));
  }

  /** Probes every saved pod's `system.health` in parallel (5s each) and records latency or the error. */
  async probePods(): Promise<SavedPod[]> {
    const results = await Promise.all(this.pods.map(async (pod): Promise<SavedPod> => {
      const started = Date.now();
      try {
        const token = await readSecure(podTokenKey(pod.url));
        if (!token) throw new Error("Access token missing");
        const health = RpcMethods["system.health"].output.parse(
          await this.postRpc({ url: pod.url, token }, "system.health", {}, { timeoutMs: PROBE_TIMEOUT_MS }),
        );
        if (!health.ok || health.protocolVersion !== PROTOCOL_VERSION) throw new Error("Pod protocol version differs from this app");
        return { ...pod, lastLatencyMs: Date.now() - started, lastOkAt: new Date().toISOString(), lastError: undefined };
      } catch (error) {
        return { ...pod, lastError: message(error, "Pod unavailable") };
      }
    }));
    // Keep edits that happened while probing (renames, removals).
    const byUrl = new Map(results.map((pod) => [pod.url, pod]));
    const merged = this.pods.map((pod) => {
      const probed = byUrl.get(pod.url);
      return probed ? { ...pod, lastLatencyMs: probed.lastLatencyMs, lastOkAt: probed.lastOkAt, lastError: probed.lastError } : pod;
    });
    await this.persistPods(merged);
    return merged;
  }

  async save(value: string, token: string) {
    await this.addPod(value, token, undefined, true);
  }

  async forget() {
    const active = this.settings?.url;
    if (active) {
      await this.removePod(active);
      return;
    }
    await writeSecure(TOKEN_KEY, null);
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
    this.session.abort();
    this.session = new AbortController();
    this.healthPending = false;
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
    this.closeStream();
    this.session.abort();
    this.session = new AbortController();
    this.healthPending = false;
    this.settings = settings;
    this.cache.clear();
    this.lastSeq = undefined;
    this.streamId = undefined;
    this.setQueue([]);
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
      const health = await this.rpc("system.health", {});
      if (!health.ok || health.protocolVersion !== PROTOCOL_VERSION) throw new Error("Pod protocol version differs from this app");
      if (session.aborted) return;
      const recovered = this.snapshot.state !== "online";
      this.update({ state: "online", health, error: undefined });
      this.connectStream();
      if (recovered || this.queue.some((entry) => entry.state === "queued")) void this.flushQueue();
    } catch (error) {
      if (session.aborted) return;
      this.closeStream();
      this.update({ state: "offline", health: undefined, error: message(error, "Pod unavailable") });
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
        : new (WebSocket as unknown as NativeSocket)(url, undefined, { headers: { Authorization: `Bearer ${settings.token}` } });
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
        socket.send(JSON.stringify(HelmClientFrame.parse({
          kind: "subscribe",
          topics: [...STREAM_TOPICS],
          ...(this.lastSeq !== undefined && { sinceSeq: this.lastSeq }),
        })));
        this.update({ streaming: true });
      } else if (frame.kind === "event" && this.snapshot.streaming) {
        if (this.lastSeq !== undefined && frame.seq <= this.lastSeq) return;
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

  async request(path: string, options: RequestInit = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<Response> {
    const settings = this.settings;
    if (!settings) throw new Error("Pair a pod on the Device tab");
    return this.fetchPod(settings, path, options, timeoutMs, this.session.signal);
  }

  private async fetchPod(settings: PodSettings, path: string, options: RequestInit, timeoutMs: number, session?: AbortSignal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const external = options.signal ?? undefined;
    session?.addEventListener("abort", abort, { once: true });
    external?.addEventListener("abort", abort, { once: true });
    if (session?.aborted || external?.aborted) abort();
    const timer = setTimeout(abort, timeoutMs);
    try {
      const headers = new Headers(options.headers);
      headers.set("Authorization", `Bearer ${settings.token}`);
      if (options.body) headers.set("Content-Type", "application/json");
      const response = await fetch(`${settings.url}${path}`, {
        ...options, headers, signal: controller.signal, redirect: "error",
      });
      if (controller.signal.aborted) throw new Error("Pod connection changed");
      return response;
    } catch (error) {
      if (session?.aborted || external?.aborted) throw new Error("Pod request canceled");
      if (controller.signal.aborted) throw new Error("Pod request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
      session?.removeEventListener("abort", abort);
      external?.removeEventListener("abort", abort);
    }
  }

  /** Posts one JSON-RPC envelope and returns the raw (unvalidated) result. */
  private async postRpc(
    settings: PodSettings | undefined, method: string, params: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (!settings) throw new Error("Pair a pod on the Device tab");
    const active = settings === this.settings;
    const session = this.session.signal;
    const id = `mobile-${Date.now()}-${++this.nextId}`;
    const response = await this.fetchPod(settings, podRoutes.rpc, {
      method: "POST", body: JSON.stringify({ id, method, params }), signal: options.signal,
    }, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, active ? session : undefined);
    const payload: unknown = await response.json().catch(() => undefined);
    if (active && session.aborted) throw new Error("Pod connection changed");
    if (response.status === 401) throw new Error("The pod rejected this access token");
    const envelope = RpcResponse.safeParse(payload);
    if (!envelope.success || envelope.data.id !== id) throw new Error(`Unexpected pod RPC reply (HTTP ${response.status})`);
    if (!envelope.data.ok) throw new Error(envelope.data.error.message);
    if (!response.ok) throw new Error(`Pod RPC failed (HTTP ${response.status})`);
    return envelope.data.result;
  }

  async rpc<M extends RpcMethod>(method: M, input: RpcInput<M>): Promise<RpcOutput<M>> {
    const params = parseRpcParams(method, input);
    RpcRequest.shape.method.parse(method);
    const result = await this.postRpc(this.settings, method, params);
    const value = RpcMethods[method].output.parse(result) as RpcOutput<M>;
    if (method.endsWith(".list") || method === "threads.messages") this.cache.set(JSON.stringify([method, input]), value);
    return value;
  }

  /** Owner-facing daemon system methods (`run.dispatch`, `dictation.*`, `secrets.requests.*`, …) over `/api/rpc`. */
  async callSystem<M extends DaemonSystemMethod>(
    method: M, input: DaemonSystemInput<M>, options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<DaemonSystemOutput<M>> {
    const { input: inputSchema, output } = DaemonSystemMethods[method];
    const params: unknown = inputSchema.parse(input);
    const result = await this.postRpc(this.settings, method, params, {
      timeoutMs: options.timeoutMs ?? systemMethodTimeout(method), signal: options.signal,
    });
    return output.parse(result) as DaemonSystemOutput<M>;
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
   */
  async quickAdd(input: RpcInput<"tasks.create">, options: { dispatch?: boolean } = {}): Promise<QuickAddResult | undefined> {
    if (!this.settings) throw new Error("Pair a pod to add a live task");
    const parsed = parseRpcParams("tasks.create", input);
    if (this.snapshot.state === "online") {
      const created = await this.rpc("tasks.create", parsed);
      if (!options.dispatch) return created;
      try {
        const dispatched = await this.callSystem("board.dispatch", { taskId: created.task.id });
        return { ...created, dispatched };
      } catch (error) {
        return { ...created, dispatchError: message(error, "Dispatch failed") };
      }
    }
    if (this.queue.length >= MAX_QUEUE) throw new Error("The offline task queue is full");
    this.setQueue([...this.queue, {
      id: `task-${++this.nextId}`, title: parsed.title, input: parsed, state: "queued",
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

  removeQueued(id: string) {
    const entry = this.queue.find((pending) => pending.id === id);
    if (!entry || entry.state === "sending") return;
    this.setQueue(this.queue.filter((pending) => pending.id !== id));
  }

  clearFailedQueued() {
    if (this.queue.some((entry) => entry.state === "failed")) this.setQueue(this.queue.filter((entry) => entry.state !== "failed"));
  }

  private patchQueued(id: string, patch: Partial<PendingTask>) {
    this.setQueue(this.queue.map((pending) => pending.id === id ? { ...pending, ...patch } : pending));
  }

  private async flushQueue() {
    if (this.queueDraining || !this.queue.some((entry) => entry.state === "queued")) return;
    this.queueDraining = true;
    const session = this.session.signal;
    try {
      while (!session.aborted && this.snapshot.state === "online") {
        const entry = this.queue.find((candidate) => candidate.state === "queued");
        if (!entry) break;
        this.patchQueued(entry.id, { state: "sending", error: undefined });
        let taskId = entry.taskId;
        try {
          if (!taskId) {
            const { task } = await this.rpc("tasks.create", entry.input);
            if (session.aborted) break;
            taskId = task.id;
            this.emit({ type: "task.created", task });
          }
          if (entry.dispatch) {
            try {
              await this.callSystem("board.dispatch", { taskId });
            } catch (error) {
              if (session.aborted) break;
              // The task exists; a retry must only re-dispatch it.
              this.patchQueued(entry.id, { state: "failed", taskId, error: `Created, but dispatch failed: ${message(error, "unknown error")}` });
              continue;
            }
            if (session.aborted) break;
          }
          this.setQueue(this.queue.filter((pending) => pending.id !== entry.id));
        } catch (error) {
          if (session.aborted) break;
          // An ambiguous write can already be committed. Keep it visible without replaying it.
          this.patchQueued(entry.id, { state: "failed", error: message(error, "Task could not be sent") });
        }
      }
    } finally {
      this.queueDraining = false;
      // A send interrupted by backgrounding may or may not have committed; surface it instead of replaying.
      if (session.aborted && this.queue.some((entry) => entry.state === "sending")) {
        this.setQueue(this.queue.map((entry) => entry.state === "sending"
          ? { ...entry, state: "failed", error: "Interrupted while sending; check the board before retrying" }
          : entry));
      }
    }
  }
}
