import {
  BrowserActionRequest,
  ARDIA_PROTOCOL_VERSION,
  ArdiaMessage,
  HELM_ARDIA_BROWSER,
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
  authToken?: string;
  tabs: Map<number, DelegatedTab>;
  pendingPing?: string;
  pingTimer?: ReturnType<typeof setInterval>;
  helloTimer?: ReturnType<typeof setTimeout>;
}

const KEEPALIVE_MS = 20_000;
const TAB_REQUEST_TIMEOUT_MS = 15_000;

export interface OpenUserTabInput {
  url?: string;
  /** Web App id: opens that app's address. */
  appId?: string;
  /** Bring the tab to the front. Default `false`: never steal the owner's focus or active tab. */
  activate?: boolean;
}

/** The extension shows this in its popup. */
export const RETIRED_EXTENSION = "Helm no longer has a Chrome extension. Remove it: agents use the tabs of the Ardia browser.";
/** For agents: why "user-chrome" fails, and what is left. */
const NOT_CONNECTED = "Ardia is not connected, so there is no browser signed in as the owner. The owner has to open Ardia with Helm turned on in its Settings › Plugins. Pages that need no login work with mode managed-pod.";

type TabOpResult = Extract<ArdiaMessage, { type: "open_tab_result" | "close_tab_result" }>;

/** An action that timed out was often only slow to answer. */
export const MAY_HAVE_WORKED = "It may have worked all the same: look at the page before you do it again.";

export class BrowserError extends Error {
  constructor(
    message: string,
    readonly code: "no_session" | "no_tab" | "human_takeover" | "timeout" | "unavailable" | "stopped" | "failed" = "failed",
  ) {
    super(message);
    this.name = "BrowserError";
  }
}

/**
 * helmd's end of `/ws/chrome-ext`, where Helm's plugin in Ardia connects (apps/desktop/ardia-plugin/src/agents.ts):
 * token `hello` handshake, 20s ping/pong keepalive, delegated-tab tracking, action dispatch with result correlation,
 * human takeover, and stop-all. Agents can only act on tabs they opened or the person handed over.
 */
export class ArdiaHub {
  private readonly sessions = new Map<HubSocket, Session>();
  private readonly pendingActions = new Map<string, {
    sessionId: string;
    tabId: number;
    resolve(r: BrowserActionResult): void;
    reject(e: Error): void;
  }>();
  /** `open_tab` / `close_tab` requests awaiting their `*_result`. */
  private readonly pendingTabOps = new Map<string, {
    sessionId: string;
    type: TabOpResult["type"];
    resolve(result: TabOpResult): void;
    reject(e: Error): void;
  }>();

  constructor(
    private readonly opts: {
      podId: PodId;
      /** Accepted tokens: the plugin's own, and the owner's. */
      tokens: () => string[];
      logger: Logger;
      /** A Web App's address. */
      appUrl?: (appId: string) => string | undefined;
      keepaliveMs?: number;
    },
  ) {}

  private send(session: Session, message: ArdiaMessage): void {
    try {
      session.socket.send(JSON.stringify(ArdiaMessage.parse(message)));
    } catch (e) {
      this.opts.logger.warn("ardia plugin send failed", { error: (e as Error).message });
    }
  }

