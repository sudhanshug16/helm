import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import {
  HelmClientFrame, HelmServerFrame, PROTOCOL_VERSION, RpcMethods, RpcRequest, RpcResponse,
  parseRpcParams, type HelmStreamEvent, type RpcInput, type RpcMethod, type RpcOutput,
} from "@helm/protocol";
import { podRoutes, podSettings, streamUrl, type PodSettings } from "./pod-address";

const ORIGIN_KEY = "helm.pod.origin";
const TOKEN_KEY = "helm.pod.secret";
const HEALTH_INTERVAL_MS = 15_000;

export type PodState = "unpaired" | "checking" | "online" | "offline";
export interface PodSnapshot {
  state: PodState;
  revision: number;
  url: string;
  health?: RpcOutput<"system.health">;
  streaming: boolean;
  error?: string;
}

type NativeSocket = new (url: string, protocols?: string[], options?: { headers: Record<string, string> }) => WebSocket;
export type PendingTask = {
  id: string;
  title: string;
  input: RpcInput<"tasks.create">;
  state: "queued" | "sending" | "failed";
};

const eventTopics = ["task", "decision", "memory", "thread", "message", "agent", "run", "pod"] as const;

async function readSecret() {
  if (Platform.OS === "web") return globalThis.sessionStorage?.getItem(TOKEN_KEY) ?? null;
  return SecureStore.getItemAsync(TOKEN_KEY);
}

async function writeSecret(value: string | null) {
  if (Platform.OS === "web") {
    if (value === null) globalThis.sessionStorage?.removeItem(TOKEN_KEY);
    else globalThis.sessionStorage?.setItem(TOKEN_KEY, value);
  } else if (value === null) {
    await SecureStore.deleteItemAsync(TOKEN_KEY);
  } else {
    await SecureStore.setItemAsync(TOKEN_KEY, value);
  }
}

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

  getSnapshot = () => this.snapshot;
  getQueued = () => this.queue;
  getSettings = () => this.settings;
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

  private update(snapshot: Partial<PodSnapshot>) {
    this.snapshot = { ...this.snapshot, ...snapshot };
    this.listeners.forEach((listener) => listener());
  }

  async restore() {
    const signal = this.session.signal;
    const [url, raw] = await Promise.all([AsyncStorage.getItem(ORIGIN_KEY), readSecret()]);
    if (signal.aborted || !url || !raw) return;
    const secret = JSON.parse(raw) as PodSettings;
    if (url === secret.url && typeof secret.token === "string") this.use(podSettings(url, secret.token));
  }

  async save(value: string, token: string) {
    const settings = podSettings(value, token);
    await writeSecret(JSON.stringify(settings));
    await AsyncStorage.setItem(ORIGIN_KEY, settings.url);
    this.use(settings);
  }

  async forget() {
    await writeSecret(null);
    await AsyncStorage.removeItem(ORIGIN_KEY);
    this.use(undefined);
  }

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
    this.queue = [];
    this.queueListeners.forEach((listener) => listener());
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
      this.update({ state: "offline", health: undefined, error: error instanceof Error ? error.message : "Pod unavailable" });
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

    socket.onmessage = (message) => {
      if (this.socket !== socket || typeof message.data !== "string" || message.data.length > 4_000_000) return;
      let data: unknown;
      try { data = JSON.parse(message.data); } catch { return; }
      const result = HelmServerFrame.safeParse(data);
      if (!result.success) return;
      const frame = result.data;
      if (frame.kind === "hello") {
        if (frame.protocolVersion !== PROTOCOL_VERSION || frame.podId !== this.snapshot.health?.podId) {
          socket.close();
          return;
        }
        clearTimeout(this.helloTimer);
        socket.send(JSON.stringify(HelmClientFrame.parse({ kind: "subscribe", topics: [...eventTopics] })));
        this.update({ streaming: true });
      } else if (frame.kind === "event" && this.snapshot.streaming) {
        this.events.forEach((listener) => listener(frame.event));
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

  async request(path: string, options: RequestInit = {}): Promise<Response> {
    const settings = this.settings;
    if (!settings) throw new Error("Pair a pod on the Device tab");
    const session = this.session.signal;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const external = options.signal;
    session.addEventListener("abort", abort, { once: true });
    external?.addEventListener("abort", abort, { once: true });
    if (session.aborted || external?.aborted) abort();
    const timer = setTimeout(abort, 12_000);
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
      if (session.aborted || external?.aborted) throw new Error("Pod request canceled");
      if (controller.signal.aborted) throw new Error("Pod request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
      session.removeEventListener("abort", abort);
      external?.removeEventListener("abort", abort);
    }
  }

  async rpc<M extends RpcMethod>(method: M, input: RpcInput<M>): Promise<RpcOutput<M>> {
    const session = this.session.signal;
    const params = parseRpcParams(method, input);
    const request = RpcRequest.parse({ id: `mobile-${Date.now()}-${++this.nextId}`, method, params });
    const response = await this.request(podRoutes.rpc, { method: "POST", body: JSON.stringify(request) });
    const payload: unknown = await response.json().catch(() => undefined);
    if (session.aborted) throw new Error("Pod connection changed");
    const envelope = RpcResponse.safeParse(payload);
    if (!envelope.success || envelope.data.id !== request.id) throw new Error(`Unexpected pod RPC reply (HTTP ${response.status})`);
    if (!envelope.data.ok) throw new Error(envelope.data.error.message);
    if (!response.ok) throw new Error(`Pod RPC failed (HTTP ${response.status})`);
    const value = RpcMethods[method].output.parse(envelope.data.result) as RpcOutput<M>;
    if (method.endsWith(".list") || method === "threads.messages") this.cache.set(JSON.stringify([method, input]), value);
    return value;
  }

  cached<M extends RpcMethod>(method: M, input: RpcInput<M>): RpcOutput<M> | undefined {
    return this.cache.get(JSON.stringify([method, input])) as RpcOutput<M> | undefined;
  }

  async quickAdd(input: RpcInput<"tasks.create">) {
    if (!this.settings) throw new Error("Pair a pod to add a live task");
    const parsed = parseRpcParams("tasks.create", input);
    if (this.snapshot.state === "online") return this.rpc("tasks.create", parsed);
    if (this.queue.length >= 30) throw new Error("The offline task queue is full");
    this.queue = [...this.queue, { id: `task-${++this.nextId}`, title: parsed.title, input: parsed, state: "queued" }];
    this.queueListeners.forEach((listener) => listener());
  }

  private async flushQueue() {
    if (this.queueDraining || !this.queue.some((entry) => entry.state === "queued")) return;
    this.queueDraining = true;
    const session = this.session.signal;
    try {
      while (!session.aborted && this.snapshot.state === "online") {
        const entry = this.queue.find((candidate) => candidate.state === "queued");
        if (!entry) break;
        this.queue = this.queue.map((pending) => pending === entry ? { ...entry, state: "sending" } : pending);
        this.queueListeners.forEach((listener) => listener());
        try {
          const { task } = await this.rpc("tasks.create", entry.input);
          if (session.aborted) break;
          this.queue = this.queue.filter((pending) => pending.id !== entry.id);
          this.events.forEach((listener) => listener({ type: "task.created", task }));
        } catch {
          // An ambiguous write can already be committed. Keep it visible without replaying it.
          this.queue = this.queue.map((pending) => pending.id === entry.id ? { ...pending, state: "failed" } : pending);
        }
        this.queueListeners.forEach((listener) => listener());
      }
    } finally {
      this.queueDraining = false;
    }
  }
}
