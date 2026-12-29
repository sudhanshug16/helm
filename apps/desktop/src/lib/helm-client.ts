import {
  Attachment, DaemonSystemMethods, HelmServerFrame, LARGE_BODY_BYTES, newId, normalizePodUrl, parseRpcParams, PROTOCOL_VERSION, RpcMethods, RpcResponse,
  uploadLimitMs, uploadRequest,
  type DaemonSystemInput, type DaemonSystemMethod, type DaemonSystemOutput,
  type ClientUpdateRegistration, type HelmStreamEvent, type RpcErrorCode, type RpcInput, type RpcMethod, type RpcOutput,
} from "@helm/protocol";

/** The helmd on this computer. A copy built to run beside the installed Helm has a port of its own (scripts/package-trial.sh). */
export const DEFAULT_DAEMON = `http://127.0.0.1:${import.meta.env?.VITE_HELM_PORT || 4242}`;
const DAEMON_KEY = "helm.daemon";

export const normalizeDaemonUrl = normalizePodUrl;

export function saveDaemonUrl(origin: string) {
  try { localStorage.setItem(DAEMON_KEY, origin); } catch { /* storage may be disabled */ }
}

export function readDaemonUrl(): string {
  try {
    return normalizeDaemonUrl(localStorage.getItem(DAEMON_KEY) ?? DEFAULT_DAEMON);
  } catch {
    return DEFAULT_DAEMON;
  }
}

const BOOKMARKS_KEY = "helm.daemon.bookmarks";

/** A pod address the owner saved for quick switching (tokens are never stored). */
export interface PodBookmark {
  origin: string;
  name?: string;
}

/** Saved pods, with the local pod (`http://127.0.0.1:4242`) always first. */
export function readPodBookmarks(): PodBookmark[] {
  let saved: PodBookmark[] = [];
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(BOOKMARKS_KEY) ?? "[]");
    if (Array.isArray(raw)) {
      saved = raw.flatMap((item) => {
        if (!item || typeof item !== "object" || typeof (item as PodBookmark).origin !== "string") return [];
        try {
          const name = (item as PodBookmark).name;
          return [{ origin: normalizeDaemonUrl((item as PodBookmark).origin), ...(typeof name === "string" && name ? { name } : {}) }];
        } catch { return []; }
      });
    }
  } catch { /* storage may be disabled or corrupt */ }
  const local = saved.find((item) => item.origin === DEFAULT_DAEMON);
  const rest = saved.filter((item, index) => item.origin !== DEFAULT_DAEMON && saved.findIndex((other) => other.origin === item.origin) === index);
  return [{ origin: DEFAULT_DAEMON, name: local?.name ?? "Local pod" }, ...rest];
}

/** Anything that can reach daemon system methods (`HelmClient.callSystem` or the store's live-client wrapper). */
export type CallSystemFn = <M extends DaemonSystemMethod>(
  method: M, params: DaemonSystemInput<M>, signal?: AbortSignal,
) => Promise<DaemonSystemOutput<M>>;

type Params<M extends DaemonSystemMethod> = DaemonSystemInput<M>;

/** Typed helpers for per-user OAuth 2.1 sign-in to remote MCP servers (`mcp.oauth.*`). Tokens never cross RPC. */
export function mcpOAuthApi(callSystem: CallSystemFn) {
  return {
    /** Start sign-in: returns the authorization URL to open in the system browser. */
    mcpOAuthStart: (serverId: string, scopes?: string[], signal?: AbortSignal) =>
      callSystem("mcp.oauth.start", { serverId, ...(scopes?.length ? { scopes } : {}) }, signal),
    mcpOAuthStatus: (serverId?: string, signal?: AbortSignal) => callSystem("mcp.oauth.status", serverId ? { serverId } : {}, signal),
    mcpOAuthRefresh: (serverId: string, signal?: AbortSignal) => callSystem("mcp.oauth.refresh", { serverId }, signal),
    mcpOAuthDisconnect: (serverId: string, signal?: AbortSignal) => callSystem("mcp.oauth.disconnect", { serverId }, signal),
  };
}
export type McpOAuthApi = ReturnType<typeof mcpOAuthApi>;

