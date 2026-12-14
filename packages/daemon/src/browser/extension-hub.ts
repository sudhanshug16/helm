import {
  BrowserActionRequest,
  CHROME_EXT_PROTOCOL_VERSION,
  ChromeExtMessage,
  HELM_DESKTOP_BROWSER,
  newId,
  type BrowserActionResult,
  type BrowserTabInfo,
  type PodId,
} from "@helm/protocol";
import { safeEqual } from "../util/crypto";
import type { Logger } from "../util/log";

/** Minimal socket surface (Bun `ServerWebSocket` satisfies it). */
export interface HubSocket {
  send(data: string): unknown;
  close(code?: number, reason?: string): void;
}

export interface DelegatedTab extends BrowserTabInfo {
  sessionId: string;
  paused: boolean;
}

interface Session {
  id: string;
  socket: HubSocket;
  authed: boolean;
  extensionVersion?: string;
  browser?: string;
  profileLabel?: string;
  tabs: Map<number, DelegatedTab>;
  pendingPing?: string;
  pingTimer?: ReturnType<typeof setInterval>;
  helloTimer?: ReturnType<typeof setTimeout>;
}

export type HubEvent =
  | { type: "session"; sessionId: string; connected: boolean }
  | { type: "tab_delegated" | "tab_revoked"; tabId: number; sessionId: string }
  | { type: "takeover"; tabId: number; active: boolean; initiatedBy: "agent" | "human" }
  | { type: "stop_all"; reason?: string };

const KEEPALIVE_MS = 20_000;
const TAB_REQUEST_TIMEOUT_MS = 15_000;

export interface OpenUserTabInput {
  url?: string;
  /** Web App id; with `newTab` a fresh sub-tab of it (sharing its logged-in session) instead of the app's own tab. */
  appId?: string;
  newTab?: boolean;
  /** Bring the tab to the front. Default `false`: never steal the owner's focus or active tab. */
  activate?: boolean;
}

type TabOpResult = Extract<ChromeExtMessage, { type: "open_tab_result" | "close_tab_result" }>;

export class BrowserError extends Error {
  constructor(
    message: string,
    readonly code: "no_session" | "no_tab" | "human_takeover" | "timeout" | "unavailable" | "failed" = "failed",
  ) {
    super(message);
    this.name = "BrowserError";
  }
}

/**
 * helmd side of `/ws/chrome-ext` (see apps/chrome-extension relay): token
 * `hello` handshake, 20s ping/pong keepalive, delegated-tab tracking,
 * action dispatch with result correlation, human takeover, and stop-all.
 * Agents can only act on tabs the user explicitly delegated.
 */
export class ExtensionHub {
  private readonly sessions = new Map<HubSocket, Session>();
  private readonly pendingActions = new Map<string, {
    sessionId: string;
    tabId: number;
    resolve(r: BrowserActionResult): void;
    reject(e: Error): void;
  }>();
  private readonly pendingLists = new Map<string, { sessionId: string; finish(): void }>();
  /** `open_tab` / `close_tab` requests awaiting their `*_result`. */
  private readonly pendingTabOps = new Map<string, {
    sessionId: string;
    type: TabOpResult["type"];
    resolve(result: TabOpResult): void;
    reject(e: Error): void;
  }>();
  private readonly listeners = new Set<(e: HubEvent) => void>();

  constructor(
    private readonly opts: {
      podId: PodId;
      /** Accepted pairing tokens (Chrome token; owner token also accepted). */
      tokens: () => string[];
      logger: Logger;
      keepaliveMs?: number;
    },
  ) {}

