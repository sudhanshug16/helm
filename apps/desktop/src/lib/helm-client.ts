import {
  Attachment, DaemonSystemMethods, HelmServerFrame, newId, parseRpcParams, PROTOCOL_VERSION, RpcMethods, RpcResponse,
  type DaemonSystemInput, type DaemonSystemMethod, type DaemonSystemOutput,
  type ClientUpdateRegistration, type HelmStreamEvent, type RpcErrorCode, type RpcInput, type RpcMethod, type RpcOutput,
} from "@helm/protocol";

export const DEFAULT_DAEMON = "http://127.0.0.1:4242";
const DAEMON_KEY = "helm.daemon";

export function normalizeDaemonUrl(value: string): string {
  const entered = value.trim();
  const hasScheme = entered.includes("://");
  const bareIpv6 = !hasScheme && /^[a-f0-9:]+$/i.test(entered) && entered.indexOf(":") !== entered.lastIndexOf(":");
  const address = bareIpv6 ? `[${entered}]` : entered;
  const authority = address.replace(/\/$/, "");
  const hasPort = authority.startsWith("[") ? authority.includes("]:") : authority.includes(":");
  const url = new URL(hasScheme ? address : `http://${address}`);
  if (!hasScheme && !hasPort) url.port = "4242";
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use a daemon origin such as http://127.0.0.1:4242.");
  }
  return url.origin;
}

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

function writeBookmarks(items: PodBookmark[]) {
  try { localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(items)); } catch { /* storage may be disabled */ }
}

/** Save (or rename) a pod bookmark; returns the updated list. */
export function savePodBookmark(origin: string, name?: string): PodBookmark[] {
  const normalized = normalizeDaemonUrl(origin);
  const items = readPodBookmarks();
  const existing = items.find((item) => item.origin === normalized);
  const next = existing
    ? items.map((item) => item.origin === normalized ? { origin: normalized, name: name?.trim() || item.name } : item)
    : [...items, { origin: normalized, ...(name?.trim() ? { name: name.trim() } : {}) }];
  writeBookmarks(next);
  return next;
}

