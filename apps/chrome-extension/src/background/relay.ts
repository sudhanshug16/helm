import {
  BrowserActionResult, CHROME_EXT_PROTOCOL_VERSION, ChromeExtMessage,
  type BrowserActionRequest, type BrowserTabInfo,
} from "@helm/protocol/mesh";
import { runBrowserAction, type Cdp, type ElementReference } from "./actions";
import { assertCdpMethod, assertDelegatedTab, readPodMessage, webUrl, type TabGrant } from "./cdp-policy";
import {
  DEFAULT_POD_URL, podEndpoint, type ConnectionState, type PopupRequest, type PopupResponse,
  type PopupStatus, type Settings,
} from "./messages";

export const WAKE_ALARM = "helm-relay-wake";
const KEEPALIVE_MS = 20_000;
const SESSION_KEY = "helm-tab-control";
const SETTINGS_KEY = "helm-pairing";

interface SavedSession {
  grants: [number, TabGrant][];
  paused: number[];
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : "Unexpected Chrome error";

export class ChromeRelay {
  private settings: Settings = { podUrl: DEFAULT_POD_URL, token: "" };
  private state: ConnectionState = "unpaired";
  private connectionError?: string;
  private socket?: WebSocket;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private retries = 0;
  private nextAttemptAt = 0;
  private pendingPing?: string;
  private generation = 0;
  private settingsGeneration = 0;
  private saved: Promise<unknown> = Promise.resolve();
  private readonly grants = new Map<number, TabGrant>();
  private readonly paused = new Set<number>();
  private readonly revisions = new Map<number, number>();
  private readonly refs = new Map<number, ReadonlyMap<string, ElementReference>>();
  private readonly attaching = new Map<number, Promise<void>>();
  private readonly attached = new Set<number>();
  private readonly detaching = new Map<number, Promise<void>>();
  private readonly active = new Map<number, AbortController>();
  private readonly ready = this.restore();

  private async restore() {
    await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    const [local, session] = await Promise.all([
      chrome.storage.local.get(SETTINGS_KEY), chrome.storage.session.get(SESSION_KEY),
    ]);
    this.settings = (local[SETTINGS_KEY] as Settings | undefined) ?? this.settings;
    const saved = session[SESSION_KEY] as SavedSession | undefined;
    for (const [tabId, grant] of saved?.grants ?? []) this.grants.set(tabId, grant);
    for (const tabId of saved?.paused ?? []) this.paused.add(tabId);
    if (this.settings.token) this.state = "disconnected";
  }

  async wake() {
    await this.ready;
    await this.syncAlarm();
    this.connect();
  }

  /** The alarm restarts this worker to reconnect, so it only runs while there is a pairing that could connect. */
  private async syncAlarm() {
    const wanted = Boolean(this.settings.token) && this.state !== "rejected";
    const armed = Boolean(await chrome.alarms.get(WAKE_ALARM));
    if (wanted && !armed) await chrome.alarms.create(WAKE_ALARM, { periodInMinutes: 0.5 });
    else if (!wanted && armed) await chrome.alarms.clear(WAKE_ALARM);
  }

  private persist() {
    const snapshot: SavedSession = { grants: [...this.grants], paused: [...this.paused] };
    this.saved = this.saved.catch(() => undefined).then(() => chrome.storage.session.set({ [SESSION_KEY]: snapshot }));
    return this.saved;
  }