/**
 * Typed helpers for Helm Hub, issue reports, and Deterministic Automations (`hub.*`, `issues.*`, `automations.*`).
 */
export function hubAutomationsApi(callSystem: CallSystemFn) {
  return {
    hubStatus: (signal?: AbortSignal) => callSystem("hub.status", {}, signal),
    hubConfigure: (patch: Params<"hub.configure">["config"], signal?: AbortSignal) => callSystem("hub.configure", { config: patch }, signal),
    hubTest: (input: Params<"hub.test"> = {}, signal?: AbortSignal) => callSystem("hub.test", input, signal),
    hubSyncNow: (signal?: AbortSignal) => callSystem("hub.syncNow", {}, signal),
    /** The org's Master Template from Helm Hub plus this pod's live onboarding checklist. */
    hubTemplateGet: (signal?: AbortSignal) => callSystem("hub.template.get", {}, signal),
    /** Apply (or preview with `dryRun`) the Hub Master Template; only adds what is missing. */
    hubTemplateApply: (dryRun?: boolean, signal?: AbortSignal) =>
      callSystem("hub.template.apply", dryRun === undefined ? {} : { dryRun }, signal),
    /** Snapshot this pod into a Master Template (credential values become per-teammate `requiredSecrets`). */
    hubTemplateExport: (input: Params<"hub.template.export"> = {}, signal?: AbortSignal) => callSystem("hub.template.export", input, signal),
    /** Publish a Master Template to Helm Hub (Hub admins only). */
    hubTemplatePublish: (template: Params<"hub.template.publish">["template"], signal?: AbortSignal) =>
      callSystem("hub.template.publish", { template }, signal),
    /** Store a secret value write-only in the pod's secret store; returns its `secret:` reference. */
    secretsSet: (name: string, value: string, signal?: AbortSignal) => callSystem("secrets.set", { name, value }, signal),
    ...mcpOAuthApi(callSystem),
    issuesList: (params: Params<"issues.list"> = {}, signal?: AbortSignal) => callSystem("issues.list", params, signal),
    issuesCreate: (input: Params<"issues.create">, signal?: AbortSignal) => callSystem("issues.create", input, signal),
    issuesUpdateStatus: (id: string, status: Params<"issues.updateStatus">["status"], signal?: AbortSignal) =>
      callSystem("issues.updateStatus", { id, status }, signal),
    automationsList: (params: Params<"automations.list"> = {}, signal?: AbortSignal) => callSystem("automations.list", params, signal),
    automationsGet: (id: string, signal?: AbortSignal) => callSystem("automations.get", { id }, signal),
    automationsSave: (input: Params<"automations.save">, signal?: AbortSignal) => callSystem("automations.save", input, signal),
    automationsDelete: (id: string, signal?: AbortSignal) => callSystem("automations.delete", { id }, signal),
    automationsToggle: (id: string, enabled: boolean, signal?: AbortSignal) => callSystem("automations.toggle", { id, enabled }, signal),
    automationsRun: (input: Params<"automations.run">, signal?: AbortSignal) => callSystem("automations.run", input, signal),
    automationsRenderUi: (input: Params<"automations.renderUi">, signal?: AbortSignal) => callSystem("automations.renderUi", input, signal),
    automationsRunUiAction: (input: Params<"automations.runUiAction">, signal?: AbortSignal) => callSystem("automations.runUiAction", input, signal),
    automationsRuns: (params: Params<"automations.runs"> = {}, signal?: AbortSignal) => callSystem("automations.runs", params, signal),
    automationsPublish: (id: string, message?: string, signal?: AbortSignal) =>
      callSystem("automations.publish", { id, ...(message ? { message } : {}) }, signal),
  };
}
export type HubAutomationsApi = ReturnType<typeof hubAutomationsApi>;

export class HelmRpcError extends Error {
  constructor(readonly code: RpcErrorCode, message: string, readonly data?: unknown) {
    super(message);
    this.name = "HelmRpcError";
  }
}