  onEvent(fn: (e: HubEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: HubEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        // ignore
      }
    }
  }

  private send(session: Session, message: ChromeExtMessage): void {
    try {
      session.socket.send(JSON.stringify(ChromeExtMessage.parse(message)));
    } catch (e) {
      this.opts.logger.warn("chrome-ext send failed", { error: (e as Error).message });
    }
  }

  open(socket: HubSocket): void {
    const session: Session = { id: `chs_${newId("command").slice(4)}`, socket, authed: false, tabs: new Map() };
    session.helloTimer = setTimeout(() => {
      if (!session.authed) socket.close(4001, "hello timeout");
    }, 10_000);
    this.sessions.set(socket, session);
  }

  close(socket: HubSocket): void {
    const session = this.sessions.get(socket);
    if (!session) return;
    this.sessions.delete(socket);
    clearInterval(session.pingTimer);
    clearTimeout(session.helloTimer);
    this.rejectActions(session.id, new BrowserError("Chrome extension disconnected", "unavailable"));
    for (const [id, pending] of this.pendingTabOps) {
      if (pending.sessionId !== session.id) continue;
      this.pendingTabOps.delete(id);
      pending.reject(new BrowserError("Chrome extension disconnected", "unavailable"));
    }
    for (const [id, pending] of this.pendingLists) {
      if (pending.sessionId !== session.id) continue;
      this.pendingLists.delete(id);
      pending.finish();
    }
    if (session.authed) this.emit({ type: "session", sessionId: session.id, connected: false });
  }

  message(socket: HubSocket, raw: string | Buffer): void {
    const session = this.sessions.get(socket);
    if (!session) return;
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    if (text.length > 8_000_000) return;
    let msg: ChromeExtMessage;
    try {
      msg = ChromeExtMessage.parse(JSON.parse(text));
    } catch {
      if (session.authed) this.send(session, { type: "error", message: "invalid frame" });
      return;
    }
    if (!session.authed) {
      if (msg.type !== "hello") {
        socket.close(4002, "hello required");
        return;
      }
      if (msg.protocolVersion !== CHROME_EXT_PROTOCOL_VERSION) {
        this.send(session, { type: "auth_failed", reason: `unsupported protocol ${msg.protocolVersion}` });
        socket.close(4003, "protocol");
        return;
      }
      if (!this.opts.tokens().some((t) => safeEqual(t, msg.token))) {
        this.send(session, { type: "auth_failed", reason: "invalid pairing token" });
        socket.close(4004, "auth");
        return;
      }
      clearTimeout(session.helloTimer);
      session.authed = true;
      session.extensionVersion = msg.extensionVersion;
      session.browser = msg.browser;
      session.profileLabel = msg.profileLabel;
      this.send(session, { type: "auth_ok", podId: this.opts.podId, sessionId: session.id });
      session.pingTimer = setInterval(() => {
        if (session.pendingPing) {
          socket.close(4005, "keepalive timeout");
          return;
        }
        session.pendingPing = crypto.randomUUID();
        this.send(session, { type: "ping", nonce: session.pendingPing });
      }, this.opts.keepaliveMs ?? KEEPALIVE_MS);
      this.emit({ type: "session", sessionId: session.id, connected: true });
      return;
    }

    switch (msg.type) {
      case "ping":
        this.send(session, { type: "pong", nonce: msg.nonce });
        break;
      case "pong":
        if (msg.nonce === session.pendingPing) session.pendingPing = undefined;
        break;
      case "tabs": {
        const pending = this.pendingLists.get(msg.requestId);
        if (pending?.sessionId !== session.id) break;
        for (const t of msg.tabs) {
          const prev = session.tabs.get(t.tabId);
          if (t.delegated) session.tabs.set(t.tabId, { ...t, sessionId: session.id, paused: prev?.paused ?? false });
        }
        this.pendingLists.delete(msg.requestId);
        pending.finish();
        break;
      }
      case "delegate_tab":
        session.tabs.set(msg.tab.tabId, {
          ...msg.tab, delegated: true, sessionId: session.id, paused: session.tabs.get(msg.tab.tabId)?.paused ?? false,
        });
        this.emit({ type: "tab_delegated", tabId: msg.tab.tabId, sessionId: session.id });
        break;
      case "revoke_tab":
        session.tabs.delete(msg.tabId);
        this.rejectActions(session.id, new BrowserError(msg.reason ?? "Delegation revoked"), msg.tabId);
        this.emit({ type: "tab_revoked", tabId: msg.tabId, sessionId: session.id });
        break;
      case "action_result": {
        const p = this.pendingActions.get(msg.result.requestId);
        if (p?.sessionId === session.id) {
          this.pendingActions.delete(msg.result.requestId);
          const tab = session.tabs.get(p.tabId);
          if (tab && msg.result.url) tab.url = msg.result.url;
          if (tab && msg.result.title) tab.title = msg.result.title;
          p.resolve(msg.result);
        }
        break;
      }
      case "human_takeover": {
        const tab = session.tabs.get(msg.tabId);
        if (tab) tab.paused = msg.active;
        if (msg.active) this.rejectActions(session.id, new BrowserError("Human takeover is active", "human_takeover"), msg.tabId);
        this.emit({ type: "takeover", tabId: msg.tabId, active: msg.active, initiatedBy: msg.initiatedBy });
        break;
      }
      case "stop_all":
        session.tabs.clear();
        this.rejectActions(session.id, new BrowserError(msg.reason ?? "Emergency stop"));
        this.emit({ type: "stop_all", reason: msg.reason });
        break;
      case "open_tab_result":
      case "close_tab_result": {
        const p = this.pendingTabOps.get(msg.requestId);
        if (p?.sessionId === session.id && p.type === msg.type) {
          this.pendingTabOps.delete(msg.requestId);
          p.resolve(msg);
        }
        break;
      }
      case "error":
        if (msg.requestId) {
          const p = this.pendingActions.get(msg.requestId);
          if (p?.sessionId === session.id) {
            this.pendingActions.delete(msg.requestId);
            p.reject(new BrowserError(msg.message));
          }
          const op = this.pendingTabOps.get(msg.requestId);
          if (op?.sessionId === session.id) {
            this.pendingTabOps.delete(msg.requestId);
            op.reject(new BrowserError(msg.message));
          }
        }
        this.opts.logger.warn("chrome-ext error", { message: msg.message });
        break;
      default:
        break;
    }
  }

  private rejectActions(sessionId: string, error: BrowserError, tabId?: number): void {
    for (const [id, p] of this.pendingActions) {
      if (p.sessionId === sessionId && (tabId === undefined || p.tabId === tabId)) {
        this.pendingActions.delete(id);
        p.reject(error);
      }
    }
  }

  /* ------------------------------ queries ------------------------------- */

  get connected(): boolean {
    return [...this.sessions.values()].some((s) => s.authed);
  }

  status(): { connected: boolean; sessions: { id: string; browser?: string; extensionVersion?: string; profileLabel?: string; tabs: number }[]; delegatedTabs: number } {
    const sessions = [...this.sessions.values()]
      .filter((s) => s.authed)
      .map((s) => ({ id: s.id, browser: s.browser, extensionVersion: s.extensionVersion, profileLabel: s.profileLabel, tabs: s.tabs.size }));
    return { connected: sessions.length > 0, sessions, delegatedTabs: sessions.reduce((n, s) => n + s.tabs, 0) };
  }

  tabs(): DelegatedTab[] {
    return [...this.sessions.values()].filter((s) => s.authed).flatMap((s) => [...s.tabs.values()]);
  }

  /** Ask every connected extension for its delegated tabs (refreshes the cache). */
  async refreshTabs(timeoutMs = 3000): Promise<DelegatedTab[]> {
    const waits = [...this.sessions.values()]
      .filter((s) => s.authed)
      .map(
        (s) =>
          new Promise<void>((resolve) => {
            const requestId = crypto.randomUUID();
            const timer = setTimeout(() => {
              this.pendingLists.delete(requestId);
              resolve();
            }, timeoutMs);
            this.pendingLists.set(requestId, { sessionId: s.id, finish: () => {
              clearTimeout(timer);
              resolve();
            } });
            this.send(s, { type: "list_tabs", requestId });
          }),
      );
    await Promise.all(waits);
    return this.tabs();
  }

  private sessionForTab(tabId: number, sessionId?: string): Session | undefined {
    const matches = [...this.sessions.values()].filter((s) => s.authed && s.tabs.has(tabId) && (sessionId === undefined || s.id === sessionId));
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** Pick a delegated, non-paused tab (explicit `tabId` or the first available). */
  pickTab(tabId?: number): DelegatedTab | undefined {
    const tabs = this.tabs();
    if (tabId !== undefined) return this.sessionForTab(tabId)?.tabs.get(tabId);
    return tabs.find((t) => !t.paused && t.active) ?? tabs.find((t) => !t.paused);
  }

  async action(input: Omit<BrowserActionRequest, "id"> & { id?: BrowserActionRequest["id"] }, sessionId?: string): Promise<BrowserActionResult> {
    const request = BrowserActionRequest.parse({ ...input, id: input.id ?? newId("browserAction") });
    const session = this.sessionForTab(request.tabId, sessionId);
    if (!session) throw new BrowserError(`tab ${request.tabId} is not delegated to Helm`, "no_tab");
    const tab = session.tabs.get(request.tabId)!;
    if (tab.paused) throw new BrowserError("Human takeover is active on this tab", "human_takeover");
    if (this.pendingActions.has(request.id)) throw new BrowserError("Browser action is already pending");
    return new Promise<BrowserActionResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingActions.delete(request.id);
        reject(new BrowserError("browser action timed out", "timeout"));
      }, request.timeoutMs + 5000);
      this.pendingActions.set(request.id, {
        sessionId: session.id,
        tabId: request.tabId,
        resolve: (r) => (clearTimeout(timer), resolve(r)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.send(session, { type: "action", request });
    });
  }

  /** Whether a Helm Desktop (whose tabs share the owner's logged-in sessions) is connected. */
  get desktopConnected(): boolean {
    return this.desktopSession() !== undefined;
  }

  /** The most recently connected Helm Desktop session (or `sessionId`, if it is one). */
  private desktopSession(sessionId?: string): Session | undefined {
    return [...this.sessions.values()]
      .filter((s) => s.authed && s.browser === HELM_DESKTOP_BROWSER && (sessionId === undefined || s.id === sessionId))
      .at(-1);
  }

  private tabRequest<T extends TabOpResult["type"]>(
    session: Session,
    message: Extract<ChromeExtMessage, { type: "open_tab" | "close_tab" }>,
    type: T,
    timeoutMs: number,
  ): Promise<Extract<TabOpResult, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTabOps.delete(message.requestId);
        reject(new BrowserError(`${message.type} timed out`, "timeout"));
      }, timeoutMs);
      this.pendingTabOps.set(message.requestId, {
        sessionId: session.id,
        type,
        resolve: (r) => (clearTimeout(timer), resolve(r as Extract<TabOpResult, { type: T }>)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.send(session, message);
    });
  }

  /**
   * Open a tab in the owner's Helm Desktop for an agent: in the background (unless `activate`), signed in
   * with the owner's sessions. `appId` + `newTab` gives a fresh sub-tab of that Web App without touching
   * the owner's own app tab. The new tab is delegated right away.
   */
  async openTab(input: OpenUserTabInput, opts: { sessionId?: string; timeoutMs?: number } = {}): Promise<DelegatedTab> {
    const session = this.desktopSession(opts.sessionId);
    if (!session) throw new BrowserError("No Helm Desktop is connected to open a user-chrome tab", "no_session");
    const requestId = crypto.randomUUID();
    const result = await this.tabRequest(session, {
      type: "open_tab", requestId,
      ...(input.url && { url: input.url }), ...(input.appId && { appId: input.appId }), ...(input.newTab && { newTab: true }),
      activate: input.activate === true,
    }, "open_tab_result", opts.timeoutMs ?? TAB_REQUEST_TIMEOUT_MS);
    if (!result.ok || !result.tab) throw new BrowserError(result.error ?? "Helm Desktop could not open the tab");
    const tab: DelegatedTab = {
      ...result.tab, delegated: true, sessionId: session.id, paused: session.tabs.get(result.tab.tabId)?.paused ?? false,
    };
    session.tabs.set(tab.tabId, tab);
    this.emit({ type: "tab_delegated", tabId: tab.tabId, sessionId: session.id });
    return { ...tab };
  }

  /** Close a Helm Desktop tab an agent opened (Helm Desktop refuses the owner's own tabs). */
  async closeTab(tabId: number, opts: { sessionId?: string; timeoutMs?: number } = {}): Promise<{ ok: true; tabId: number }> {
    const session = this.sessionForTab(tabId, opts.sessionId);
    if (!session) throw new BrowserError(`tab ${tabId} is not delegated to Helm`, "no_tab");
    if (session.browser !== HELM_DESKTOP_BROWSER) {
      throw new BrowserError("Only tabs agents opened in Helm Desktop can be closed via user-chrome", "unavailable");
    }
    const result = await this.tabRequest(session, { type: "close_tab", requestId: crypto.randomUUID(), tabId }, "close_tab_result", opts.timeoutMs ?? TAB_REQUEST_TIMEOUT_MS);
    if (!result.ok) throw new BrowserError(result.error ?? "Helm Desktop could not close the tab");
    if (session.tabs.delete(tabId)) {
      this.rejectActions(session.id, new BrowserError("Tab was closed"), tabId);
      this.emit({ type: "tab_revoked", tabId, sessionId: session.id });
    }
    return { ok: true, tabId };
  }

  /** Agent asks the human to take over (captcha / login): focuses the tab and pauses automation. */
  requestTakeover(tabId: number, reason: string): void {
    const session = this.sessionForTab(tabId);
    if (!session) throw new BrowserError(`tab ${tabId} is not delegated to Helm`, "no_tab");
    const tab = session.tabs.get(tabId)!;
    tab.paused = true;
    this.send(session, { type: "human_takeover", tabId, initiatedBy: "agent", reason, active: true });
    this.rejectActions(session.id, new BrowserError("Human takeover is active", "human_takeover"), tabId);
  }

  revoke(tabId: number, reason = "Released by Helm"): void {
    const session = this.sessionForTab(tabId);
    if (!session) return;
    session.tabs.delete(tabId);
    this.rejectActions(session.id, new BrowserError(reason), tabId);
    this.send(session, { type: "revoke_tab", tabId, reason });
  }

  stopAll(reason = "Emergency stop from Helm"): void {
    for (const s of this.sessions.values()) {
      if (!s.authed) continue;
      s.tabs.clear();
      this.send(s, { type: "stop_all", reason });
    }
    for (const [id, p] of this.pendingActions) {
      this.pendingActions.delete(id);
      p.reject(new BrowserError(reason));
    }
  }

  shutdown(): void {
    for (const s of [...this.sessions.values()]) {
      this.close(s.socket);
      try {
        s.socket.close(1001, "daemon stopping");
      } catch {
        // ignore
      }
    }
  }
}