  private connect() {
    if (this.socket || !this.settings.token || this.state === "rejected" || Date.now() < this.nextAttemptAt) return;
    this.state = "connecting";
    const socket = new WebSocket(this.settings.podUrl);
    this.socket = socket;
    this.pendingPing = undefined;
    const handshakeTimer = setTimeout(() => {
      if (this.socket === socket && this.state === "connecting") socket.close();
    }, KEEPALIVE_MS);

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.send({
        type: "hello",
        protocolVersion: CHROME_EXT_PROTOCOL_VERSION,
        extensionVersion: chrome.runtime.getManifest().version,
        browser: "chrome",
        token: this.settings.token,
      }, socket);
      this.heartbeatTimer = setInterval(() => {
        if (this.socket !== socket || this.state !== "connected") return;
        if (this.pendingPing) {
          socket.close();
          return;
        }
        this.pendingPing = crypto.randomUUID();
        this.send({ type: "ping", nonce: this.pendingPing }, socket);
      }, KEEPALIVE_MS);
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      const message = readPodMessage(data, this.state === "connected");
      if (message) void this.receive(message, socket).catch((error) => {
        if (this.state === "connected") this.send({ type: "error", message: messageOf(error) }, socket);
      });
    };
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      clearTimeout(handshakeTimer);
      if (this.socket !== socket) return;
      this.socket = undefined;
      clearInterval(this.heartbeatTimer);
      this.cancelActive("Helm disconnected");
      if (this.state === "rejected") return;
      this.state = "disconnected";
      this.connectionError = "Pod unavailable";
      const delay = Math.min(60_000, 1_000 * 2 ** Math.min(this.retries++, 6));
      this.nextAttemptAt = Date.now() + delay;
      this.retryTimer = setTimeout(() => this.connect(), delay);
    };
  }

  private send(message: ChromeExtMessage, socket = this.socket) {
    if (socket && socket === this.socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(ChromeExtMessage.parse(message)));
    }
  }

  private async receive(message: NonNullable<ReturnType<typeof readPodMessage>>, socket: WebSocket) {
    switch (message.type) {
      case "auth_ok":
        this.state = "connected";
        this.connectionError = undefined;
        this.retries = 0;
        this.nextAttemptAt = 0;
        for (const tab of await this.delegatedTabs()) {
          this.send({ type: "delegate_tab", tab }, socket);
          if (this.paused.has(tab.tabId)) {
            this.send({ type: "human_takeover", tabId: tab.tabId, initiatedBy: "human", reason: "Human takeover", active: true }, socket);
          }
        }
        break;
      case "auth_failed":
        this.state = "rejected";
        this.connectionError = message.reason;
        socket.close();
        await this.syncAlarm();
        break;
      case "ping":
        this.send({ type: "pong", nonce: message.nonce }, socket);
        break;
      case "pong":
        if (message.nonce === this.pendingPing) this.pendingPing = undefined;
        break;
      case "list_tabs":
        this.send({ type: "tabs", requestId: message.requestId, tabs: await this.delegatedTabs() }, socket);
        break;
      case "revoke_tab":
        await this.revoke(message.tabId, message.reason);
        break;
      case "action":
        await this.execute(message.request, socket);
        break;
      case "human_takeover":
        if (message.active && message.initiatedBy === "agent") {
          await this.takeover(message.tabId, true);
        }
        break;
      case "stop_all":
        await this.stop(message.reason ?? "Emergency stop from pod");
        break;
      case "error":
        this.connectionError = message.message;
        break;
    }
  }

  private async delegatedTabs() {
    const tabs = await Promise.all([...this.grants].map(async ([id, grant]) => {
      const tab = await chrome.tabs.get(id).catch(() => undefined);
      try {
        if (!tab) return undefined;
        assertDelegatedTab(tab, this.grants.get(id) === grant ? grant : undefined, false);
        return this.tabInfo(tab);
      } catch {
        return undefined;
      }
    }));
    return tabs.filter((tab): tab is BrowserTabInfo => Boolean(tab && this.grants.has(tab.tabId)));
  }

  private tabInfo(tab: chrome.tabs.Tab): BrowserTabInfo {
    const grant = this.grants.get(tab.id!);
    return {
      tabId: tab.id!,
      windowId: tab.windowId,
      url: tab.url ?? "",
      title: tab.title ?? "",
      favIconUrl: tab.favIconUrl,
      active: tab.active,
      delegated: Boolean(grant),
      delegatedAt: grant?.delegatedAt,
    };
  }

  private async delegate(tabId: number, managedGroupId?: number, generation = this.generation) {
    const tab = await chrome.tabs.get(tabId);
    const grant = { delegatedAt: new Date().toISOString(), managedGroupId };
    assertDelegatedTab(tab, grant, false);
    if (generation !== this.generation) throw new Error("Delegation was interrupted");
    this.grants.set(tabId, grant);
    await this.persist();
    if (this.state === "connected" && this.grants.get(tabId) === grant) {
      this.send({ type: "delegate_tab", tab: this.tabInfo(tab) });
    }
  }

  private async createManagedTab(windowId?: number, value?: string) {
    const generation = this.generation;
    const url = webUrl(value ?? "https://example.com").href;
    const tab = await chrome.tabs.create({ windowId, url, active: true });
    if (tab.id === undefined) throw new Error("Chrome did not create a tab");
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
    const group = groups.find((candidate) =>
      [...this.grants.values()].some((grant) => grant.managedGroupId === candidate.id));
    const groupId = await chrome.tabs.group({ tabIds: tab.id, groupId: group?.id });
    await chrome.tabGroups.update(groupId, { title: "Helm", color: "blue" });
    await this.delegate(tab.id, groupId, generation);
  }

  private async revoke(tabId: number, reason = "Delegation revoked", notify = false) {
    if (!this.grants.delete(tabId)) return;
    this.revisions.delete(tabId);
    this.paused.delete(tabId);
    if (notify && this.state === "connected") this.send({ type: "revoke_tab", tabId, reason });
    await Promise.all([this.disconnectTab(tabId, reason), this.persist()]);
  }

  private async stop(reason: string, notify = false) {
    ++this.generation;
    this.grants.clear();
    this.paused.clear();
    this.revisions.clear();
    const teardown = this.cancelActive(reason);
    if (notify && this.state === "connected") this.send({ type: "stop_all", reason });
    await Promise.all([teardown, this.persist()]);
  }

  private cancelActive(reason: string) {
    const tabs = new Set([...this.attached, ...this.attaching.keys(), ...this.active.keys()]);
    this.refs.clear();
    return Promise.all([...tabs].map((id) => this.disconnectTab(id, reason)));
  }

  private async takeover(tabId: number, active: boolean, notify = false) {
    if (!this.grants.has(tabId)) throw new Error("Tab has no active delegation");
    if (active) this.paused.add(tabId);
    else this.paused.delete(tabId);
    const reason = active ? "Human takeover" : "Human resumed automation";
    const detached = active ? this.disconnectTab(tabId, reason) : undefined;
    if (notify && this.state === "connected") {
      this.send({ type: "human_takeover", tabId, initiatedBy: "human", reason, active });
    }
    await Promise.all([detached, this.persist()]);
    if (active && this.grants.has(tabId) && this.paused.has(tabId)) {
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab) await chrome.windows.update(tab.windowId, { focused: true });
    }
  }

  private disconnectTab(tabId: number, reason: string): Promise<void> {
    this.refs.delete(tabId);
    this.active.get(tabId)?.abort(new Error(reason));
    const existing = this.detaching.get(tabId);
    if (existing) return existing;
    const detach = (async () => {
      await this.attaching.get(tabId)?.catch(() => undefined);
      if (this.attached.delete(tabId)) await chrome.debugger.detach({ tabId }).catch(() => undefined);
    })().finally(() => this.detaching.delete(tabId));
    this.detaching.set(tabId, detach);
    return detach;
  }

  private async attach(tabId: number, signal: AbortSignal) {
    await this.detaching.get(tabId);
    signal.throwIfAborted();
    if (this.attached.has(tabId)) return;
    const pending = chrome.debugger.attach({ tabId }, "1.3").then(() => {
      this.attached.add(tabId);
    }).finally(() => this.attaching.delete(tabId));
    this.attaching.set(tabId, pending);
    await pending;
  }

  private async execute(request: BrowserActionRequest, socket: WebSocket) {
    const { tabId, id, action } = request;
    const start = performance.now();
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: BrowserActionResult;
    try {
      if (this.active.has(tabId) || this.detaching.has(tabId)) throw new Error("Tab is busy");
      this.active.set(tabId, controller);
      const grant = this.grants.get(tabId);
      const assertAccess = async () => {
        signal.throwIfAborted();
        const tab = await chrome.tabs.get(tabId);
        signal.throwIfAborted();
        assertDelegatedTab(tab, this.grants.get(tabId) === grant ? grant : undefined, this.paused.has(tabId));
        if (this.socket !== socket || this.state !== "connected") throw new Error("Helm disconnected");
        return tab;
      };
      const run = async () => {
        await assertAccess();
        await this.attach(tabId, signal);
        const revision = this.revisions.get(tabId) ?? 0;
        const usesRef = action.kind === "type" || action.kind === "click";
        const assertDocument = () => {
          if ((this.revisions.get(tabId) ?? 0) !== revision) throw new Error("Page changed. Take a fresh ARIA snapshot.");
        };
        const cdp: Cdp = async <T>(method: Parameters<Cdp>[0], params?: Parameters<Cdp>[1]) => {
          await assertAccess();
          if (usesRef) assertDocument();
          assertCdpMethod(method, params);
          if (!this.attached.has(tabId)) throw new Error("Chrome debugger detached");
          const response = await chrome.debugger.sendCommand({ tabId }, method, params);
          signal.throwIfAborted();
          return response as T;
        };
        if (action.kind === "navigate" || action.kind === "snapshot_aria") this.refs.delete(tabId);
        const { refs, ...payload } = await runBrowserAction(action, cdp, this.refs.get(tabId) ?? new Map(), crypto.randomUUID().slice(0, 8));
        const tab = await assertAccess();
        if (refs) {
          assertDocument();
          this.refs.set(tabId, refs);
        }
        return BrowserActionResult.parse({ requestId: id, ok: true, ...payload, url: tab.url, title: tab.title });
      };
      const aborted = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      timer = setTimeout(() => {
        void this.disconnectTab(tabId, "Browser action timed out");
      }, Math.min(request.timeoutMs, 60_000));
      result = await Promise.race([run(), aborted]);
    } catch (error) {
      result = { requestId: id, ok: false, error: messageOf(error) };
    } finally {
      if (timer) clearTimeout(timer);
      if (this.active.get(tabId) === controller) this.active.delete(tabId);
    }
    this.send({ type: "action_result", result: { ...result, durationMs: performance.now() - start } }, socket);
  }

  async tabChanged(tabId: number, change: chrome.tabs.OnUpdatedInfo) {
    await this.ready;
    const grant = this.grants.get(tabId);
    if (!grant) return;
    if (change.url || change.status === "loading") {
      this.refs.delete(tabId);
      this.revisions.set(tabId, (this.revisions.get(tabId) ?? 0) + 1);
    }
    if (grant.managedGroupId !== undefined && change.groupId !== undefined && change.groupId !== grant.managedGroupId) {
      await this.revoke(tabId, "Tab left the Helm group", true);
      return;
    }
    if (change.url) {
      try {
        webUrl(change.url);
      } catch {
        await this.revoke(tabId, "Tab left the web", true);
      }
    }
  }

  async tabRemoved(tabId: number) {
    await this.ready;
    await this.revoke(tabId, "Tab closed", true);
  }

  async debuggerDetached(tabId: number, reason: string) {
    await this.ready;
    this.attached.delete(tabId);
    this.refs.delete(tabId);
    this.active.get(tabId)?.abort(new Error("Chrome debugger detached"));
    if (reason === "canceled_by_user" && !this.detaching.has(tabId)) {
      await this.revoke(tabId, "Debugger stopped in Chrome", true);
    }
  }

  private async pair(settings: Settings) {
    const next = { podUrl: podEndpoint(settings.podUrl), token: settings.token.trim() };
    if (this.settings.podUrl !== next.podUrl || this.settings.token !== next.token) {
      const generation = ++this.settingsGeneration;
      const socket = this.socket;
      this.socket = undefined;
      clearTimeout(this.retryTimer);
      clearInterval(this.heartbeatTimer);
      socket?.close();
      this.settings = next;
      this.state = next.token ? "disconnected" : "unpaired";
      this.connectionError = undefined;
      this.retries = 0;
      this.nextAttemptAt = 0;
      await this.stop("Pairing changed");
      if (generation !== this.settingsGeneration) return;
      await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    } else if (this.state === "rejected") {
      this.state = "disconnected";
    }
    await this.syncAlarm();
    this.connect();
  }

  async popup(request: PopupRequest): Promise<PopupResponse> {
    await this.ready;
    switch (request.kind) {
      case "status": {
        const tab = request.tabId === undefined ? undefined : await chrome.tabs.get(request.tabId).catch(() => undefined);
        const status: PopupStatus = {
          state: this.state,
          endpoint: this.settings.podUrl,
          paired: Boolean(this.settings.token),
          error: this.connectionError,
          current: tab?.id === undefined ? undefined : this.tabInfo(tab),
          delegated: (await this.delegatedTabs()).map((item) => ({ ...item, paused: this.paused.has(item.tabId) })),
        };
        return { ok: true, status };
      }
      case "pair": await this.pair(request.settings); break;
      case "delegate": await this.delegate(request.tabId); break;
      case "managed_tab": await this.createManagedTab(request.windowId, request.url); break;
      case "revoke": await this.revoke(request.tabId, undefined, true); break;
      case "takeover": await this.takeover(request.tabId, request.active, true); break;
      case "stop_all": await this.stop("Emergency stop from Chrome", true); break;
      default: return { ok: false, error: "Unknown popup command" };
    }
    return { ok: true };
  }
}