/** The pod could not be reached, or the connection broke before its whole reply was here. */
export class PodUnreachableError extends Error {}

export interface HelmTransport {
  call<M extends RpcMethod>(method: M, params: RpcInput<M>, signal?: AbortSignal): Promise<RpcOutput<M>>;
}

/** `onProgress` is passed for a large request body, and called while the request moves in either direction. */
type FetchRequest = (url: string, init: RequestInit, onProgress?: () => void) => Promise<Response>;

const defaultRequest: FetchRequest = (url, init, onProgress) => onProgress ? uploadRequest(url, init, onProgress) : globalThis.fetch(url, init);

interface StreamCallbacks {
  event(event: HelmStreamEvent): void;
  online(): void;
  offline(): void;
  reconnect(): void;
}

/** Longest silence before a pod counts as gone: until a reply starts, and between two pieces of it. */
const RPC_TIMEOUT_MS = 6500;
/** Longest a reply may keep arriving: about 3.6 MB at 256 kbit/s. */
const MAX_REPLY_MS = 120_000;
/** Longest silence during a file upload, including the wait for the pod's answer. */
const UPLOAD_SILENCE_MS = 120_000;

/** Aborts a request when nothing `moved` for `silenceMs`, when its `limit` is over, or when the caller's signal does. */
function watchRequest(silenceMs: number, message: string, signal?: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  const expire = () => controller.abort(new Error(message));
  let silence = setTimeout(expire, silenceMs);
  let whole: ReturnType<typeof setTimeout> | undefined;
  return {
    signal: controller.signal,
    // A request that still moves over a slow link is not a dead pod.
    moved: () => { clearTimeout(silence); silence = setTimeout(expire, silenceMs); },
    limit: (ms: number) => { clearTimeout(whole); whole = setTimeout(expire, ms); },
    stop: () => { clearTimeout(silence); clearTimeout(whole); signal?.removeEventListener("abort", abort); },
  };
}

/** Methods that wait on a model, a network service or a child process, so their reply may start after `RPC_TIMEOUT_MS`. */
const SLOW_RPC_TIMEOUT_MS: Partial<Record<DaemonSystemMethod, number>> = {
  "importer.helm_v1": 120_000, "importer.muse_bundle": 120_000,
  "mesh.add_peer": 60_000, "mesh.sync": 60_000,
  "acp.models": 30_000, "acp.discover": 30_000,
  "automations.run": 90_000, "automations.renderUi": 90_000, "automations.runUiAction": 90_000, "automations.publish": 90_000,
  "hub.test": 30_000, "hub.configure": 30_000, "hub.syncNow": 30_000,
  "hub.template.get": 30_000, "hub.template.apply": 30_000, "hub.template.publish": 30_000,
  "mcp.oauth.start": 30_000, "mcp.oauth.refresh": 30_000, "mcp.oauth.disconnect": 30_000,
  // Uploads every report not on the Hub yet, one after another.
  "issues.create": 60_000,
  "slack.session.test": 60_000,
  "integrations.t3_code.get": 30_000, "integrations.t3_code.set": 30_000, "integrations.t3_code.connect": 30_000,
  "dictation.transcribe": 300_000, "dictation.finalize": 300_000, "dictation.retry": 300_000,
  "clips.transcribe": 300_000, "clips.summarize": 300_000,
  // helmd bounds the upload to the Hub at ten minutes.
  "clips.publishToHub": 660_000,
  "debug.publishChat": 300_000,
  // Studio: the App Builder model request is bounded at 120s in helmd; discovery and Live reach MCP servers.
  "studio.suggest": 130_000,
  // Two parallel 15s eligibility reads, then a 60s write, plus transport and tool discovery.
  "studio.live.action": 100_000,
  "studio.metadata": 45_000, "studio.live.page": 45_000, "studio.publish": 45_000,
  "system.update_check": 35_000, "system.update_apply": 35_000,
};