/** Remove a bookmark (the local pod always stays). */
export function removePodBookmark(origin: string): PodBookmark[] {
  const next = readPodBookmarks().filter((item) => item.origin === DEFAULT_DAEMON || item.origin !== origin);
  writeBookmarks(next);
  return next;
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
 * Views build one from the store's `callSystem`; `HelmClient` exposes the same helpers directly.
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

export interface HelmTransport {
  call<M extends RpcMethod>(method: M, params: RpcInput<M>, signal?: AbortSignal): Promise<RpcOutput<M>>;
}

type FetchRequest = (url: string, init: RequestInit) => Promise<Response>;

interface StreamCallbacks {
  event(event: HelmStreamEvent): void;
  online(): void;
  offline(): void;
  reconnect(): void;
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
    private readonly request: FetchRequest = globalThis.fetch.bind(globalThis),
    private readonly token?: string,
    private readonly registration?: ClientUpdateRegistration,
  ) {}

  async call<M extends RpcMethod>(method: M, params: RpcInput<M>, signal?: AbortSignal): Promise<RpcOutput<M>> {
    const result = await this.requestRpc(method, parseRpcParams(method, params), signal);
    return RpcMethods[method].output.parse(result) as RpcOutput<M>;
  }


  private hubApi?: HubAutomationsApi;
  private get hubAutomations(): HubAutomationsApi {
    return this.hubApi ??= hubAutomationsApi((method, params, signal) => this.callSystem(method, params, signal));
  }

  hubStatus(...args: Parameters<HubAutomationsApi["hubStatus"]>) { return this.hubAutomations.hubStatus(...args); }
  hubConfigure(...args: Parameters<HubAutomationsApi["hubConfigure"]>) { return this.hubAutomations.hubConfigure(...args); }
  hubTest(...args: Parameters<HubAutomationsApi["hubTest"]>) { return this.hubAutomations.hubTest(...args); }
  hubSyncNow(...args: Parameters<HubAutomationsApi["hubSyncNow"]>) { return this.hubAutomations.hubSyncNow(...args); }
  hubTemplateGet(...args: Parameters<HubAutomationsApi["hubTemplateGet"]>) { return this.hubAutomations.hubTemplateGet(...args); }
  hubTemplateApply(...args: Parameters<HubAutomationsApi["hubTemplateApply"]>) { return this.hubAutomations.hubTemplateApply(...args); }
  secretsSet(...args: Parameters<HubAutomationsApi["secretsSet"]>) { return this.hubAutomations.secretsSet(...args); }
  mcpOAuthStart(...args: Parameters<HubAutomationsApi["mcpOAuthStart"]>) { return this.hubAutomations.mcpOAuthStart(...args); }
  mcpOAuthStatus(...args: Parameters<HubAutomationsApi["mcpOAuthStatus"]>) { return this.hubAutomations.mcpOAuthStatus(...args); }
  mcpOAuthRefresh(...args: Parameters<HubAutomationsApi["mcpOAuthRefresh"]>) { return this.hubAutomations.mcpOAuthRefresh(...args); }
  mcpOAuthDisconnect(...args: Parameters<HubAutomationsApi["mcpOAuthDisconnect"]>) { return this.hubAutomations.mcpOAuthDisconnect(...args); }
  issuesList(...args: Parameters<HubAutomationsApi["issuesList"]>) { return this.hubAutomations.issuesList(...args); }
  issuesCreate(...args: Parameters<HubAutomationsApi["issuesCreate"]>) { return this.hubAutomations.issuesCreate(...args); }
  issuesUpdateStatus(...args: Parameters<HubAutomationsApi["issuesUpdateStatus"]>) { return this.hubAutomations.issuesUpdateStatus(...args); }
  automationsList(...args: Parameters<HubAutomationsApi["automationsList"]>) { return this.hubAutomations.automationsList(...args); }
  automationsGet(...args: Parameters<HubAutomationsApi["automationsGet"]>) { return this.hubAutomations.automationsGet(...args); }
  automationsSave(...args: Parameters<HubAutomationsApi["automationsSave"]>) { return this.hubAutomations.automationsSave(...args); }
  automationsDelete(...args: Parameters<HubAutomationsApi["automationsDelete"]>) { return this.hubAutomations.automationsDelete(...args); }
  automationsToggle(...args: Parameters<HubAutomationsApi["automationsToggle"]>) { return this.hubAutomations.automationsToggle(...args); }
  automationsRun(...args: Parameters<HubAutomationsApi["automationsRun"]>) { return this.hubAutomations.automationsRun(...args); }
  automationsRenderUi(...args: Parameters<HubAutomationsApi["automationsRenderUi"]>) { return this.hubAutomations.automationsRenderUi(...args); }
  automationsRunUiAction(...args: Parameters<HubAutomationsApi["automationsRunUiAction"]>) { return this.hubAutomations.automationsRunUiAction(...args); }
  automationsRuns(...args: Parameters<HubAutomationsApi["automationsRuns"]>) { return this.hubAutomations.automationsRuns(...args); }
  automationsPublish(...args: Parameters<HubAutomationsApi["automationsPublish"]>) { return this.hubAutomations.automationsPublish(...args); }

  async callSystem<M extends DaemonSystemMethod>(
    method: M, params: DaemonSystemInput<M>, signal?: AbortSignal,
  ): Promise<DaemonSystemOutput<M>> {
    const { input, output } = DaemonSystemMethods[method];
    const timeoutMs = method === "importer.helm_v1" || method === "importer.muse_bundle" ? 120_000
      : method === "mesh.add_peer" || method === "mesh.sync" ? 60_000
      : method === "acp.models" ? 30_000
      : method === "automations.run" || method === "automations.renderUi" || method === "automations.runUiAction" || method === "automations.publish" ? 90_000
      : method === "hub.test" || method === "hub.syncNow" || method === "hub.template.get" || method === "hub.template.apply" || method === "hub.template.publish" ? 30_000
      : method === "mcp.oauth.start" || method === "mcp.oauth.refresh" || method === "mcp.oauth.disconnect" ? 30_000
      // Studio: the App Builder model request is bounded at 120s in helmd; discovery and Live reach MCP servers.
      : method === "studio.suggest" ? 130_000
      // Two parallel 15s eligibility reads, then a 60s write, plus transport and tool discovery.
      : method === "studio.live.action" ? 100_000
      : method === "studio.metadata" || method === "studio.live.page" || method === "studio.publish" ? 45_000
      : method === "system.update_check" || method === "system.update_apply" ? 35_000 : undefined;
    return output.parse(await this.requestRpc(method, input.parse(params), signal, timeoutMs)) as DaemonSystemOutput<M>;
  }

  private async requestRpc(method: string, params: unknown, signal?: AbortSignal, timeoutMs = 6500): Promise<unknown> {
    const id = newId("command");
    const payload = { id, method, params };
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error("Daemon request timed out.")), timeoutMs);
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
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: "error",
      }).catch((error: unknown) => {
        if (controller.signal.aborted) throw controller.signal.reason instanceof Error ? controller.signal.reason : error;
        throw new Error(`No Helm pod is answering at ${this.origin}.`);
      });
      if (response.status === 401) {
        throw new HelmRpcError("unauthorized", this.token ? "The pairing token was rejected by this pod." : "This pod requires a pairing token.");
      }
      if (response.status === 403) throw new HelmRpcError("forbidden", "This pod does not accept requests from this app's origin.");
      raw = await response.json().catch(() => {
        throw new Error(`The pod answered with HTTP ${response.status} instead of Helm RPC.`);
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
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
    const timeout = AbortSignal.timeout(120_000);
    const response = await this.request(`${this.origin}/api/attachments/upload`, {
      method: "POST",
      ...(this.token && { headers: { authorization: `Bearer ${this.token}` } }),
      body: form,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      throw new Error(timeout.aborted ? "The upload timed out." : `No Helm pod is answering at ${this.origin}.`);
    });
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
      if (frame.kind === "event" && (this.sequence === undefined || frame.seq > this.sequence)) {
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