  /** Close any session that authenticated specifically with `token` (leaving `chromeToken` sessions untouched). */
  disconnectByToken(token: string): void {
    for (const [socket, session] of this.sessions) {
      if (session.authed && session.authToken && safeEqual(session.authToken, token)) {
        try { socket.close(4004, "Main key rotated"); } catch { /* closing */ }
      }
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
    this.rejectActions(session.id, new BrowserError("Ardia disconnected", "unavailable"));
    for (const [id, pending] of this.pendingTabOps) {
      if (pending.sessionId !== session.id) continue;
      this.pendingTabOps.delete(id);
      pending.reject(new BrowserError("Ardia disconnected", "unavailable"));
    }
  }

  message(socket: HubSocket, raw: string | Buffer): void {
    const session = this.sessions.get(socket);
    if (!session) return;
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    if (text.length > 8_000_000) return;
    let msg: ArdiaMessage;
    try {
      msg = ArdiaMessage.parse(JSON.parse(text));
    } catch {
      if (session.authed) this.send(session, { type: "error", message: "invalid frame" });
      return;
    }
    if (!session.authed) {
      if (msg.type !== "hello") {
        socket.close(4002, "hello required");
        return;
      }
      if (msg.protocolVersion !== ARDIA_PROTOCOL_VERSION) {
        this.send(session, { type: "auth_failed", reason: `unsupported protocol ${msg.protocolVersion}` });
        socket.close(4003, "protocol");
        return;
      }
      if (msg.browser !== HELM_ARDIA_BROWSER) {
        this.send(session, { type: "auth_failed", reason: RETIRED_EXTENSION });
        socket.close(4004, "auth");
        return;
      }
      if (!this.opts.tokens().some((t) => safeEqual(t, msg.token))) {
        this.send(session, { type: "auth_failed", reason: "invalid token" });
        socket.close(4004, "auth");
        return;
      }
      clearTimeout(session.helloTimer);
      session.authed = true;
      session.authToken = msg.token;
      this.send(session, { type: "auth_ok", podId: this.opts.podId, sessionId: session.id });
      session.pingTimer = setInterval(() => {
        if (session.pendingPing) {
          socket.close(4005, "keepalive timeout");
          return;
        }
        session.pendingPing = crypto.randomUUID();
        this.send(session, { type: "ping", nonce: session.pendingPing });
      }, this.opts.keepaliveMs ?? KEEPALIVE_MS);
      return;
    }

    switch (msg.type) {
      case "ping":
        this.send(session, { type: "pong", nonce: msg.nonce });
        break;
      case "pong":
        if (msg.nonce === session.pendingPing) session.pendingPing = undefined;
        break;
      case "delegate_tab":
        session.tabs.set(msg.tab.tabId, {
          ...msg.tab, delegated: true, sessionId: session.id, paused: session.tabs.get(msg.tab.tabId)?.paused ?? false,
        });
        break;
      case "revoke_tab":
        session.tabs.delete(msg.tabId);
        this.rejectActions(session.id, new BrowserError(msg.reason ?? "Delegation revoked"), msg.tabId);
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
        break;
      }
      case "stop_all":
        session.tabs.clear();
        this.rejectActions(session.id, new BrowserError(msg.reason ?? "Emergency stop", "stopped"));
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
        this.opts.logger.warn("ardia plugin error", { message: msg.message });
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

  /** Whether Ardia is connected, so that tabs signed in as the owner can be opened. */
  get connected(): boolean {
    return [...this.sessions.values()].some((s) => s.authed);
  }

  status(): { connected: boolean; sessions: { id: string; tabs: number }[]; delegatedTabs: number } {
    const sessions = [...this.sessions.values()]
      .filter((s) => s.authed)
      .map((s) => ({ id: s.id, tabs: s.tabs.size }));
    return { connected: sessions.length > 0, sessions, delegatedTabs: sessions.reduce((n, s) => n + s.tabs, 0) };
  }

  tabs(): DelegatedTab[] {
    return [...this.sessions.values()].filter((s) => s.authed).flatMap((s) => [...s.tabs.values()]);
  }

  private sessionForTab(tabId: number, sessionId?: string): Session | undefined {
    const matches = [...this.sessions.values()].filter((s) => s.authed && s.tabs.has(tabId) && (sessionId === undefined || s.id === sessionId));
    return matches.length === 1 ? matches[0] : undefined;
  }

  assertConnected(): void {
    if (!this.connected) throw new BrowserError(NOT_CONNECTED, "no_session");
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
        reject(new BrowserError(`browser action timed out. ${MAY_HAVE_WORKED}`, "timeout"));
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

  private tabRequest<T extends TabOpResult["type"]>(
    session: Session,
    message: Extract<ArdiaMessage, { type: "open_tab" | "close_tab" }>,
    type: T,
  ): Promise<Extract<TabOpResult, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTabOps.delete(message.requestId);
        reject(new BrowserError(`${message.type} timed out`, "timeout"));
      }, TAB_REQUEST_TIMEOUT_MS);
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
   * Open a tab in the owner's own browser (Ardia) for an agent: in the background (unless `activate`), signed in
   * with the owner's sessions. The new tab is delegated right away.
   */
  async openTab(input: OpenUserTabInput): Promise<DelegatedTab> {
    this.assertConnected();
    const session = [...this.sessions.values()].filter((s) => s.authed).at(-1)!;
    let url = input.url?.trim() || (input.appId && this.opts.appUrl?.(input.appId));
    if (input.appId && !url) throw new BrowserError(`Unknown Web App ${input.appId}`);
    // The plugin takes only whole addresses.
    if (url && !/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(url)) url = `${/^(localhost|127\.|\[)/i.test(url) ? "http" : "https"}://${url}`;
    const requestId = crypto.randomUUID();
    const result = await this.tabRequest(session, {
      type: "open_tab", requestId, ...(url && { url }), activate: input.activate === true,
    }, "open_tab_result");
    if (!result.ok || !result.tab) throw new BrowserError(result.error ?? "The browser could not open the tab");
    const tab: DelegatedTab = {
      ...result.tab, delegated: true, sessionId: session.id, paused: session.tabs.get(result.tab.tabId)?.paused ?? false,
    };
    session.tabs.set(tab.tabId, tab);
    return { ...tab };
  }

  /** Close a tab an agent opened (the browser refuses the owner's own tabs). */
  async closeTab(tabId: number): Promise<{ ok: true; tabId: number }> {
    const session = this.sessionForTab(tabId);
    if (!session) throw new BrowserError(`tab ${tabId} is not delegated to Helm`, "no_tab");
    const result = await this.tabRequest(session, { type: "close_tab", requestId: crypto.randomUUID(), tabId }, "close_tab_result");
    if (!result.ok) throw new BrowserError(result.error ?? "The browser could not close the tab");
    if (session.tabs.delete(tabId)) {
      this.rejectActions(session.id, new BrowserError("Tab was closed"), tabId);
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

  stopAll(reason = "Emergency stop from Helm"): void {
    for (const s of this.sessions.values()) {
      if (!s.authed) continue;
      s.tabs.clear();
      this.send(s, { type: "stop_all", reason });
    }
    for (const [id, p] of this.pendingActions) {
      this.pendingActions.delete(id);
      p.reject(new BrowserError(reason, "stopped"));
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
