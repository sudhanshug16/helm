import {
  DaemonSystemMethods, HelmServerFrame, newId, parseRpcParams, PROTOCOL_VERSION, RpcMethods, RpcResponse,
  type AgentId, type DaemonSystemInput, type DaemonSystemMethod, type DaemonSystemOutput,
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
 * Typed helpers for Helm Hub, issue reports, and Deterministic Macros (`hub.*`, `issues.*`, `macros.*`).
 * Views build one from the store's `callSystem`; `HelmClient` exposes the same helpers directly.
 */
export function hubMacrosApi(callSystem: CallSystemFn) {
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
    macrosList: (params: Params<"macros.list"> = {}, signal?: AbortSignal) => callSystem("macros.list", params, signal),
    macrosGet: (id: string, signal?: AbortSignal) => callSystem("macros.get", { id }, signal),
    macrosSave: (input: Params<"macros.save">, signal?: AbortSignal) => callSystem("macros.save", input, signal),
    macrosDelete: (id: string, signal?: AbortSignal) => callSystem("macros.delete", { id }, signal),
    macrosToggle: (id: string, enabled: boolean, signal?: AbortSignal) => callSystem("macros.toggle", { id, enabled }, signal),
    macrosRun: (input: Params<"macros.run">, signal?: AbortSignal) => callSystem("macros.run", input, signal),
    macrosRenderUi: (input: Params<"macros.renderUi">, signal?: AbortSignal) => callSystem("macros.renderUi", input, signal),
    macrosRunUiAction: (input: Params<"macros.runUiAction">, signal?: AbortSignal) => callSystem("macros.runUiAction", input, signal),
    macrosRuns: (params: Params<"macros.runs"> = {}, signal?: AbortSignal) => callSystem("macros.runs", params, signal),
    macrosPublish: (id: string, message?: string, signal?: AbortSignal) =>
      callSystem("macros.publish", { id, ...(message ? { message } : {}) }, signal),
  };
}
export type HubMacrosApi = ReturnType<typeof hubMacrosApi>;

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

  deleteAgent(id: AgentId) {
    return this.call("agents.delete", { id });
  }

  private hubApi?: HubMacrosApi;
  private get hubMacros(): HubMacrosApi {
    return this.hubApi ??= hubMacrosApi((method, params, signal) => this.callSystem(method, params, signal));
  }

  hubStatus(...args: Parameters<HubMacrosApi["hubStatus"]>) { return this.hubMacros.hubStatus(...args); }
  hubConfigure(...args: Parameters<HubMacrosApi["hubConfigure"]>) { return this.hubMacros.hubConfigure(...args); }
  hubTest(...args: Parameters<HubMacrosApi["hubTest"]>) { return this.hubMacros.hubTest(...args); }
  hubSyncNow(...args: Parameters<HubMacrosApi["hubSyncNow"]>) { return this.hubMacros.hubSyncNow(...args); }
  hubTemplateGet(...args: Parameters<HubMacrosApi["hubTemplateGet"]>) { return this.hubMacros.hubTemplateGet(...args); }
  hubTemplateApply(...args: Parameters<HubMacrosApi["hubTemplateApply"]>) { return this.hubMacros.hubTemplateApply(...args); }
  secretsSet(...args: Parameters<HubMacrosApi["secretsSet"]>) { return this.hubMacros.secretsSet(...args); }
  mcpOAuthStart(...args: Parameters<HubMacrosApi["mcpOAuthStart"]>) { return this.hubMacros.mcpOAuthStart(...args); }
  mcpOAuthStatus(...args: Parameters<HubMacrosApi["mcpOAuthStatus"]>) { return this.hubMacros.mcpOAuthStatus(...args); }
  mcpOAuthRefresh(...args: Parameters<HubMacrosApi["mcpOAuthRefresh"]>) { return this.hubMacros.mcpOAuthRefresh(...args); }
  mcpOAuthDisconnect(...args: Parameters<HubMacrosApi["mcpOAuthDisconnect"]>) { return this.hubMacros.mcpOAuthDisconnect(...args); }
  issuesList(...args: Parameters<HubMacrosApi["issuesList"]>) { return this.hubMacros.issuesList(...args); }
  issuesCreate(...args: Parameters<HubMacrosApi["issuesCreate"]>) { return this.hubMacros.issuesCreate(...args); }
  issuesUpdateStatus(...args: Parameters<HubMacrosApi["issuesUpdateStatus"]>) { return this.hubMacros.issuesUpdateStatus(...args); }
  macrosList(...args: Parameters<HubMacrosApi["macrosList"]>) { return this.hubMacros.macrosList(...args); }
  macrosGet(...args: Parameters<HubMacrosApi["macrosGet"]>) { return this.hubMacros.macrosGet(...args); }
  macrosSave(...args: Parameters<HubMacrosApi["macrosSave"]>) { return this.hubMacros.macrosSave(...args); }
  macrosDelete(...args: Parameters<HubMacrosApi["macrosDelete"]>) { return this.hubMacros.macrosDelete(...args); }
  macrosToggle(...args: Parameters<HubMacrosApi["macrosToggle"]>) { return this.hubMacros.macrosToggle(...args); }
  macrosRun(...args: Parameters<HubMacrosApi["macrosRun"]>) { return this.hubMacros.macrosRun(...args); }
  macrosRenderUi(...args: Parameters<HubMacrosApi["macrosRenderUi"]>) { return this.hubMacros.macrosRenderUi(...args); }
  macrosRunUiAction(...args: Parameters<HubMacrosApi["macrosRunUiAction"]>) { return this.hubMacros.macrosRunUiAction(...args); }
  macrosRuns(...args: Parameters<HubMacrosApi["macrosRuns"]>) { return this.hubMacros.macrosRuns(...args); }
  macrosPublish(...args: Parameters<HubMacrosApi["macrosPublish"]>) { return this.hubMacros.macrosPublish(...args); }

  async callSystem<M extends DaemonSystemMethod>(
    method: M, params: DaemonSystemInput<M>, signal?: AbortSignal,
  ): Promise<DaemonSystemOutput<M>> {
    const { input, output } = DaemonSystemMethods[method];
    const timeoutMs = method === "importer.helm_v1" || method === "importer.muse_bundle" || method === "learner.run" ? 120_000
      : method === "mesh.add_peer" || method === "mesh.sync" ? 60_000
      : method === "acp.models" ? 30_000
      : method === "macros.run" || method === "macros.renderUi" || method === "macros.runUiAction" || method === "macros.publish" ? 90_000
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
      watchdog = setTimeout(() => socket.close(), 120_000);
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