/** `response.json()`, calling `received` for every piece of the body. */
async function readJson(response: Response, received: () => void): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return response.json();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read().catch(() => { throw new PodUnreachableError("The connection to the pod broke during its reply."); });
    if (done) return JSON.parse(text + decoder.decode());
    received();
    text += decoder.decode(value, { stream: true });
  }
}

export class HelmClient implements HelmTransport {
  private socket?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private stopHeartbeat?: () => void;
  private sequence?: number;
  private streamId?: string;
  private retries = 0;
  private connectedOnce = false;
  private callbacks?: StreamCallbacks;

  constructor(
    readonly origin: string,
    private readonly request: FetchRequest = defaultRequest,
    private readonly token?: string,
    private readonly registration?: ClientUpdateRegistration,
  ) {}

  async call<M extends RpcMethod>(method: M, params: RpcInput<M>, signal?: AbortSignal): Promise<RpcOutput<M>> {
    const result = await this.requestRpc(method, parseRpcParams(method, params), signal);
    return RpcMethods[method].output.parse(result) as RpcOutput<M>;
  }

  async callSystem<M extends DaemonSystemMethod>(
    method: M, params: DaemonSystemInput<M>, signal?: AbortSignal,
  ): Promise<DaemonSystemOutput<M>> {
    const { input, output } = DaemonSystemMethods[method];
    return output.parse(await this.requestRpc(method, input.parse(params), signal, SLOW_RPC_TIMEOUT_MS[method])) as DaemonSystemOutput<M>;
  }

  private async requestRpc(method: string, params: unknown, signal?: AbortSignal, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
    const id = newId("command");
    const body = JSON.stringify({ id, method, params });
    const large = body.length > LARGE_BODY_BYTES;
    const watch = watchRequest(timeoutMs, "Daemon request timed out.", signal);
    if (large) watch.limit(uploadLimitMs(body.length, timeoutMs));
    let response: Response;
    let raw: unknown;
    try {
      response = await this.request(`${this.origin}/api/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.token && { authorization: `Bearer ${this.token}` }),
          ...(method === "system.update_apply" && this.registration && { "x-helm-client-id": this.registration.clientId }),
        },
        body,
        signal: watch.signal,
        redirect: "error",
      }, large ? watch.moved : undefined).catch((error: unknown) => {
        if (watch.signal.aborted) throw watch.signal.reason instanceof Error ? watch.signal.reason : error;
        throw new PodUnreachableError(`No Helm pod is answering at ${this.origin}.`);
      });
      if (response.status === 401) {
        throw new HelmRpcError("unauthorized", this.token ? "The pairing token was rejected by this pod." : "This pod requires a pairing token.");
      }
      if (response.status === 403) throw new HelmRpcError("forbidden", "This pod does not accept requests from this app's origin.");
      watch.moved();
      watch.limit(Math.max(MAX_REPLY_MS, timeoutMs));
      raw = await readJson(response, watch.moved).catch((error: unknown) => {
        if (watch.signal.aborted && watch.signal.reason instanceof Error) throw watch.signal.reason;
        if (error instanceof PodUnreachableError) throw error;
        throw new Error(`The pod answered with HTTP ${response.status} instead of Helm RPC.`);
      });
    } finally {
      watch.stop();
    }
    const envelope = RpcResponse.safeParse(raw);
    if (!envelope.success || envelope.data.id !== id) {
      throw new Error(`Invalid daemon response (HTTP ${response.status}).`);
    }
    if (!envelope.data.ok) {
      const { code, message, data } = envelope.data.error;
      throw new HelmRpcError(code, message, data);
    }
    return envelope.data.result;
  }

  /** Store a file on the pod for a message's `attachments`. */
  async uploadAttachment(file: File, signal?: AbortSignal): Promise<Attachment> {
    const form = new FormData();
    form.append("file", file, file.name || "file");
    const watch = watchRequest(UPLOAD_SILENCE_MS, "The upload timed out.", signal);
    watch.limit(uploadLimitMs(file.size, UPLOAD_SILENCE_MS));
    const response = await this.request(`${this.origin}/api/attachments/upload`, {
      method: "POST",
      ...(this.token && { headers: { authorization: `Bearer ${this.token}` } }),
      body: form,
      signal: watch.signal,
      redirect: "error",
    }, watch.moved).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      throw new Error(watch.signal.aborted ? "The upload timed out." : `No Helm pod is answering at ${this.origin}.`);
    }).finally(watch.stop);
    const body = await response.json().catch(() => undefined) as { attachment?: unknown; error?: unknown } | undefined;
    if (response.status === 401) throw new HelmRpcError("unauthorized", this.token ? "The pairing token was rejected by this pod." : "This pod requires a pairing token.");
    // An older pod has no upload route.
    if (response.status === 404) throw new Error("This pod can’t store attachments yet. Update Helm on it first.");
    const attachment = Attachment.safeParse(body?.attachment);
    if (!response.ok || !attachment.success) throw new Error(typeof body?.error === "string" ? body.error : `Upload failed (HTTP ${response.status}).`);
    return attachment.data;
  }

  async health(signal?: AbortSignal) {
    const health = await this.call("system.health", {}, signal);
    if (!health.ok || health.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Daemon is unavailable or uses protocol ${health.protocolVersion} (expected ${PROTOCOL_VERSION}).`);
    }
    return health;
  }

  connect(callbacks: StreamCallbacks) {
    this.close();
    this.callbacks = callbacks;
    this.openStream();
  }

  close() {
    this.callbacks = undefined;
    clearTimeout(this.timer);
    this.stopHeartbeat?.();
    this.socket?.close();
    this.socket = undefined;
    this.sequence = undefined;
    this.streamId = undefined;
    this.retries = 0;
    this.connectedOnce = false;
  }

  private openStream() {
    const callbacks = this.callbacks;
    if (!callbacks) return;
    const url = new URL("/ws/events", this.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (this.token) url.searchParams.set("token", this.token);
    if (this.registration) {
      const { clientId, clientKind, version, platform, hostname, canSelfUpdate } = this.registration;
      for (const [key, value] of Object.entries({
        clientId, clientKind, clientVersion: version, clientPlatform: platform, clientHostname: hostname,
        canSelfUpdate: String(canSelfUpdate),
      })) {
        if (value !== undefined) url.searchParams.set(key, value);
      }
    }

    const retry = () => {
      callbacks.offline();
      const delay = Math.min(30_000, 750 * 2 ** this.retries++);
      this.timer = setTimeout(() => this.openStream(), delay);
    };

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      retry();
      return;
    }
    this.socket = socket;
    let ready = false;
    let watchdog = setTimeout(() => socket.close(), 6500);
    this.stopHeartbeat = () => clearTimeout(watchdog);

    socket.onmessage = ({ data }) => {
      if (this.socket !== socket || typeof data !== "string") return;
      let frame: HelmServerFrame;
      try {
        frame = HelmServerFrame.parse(JSON.parse(data));
      } catch {
        return;
      }
      if (frame.kind === "hello" && frame.protocolVersion !== PROTOCOL_VERSION) {
        socket.close();
        return;
      }
      if (frame.kind === "hello") {
        if (ready) return;
        ready = true;
        this.retries = 0;
        if (frame.streamId !== this.streamId) this.sequence = undefined;
        this.streamId = frame.streamId;
        socket.send(JSON.stringify({ kind: "subscribe", topics: [], sinceSeq: this.sequence }));
        callbacks.online();
        if (this.connectedOnce) callbacks.reconnect();
        this.connectedOnce = true;
      }
      if (!ready) return;
      clearTimeout(watchdog);
      // helmd heartbeats every 25 s: >2 missed heartbeats (+10 s grace) means the pod is wedged.
      watchdog = setTimeout(() => socket.close(), 60_000);
      if (frame.kind === "event" && (frame.event.type === "message.live" || this.sequence === undefined || frame.seq > this.sequence)) {
        this.sequence = frame.seq;
        callbacks.event(frame.event);
      }
    };
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      clearTimeout(watchdog);
      if (this.socket === socket && this.callbacks === callbacks) retry();
    };
  }
}
