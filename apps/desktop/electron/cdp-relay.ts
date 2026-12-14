/**
 * Loopback-only, policy-filtered CDP relay that lets `playwright-core`'s
 * `chromium.connectOverCDP()` drive Helm Desktop's `WebContentsView` tabs.
 *
 * Electron exposes no browser-level DevTools endpoint for embedded views, only
 * a per-`webContents` debugger. This relay speaks the browser-level half of the
 * protocol itself (`Browser.getVersion`, `Target.*` auto-attach / discovery)
 * and virtualizes every registered tab as a `page` target with its own flat
 * session. Session-scoped commands are forwarded to that tab's debugger;
 * debugger events come back tagged with the session.
 *
 * Security: the server binds `127.0.0.1` on an ephemeral port behind a random
 * per-process secret path, refuses browser-originated requests (any `Origin`),
 * and never forwards a cookie / storage / download method
 * ({@link isBlockedCdpMethod}): agents drive pages, they never lift sessions.
 *
 * Electron-free: the tab debugger is injectable ({@link RelayDebugger}), so
 * unit tests run against fakes or a real headless Chromium page target.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

/* ------------------------------------------------------------------------ */
/* Policy                                                                     */
/* ------------------------------------------------------------------------ */

/** Exact CDP methods the relay refuses on any session. */
export const BLOCKED_CDP_METHODS: ReadonlySet<string> = new Set([
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
  "Storage.clearDataForOrigin",
  "Storage.clearDataForStorageKey",
  "Storage.getStorageKeyForFrame",
  "Storage.getStorageKey",
  "Storage.getSharedStorageEntries",
  "Storage.getInterestGroupDetails",
  "Storage.getTrustTokens",
  "Storage.clearTrustTokens",
  "Browser.getCookies",
  "Browser.setCookies",
  "Browser.clearCookies",
  "Browser.setDownloadBehavior",
  "Browser.getHistograms",
  "Browser.getHistogram",
  "Page.setDownloadBehavior",
]);

/** Whole CDP domains the relay refuses (web storage, IndexedDB, Cache Storage). */
export const BLOCKED_CDP_DOMAINS: ReadonlySet<string> = new Set(["DOMStorage", "IndexedDB", "CacheStorage"]);

/** Whether Helm's policy forbids `method` (cookie / storage reads or writes, download redirection). */
export function isBlockedCdpMethod(method: string): boolean {
  if (BLOCKED_CDP_METHODS.has(method)) return true;
  const domain = method.split(".", 1)[0] ?? "";
  return BLOCKED_CDP_DOMAINS.has(domain);
}

export const blockedMethodMessage = (method: string) => `CDP method ${method} is blocked by Helm policy`;

/* ------------------------------------------------------------------------ */
/* Tabs                                                                       */
/* ------------------------------------------------------------------------ */

/** The subset of Electron's `webContents.debugger` the relay uses. */
export interface RelayDebugger {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  detach(): void;
  sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  /** `message`: (event, method, params, sessionId); `detach`: (event, reason). */
  on(event: "message" | "detach", listener: (...args: any[]) => void): unknown;
  removeListener(event: "message" | "detach", listener: (...args: any[]) => void): unknown;
}

export interface RelayTab {
  tabId: number;
  debugger: RelayDebugger;
  url(): string;
  title(): string;
}

export const BROWSER_CONTEXT_ID = "helm-browser";
export const BROWSER_TARGET_ID = "helm-browser-target";
export const targetIdFor = (tabId: number) => `helm-tab-${tabId}`;
export const tabIdFromTargetId = (targetId: unknown): number | undefined => {
  const match = typeof targetId === "string" ? /^helm-tab-(\d+)$/.exec(targetId) : null;
  return match ? Number(match[1]) : undefined;
};

export interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
  canAccessOpener: boolean;
  browserContextId?: string;
}

type Json = Record<string, unknown>;
interface CdpRequest { id: number; method: string; params?: Json; sessionId?: string }

class CdpError extends Error {
  constructor(message: string, readonly code = -32601) {
    super(message);
  }
}

interface TabEntry {
  tab: RelayTab;
  /** The relay attached the debugger itself (so it detaches it once no client uses the tab). */
  relayAttached: boolean;
  /** Visible to clients as a target. Hidden tabs are registered but not yet handed to Playwright. */
  exposed: boolean;
  /** A client command reached this tab's debugger since it was last exposed. */
  forwarded: boolean;
  onMessage: (...args: any[]) => void;
  onDetach: (...args: any[]) => void;
}

interface ClientSession {
  sessionId: string;
  tabId: number;
  /** Browser session (`Target.attachToBrowserTarget`) that owns this session; events about it go there. */
  parent?: string;
}

/* ------------------------------------------------------------------------ */
/* Minimal RFC 6455 server-side WebSocket                                     */
/* ------------------------------------------------------------------------ */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

export function websocketAccept(key: string): string {
  return createHash("sha1").update(key + WS_GUID).digest("base64");
}

/** Encode one unmasked server frame. */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 0x10000) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

/**
 * Server half of a WebSocket: parses (masked) client frames, reassembles
 * fragmented messages, answers ping / close.
 */
export class WsConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private fragmentBytes = 0;
  closed = false;
  onMessage: (text: string) => void = () => {};
  onClose: () => void = () => {};

  constructor(private readonly socket: Socket) {
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("end", () => this.finish());
    socket.on("close", () => this.finish());
    socket.on("error", () => this.finish());
  }

  send(text: string): void {
    if (this.closed) return;
    this.socket.write(encodeFrame(0x1, Buffer.from(text, "utf8")));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    try { this.socket.write(encodeFrame(0x8, payload)); } catch { /* socket gone */ }
    this.socket.end();
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.onClose();
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (!this.closed) {
      const frame = this.parse();
      if (!frame) return;
      this.handle(frame.fin, frame.opcode, frame.payload);
    }
  }

  private parse(): { fin: boolean; opcode: number; payload: Buffer } | undefined {
    const buf = this.buffer;
    if (buf.length < 2) return undefined;
    const fin = (buf[0]! & 0x80) !== 0;
    const opcode = buf[0]! & 0x0f;
    const masked = (buf[1]! & 0x80) !== 0;
    let len = buf[1]! & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return undefined;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return undefined;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE_BYTES)) {
        this.close(1009, "Message too big");
        return undefined;
      }
      len = Number(big);
      offset = 10;
    }
    if (!masked) {
      // RFC 6455 §5.1: clients MUST mask every frame.
      this.close(1002, "Client frames must be masked");
      return undefined;
    }
    if (buf.length < offset + 4 + len) return undefined;
    const mask = buf.subarray(offset, offset + 4);
    const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!;
    this.buffer = buf.subarray(offset + 4 + len);
    return { fin, opcode, payload };
  }

  private handle(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case 0x0: // continuation
        if (!this.fragmentOpcode) return this.close(1002, "Unexpected continuation frame");
        this.pushFragment(payload);
        if (fin) this.deliver();
        return;
      case 0x1: // text
      case 0x2: // binary
        if (this.fragmentOpcode) return this.close(1002, "Expected continuation frame");
        this.fragmentOpcode = opcode;
        this.pushFragment(payload);
        if (fin) this.deliver();
        return;
      case 0x8: // close
        this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
        return;
      case 0x9: // ping
        if (!this.closed) this.socket.write(encodeFrame(0xa, payload));
        return;
      case 0xa: // pong
        return;
      default:
        this.close(1002, "Unknown opcode");
    }
  }

  private pushFragment(payload: Buffer): void {
    this.fragmentBytes += payload.length;
    if (this.fragmentBytes > MAX_MESSAGE_BYTES) return this.close(1009, "Message too big");
    this.fragments.push(payload);
  }

  private deliver(): void {
    const data = Buffer.concat(this.fragments);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.fragmentBytes = 0;
    this.onMessage(data.toString("utf8"));
  }
}

/* ------------------------------------------------------------------------ */
/* Relay                                                                      */
/* ------------------------------------------------------------------------ */

export interface CdpRelayOptions {
  /** Chrome version string for `Browser.getVersion` (e.g. `process.versions.chrome`). */
  chromeVersion?: string;
  userAgent?: string;
  /** Called on `Target.activateTarget` so the host can surface the tab. */
  onActivate?(tabId: number): void;
  log?(message: string): void;
  /** Every client command as received (diagnostics / tests), before the policy check. */
  onClientCommand?(method: string, sessionId?: string): void;
  /** Every debugger event of an exposed tab (root and child sessions), e.g. for dialog tracking. */
  onTabEvent?(tabId: number, method: string, params: Record<string, unknown>, sessionId?: string): void;
}

class RelayClient {
  autoAttach = false;
  discover = false;
  /** Virtual session id → tab. */
  readonly sessions = new Map<string, ClientSession>();
  /** Extra browser-level sessions (`Target.attachToBrowserTarget`, used by `newCDPSession`). */
  readonly browserSessions = new Set<string>();
  constructor(readonly ws: WsConnection) {}

  send(message: Json): void {
    this.ws.send(JSON.stringify(message));
  }

  sessionsFor(tabId: number): ClientSession[] {
    return [...this.sessions.values()].filter((session) => session.tabId === tabId);
  }
}

export class CdpRelay {
  private server?: Server;
  private starting?: Promise<string>;
  private readonly secret = randomBytes(24).toString("hex");
  private port = 0;
  private readonly tabs = new Map<number, TabEntry>();
  private readonly clients = new Set<RelayClient>();
  /** Real child sessions (OOPIFs, workers) reported by a tab debugger → owning tab. */
  private readonly childSessions = new Map<string, number>();
  /** Child sessions reported with `waitingForDebugger: true` that nobody resumed yet. */
  private readonly waitingChildren = new Set<string>();
  private sessionCounter = 0;

  constructor(private readonly opts: CdpRelayOptions = {}) {}

  /** `ws://127.0.0.1:<port>/cdp/<secret>` once started. */
  get wsUrl(): string {
    if (!this.server) throw new Error("CDP relay is not running");
    return `ws://127.0.0.1:${this.port}${this.basePath}`;
  }

  get httpUrl(): string {
    return this.wsUrl.replace(/^ws:/, "http:");
  }

  get running(): boolean {
    return !!this.server;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private get basePath(): string {
    return `/cdp/${this.secret}`;
  }

  /** Start listening (idempotent); resolves the WebSocket URL. */
  start(): Promise<string> {
    if (this.server) return Promise.resolve(this.wsUrl);
    if (this.starting) return this.starting;
    this.starting = new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => this.onHttp(req, res));
      server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => this.onUpgrade(req, socket, head));
      server.once("error", (error) => { this.starting = undefined; reject(error); });
      server.listen(0, "127.0.0.1", () => {
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
        this.starting = undefined;
        resolve(this.wsUrl);
      });
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    for (const client of [...this.clients]) client.ws.close(1001, "Relay stopped");
    this.clients.clear();
    for (const entry of this.tabs.values()) this.releaseDebugger(entry);
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /* ------------------------------- tabs --------------------------------- */

  /**
   * Register a tab. `exposed: false` keeps it invisible to clients (no target, no auto-attach)
   * until {@link exposeTab}, so Playwright only ever attaches to tabs an agent actually drives.
   */
  addTab(tab: RelayTab, options: { exposed?: boolean } = {}): void {
    if (this.tabs.has(tab.tabId)) return;
    const entry: TabEntry = {
      tab,
      relayAttached: false,
      exposed: options.exposed !== false,
      forwarded: false,
      onMessage: (_event: unknown, method: string, params: Json, sessionId?: string) => this.onDebuggerEvent(tab.tabId, method, params, sessionId),
      onDetach: () => this.onDebuggerDetached(tab.tabId),
    };
    tab.debugger.on("message", entry.onMessage);
    tab.debugger.on("detach", entry.onDetach);
    this.tabs.set(tab.tabId, entry);
    if (entry.exposed) this.announce(entry);
  }

  /** Make a registered tab a target (announcing it to discovering / auto-attaching clients). */
  exposeTab(tabId: number): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    if (!entry.exposed) {
      entry.exposed = true;
      this.announce(entry);
    }
    return true;
  }

  isExposed(tabId: number): boolean {
    return this.tabs.get(tabId)?.exposed === true;
  }

  /** Tab ids currently visible to clients. */
  exposedTabIds(): number[] {
    return this.exposedTabs().map((entry) => entry.tab.tabId);
  }

  /**
   * Withdraw a tab from every client (the inverse of {@link exposeTab}): end their sessions on it
   * (`Target.detachedFromTarget`), tell discovering clients it is gone (`Target.targetDestroyed`),
   * forget its child sessions and detach the debugger if the relay attached it. That drops every bit
   * of Playwright state on the page (`Page.enable`, `Network.enable`, auto-attach, init scripts) and
   * rejects any CDP command still pending on it. The tab stays registered: `exposeTab` re-attaches it.
   */
  unexposeTab(tabId: number): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    const wasExposed = entry.exposed;
    entry.exposed = false;
    this.detachAllSessions(tabId);
    if (wasExposed) {
      for (const client of this.clients) {
        if (client.discover) client.send({ method: "Target.targetDestroyed", params: { targetId: targetIdFor(tabId) } });
      }
    }
    if (!entry.relayAttached) this.resetSharedDebugger(entry);
    this.forgetChildSessions(tabId);
    this.releaseDebugger(entry);
    return true;
  }

  /**
   * Someone else attached the tab's debugger, so it stays attached: at least undo what clients set up
   * through the relay that could freeze the page (auto-attach with `waitForDebuggerOnStart` pauses every
   * new worker / OOPIF until a resume nobody will send now). Best effort, never awaited.
   */
  private resetSharedDebugger(entry: TabEntry): void {
    if (!entry.forwarded) return;
    entry.forwarded = false;
    const dbg = entry.tab.debugger;
    try { if (!dbg.isAttached()) return; } catch { return; }
    const quiet = (method: string, params: Json, sessionId?: string) => {
      try { void dbg.sendCommand(method, params, sessionId).catch(() => {}); } catch { /* tab gone */ }
    };
    quiet("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
    for (const [child, owner] of this.childSessions) {
      if (owner !== entry.tab.tabId) continue;
      if (this.waitingChildren.has(child)) quiet("Runtime.runIfWaitingForDebugger", {}, child);
      quiet("Target.detachFromTarget", { sessionId: child });
    }
  }

  /** Child sessions (OOPIFs, workers) currently tracked for a tab (diagnostics / tests). */
  childSessionCount(tabId?: number): number {
    return [...this.childSessions.values()].filter((owner) => tabId === undefined || owner === tabId).length;
  }

  private forgetChildSessions(tabId: number): void {
    for (const [child, owner] of this.childSessions) {
      if (owner !== tabId) continue;
      this.childSessions.delete(child);
      this.waitingChildren.delete(child);
    }
  }

  private announce(entry: TabEntry): void {
    const info = this.targetInfo(entry);
    for (const client of this.clients) {
      if (client.discover) client.send({ method: "Target.targetCreated", params: { targetInfo: info } });
      if (client.autoAttach) this.attachClient(client, entry);
    }
  }

  private exposedTabs(): TabEntry[] {
    return [...this.tabs.values()].filter((entry) => entry.exposed);
  }

  removeTab(tabId: number): void {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    this.tabs.delete(tabId);
    entry.tab.debugger.removeListener("message", entry.onMessage);
    entry.tab.debugger.removeListener("detach", entry.onDetach);
    this.detachAllSessions(tabId);
    for (const client of this.clients) {
      if (client.discover && entry.exposed) client.send({ method: "Target.targetDestroyed", params: { targetId: targetIdFor(tabId) } });
    }
    this.forgetChildSessions(tabId);
    this.releaseDebugger(entry);
  }

  /** Tell discovering clients a tab's URL / title changed. */
  updateTab(tabId: number): void {
    const entry = this.tabs.get(tabId);
    if (!entry?.exposed) return;
    const info = this.targetInfo(entry);
    for (const client of this.clients) if (client.discover) client.send({ method: "Target.targetInfoChanged", params: { targetInfo: info } });
  }

  hasTab(tabId: number): boolean {
    return this.tabs.has(tabId);
  }

  private targetInfo(entry: TabEntry): TargetInfo {
    const { tab } = entry;
    let url = "about:blank";
    let title = "";
    try { url = tab.url() || "about:blank"; title = tab.title() || ""; } catch { /* destroyed */ }
    const attached = [...this.clients].some((client) => client.sessionsFor(tab.tabId).length > 0);
    return {
      targetId: targetIdFor(tab.tabId), type: "page", title, url, attached, canAccessOpener: false, browserContextId: BROWSER_CONTEXT_ID,
    };
  }

  /* ------------------------------- HTTP --------------------------------- */

  private authorized(req: IncomingMessage): string | undefined {
    // Web pages always send Origin; Playwright's Node client does not. Refuse any page-originated request.
    if (req.headers.origin) return undefined;
    const path = (req.url ?? "").split("?", 1)[0] ?? "";
    if (path !== this.basePath && !path.startsWith(`${this.basePath}/`)) return undefined;
    return path.slice(this.basePath.length) || "/";
  }

  private onHttp(req: IncomingMessage, res: ServerResponse): void {
    const rest = this.authorized(req);
    if (rest === undefined || req.method !== "GET") {
      res.writeHead(403, { "content-type": "text/plain" }).end("Forbidden");
      return;
    }
    const json = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (rest === "/json/version" || rest === "/json/version/") {
      json({
        Browser: `Chrome/${this.opts.chromeVersion ?? "0.0.0.0"}`,
        "Protocol-Version": "1.3",
        "User-Agent": this.opts.userAgent ?? "",
        webSocketDebuggerUrl: this.wsUrl,
      });
      return;
    }
    if (rest === "/json" || rest === "/json/" || rest === "/json/list" || rest === "/json/list/") {
      json(this.exposedTabs().map((entry) => {
        const info = this.targetInfo(entry);
        return { id: info.targetId, type: info.type, title: info.title, url: info.url, description: "" };
      }));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  }

  private onUpgrade(req: IncomingMessage, socket: Socket, _head: Buffer): void {
    const rest = this.authorized(req);
    const key = req.headers["sec-websocket-key"];
    const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
    if (rest === undefined || (rest !== "/" && rest !== "/devtools/browser") || typeof key !== "string" || upgrade !== "websocket") {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${websocketAccept(key)}`,
      "", "",
    ].join("\r\n"));
    const ws = new WsConnection(socket);
    const client = new RelayClient(ws);
    this.clients.add(client);
    ws.onMessage = (text) => void this.onClientMessage(client, text);
    ws.onClose = () => this.onClientClosed(client);
    if (_head.length) socket.unshift(_head);
  }

  private onClientClosed(client: RelayClient): void {
    if (!this.clients.delete(client)) return;
    client.sessions.clear();
    client.browserSessions.clear();
    // Drop Playwright's per-page state (init scripts, bindings, emulation) once nobody drives the tab.
    for (const entry of this.tabs.values()) {
      if (![...this.clients].some((other) => other.sessionsFor(entry.tab.tabId).length > 0)) this.releaseDebugger(entry);
    }
  }

  /* ----------------------------- protocol ------------------------------- */

  private async onClientMessage(client: RelayClient, text: string): Promise<void> {
    let msg: CdpRequest;
    try {
      msg = JSON.parse(text) as CdpRequest;
    } catch {
      return;
    }
    if (typeof msg?.id !== "number" || typeof msg.method !== "string") return;
    try { this.opts.onClientCommand?.(msg.method, msg.sessionId); } catch { /* observer only */ }
    const reply = (body: Json) => client.send({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), ...body });
    try {
      if (isBlockedCdpMethod(msg.method)) throw new CdpError(blockedMethodMessage(msg.method));
      const browserSession = !msg.sessionId || client.browserSessions.has(msg.sessionId);
      const result = browserSession
        ? await this.browserCommand(client, msg.method, msg.params ?? {}, msg.sessionId)
        : await this.sessionCommand(client, msg.sessionId!, msg.method, msg.params ?? {});
      reply({ result: result ?? {} });
    } catch (error) {
      const code = error instanceof CdpError ? error.code : -32000;
      reply({ error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private async browserCommand(client: RelayClient, method: string, params: Json, via?: string): Promise<unknown> {
    switch (method) {
      case "Target.attachToBrowserTarget": {
        const sessionId = `helm-browser-session-${++this.sessionCounter}`;
        client.browserSessions.add(sessionId);
        return { sessionId };
      }
      case "Browser.getVersion": {
        const version = this.opts.chromeVersion ?? "0.0.0.0";
        return { protocolVersion: "1.3", product: `Chrome/${version}`, revision: "", userAgent: this.opts.userAgent ?? "", jsVersion: "" };
      }
      case "Browser.close":
        // Disconnecting a client never closes Helm's tabs.
        return {};
      case "Target.setAutoAttach":
        client.autoAttach = params.autoAttach === true;
        if (client.autoAttach) {
          for (const entry of this.exposedTabs()) if (client.sessionsFor(entry.tab.tabId).length === 0) this.attachClient(client, entry);
        }
        return {};
      case "Target.setDiscoverTargets":
        client.discover = params.discover === true;
        if (client.discover) {
          for (const entry of this.exposedTabs()) client.send({ method: "Target.targetCreated", params: { targetInfo: this.targetInfo(entry) } });
        }
        return {};
      case "Target.getTargets":
        return { targetInfos: this.exposedTabs().map((entry) => this.targetInfo(entry)) };
      case "Target.getTargetInfo": {
        if (params.targetId === undefined || params.targetId === BROWSER_TARGET_ID) {
          return { targetInfo: { targetId: BROWSER_TARGET_ID, type: "browser", title: "", url: "", attached: true, canAccessOpener: false } };
        }
        return { targetInfo: this.targetInfo(this.requireTarget(params.targetId)) };
      }
      case "Target.getBrowserContexts":
        return { browserContextIds: [BROWSER_CONTEXT_ID] };
      case "Target.attachToTarget": {
        const entry = this.requireTarget(params.targetId);
        if (params.flatten === false) throw new CdpError("Only flat sessions are supported by the Helm relay", -32000);
        return { sessionId: this.attachClient(client, entry, via) };
      }
      case "Target.detachFromTarget": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        if (sessionId && client.browserSessions.delete(sessionId)) return {};
        const session = sessionId ? client.sessions.get(sessionId) : undefined;
        if (!session) throw new CdpError("No session with given id", -32602);
        this.detachClientSession(client, session);
        return {};
      }
      case "Target.activateTarget": {
        const entry = this.requireTarget(params.targetId);
        this.opts.onActivate?.(entry.tab.tabId);
        return {};
      }
      case "Target.createTarget":
      case "Target.closeTarget":
      case "Target.createBrowserContext":
      case "Target.disposeBrowserContext":
        throw new CdpError(`${method} is not supported by the Helm relay: open and close tabs in Helm Desktop`, -32000);
      default:
        throw new CdpError(`'${method}' wasn't found`);
    }
  }

  private async sessionCommand(client: RelayClient, sessionId: string, method: string, params: Json): Promise<unknown> {
    const session = client.sessions.get(sessionId);
    let entry: TabEntry | undefined;
    let childSession: string | undefined;
    if (session) {
      entry = this.tabs.get(session.tabId);
    } else {
      const owner = this.childSessions.get(sessionId);
      if (owner !== undefined && client.sessionsFor(owner).length > 0) {
        entry = this.tabs.get(owner);
        childSession = sessionId;
      }
    }
    if (!entry) throw new CdpError(`Session with given id not found.`, -32001);
    if (!childSession && method === "Target.getTargetInfo" && (params.targetId === undefined || params.targetId === targetIdFor(entry.tab.tabId))) {
      return { targetInfo: this.targetInfo(entry) };
    }
    this.ensureAttached(entry);
    entry.forwarded = true;
    if (childSession && method === "Runtime.runIfWaitingForDebugger") this.waitingChildren.delete(childSession);
    if (method === "Target.detachFromTarget" && typeof params.sessionId === "string") {
      return await this.detachChildTarget(entry, params.sessionId, params, childSession);
    }
    return await entry.tab.debugger.sendCommand(method, params, childSession);
  }

  /**
   * A client detaching a child target (e.g. Playwright's `_FrameSession` drops a `service_worker` it
   * auto-attached without ever sending `Runtime.runIfWaitingForDebugger`). Resume a child still paused
   * on start first so it never stays frozen, and always forget it: the debugger may not report the
   * detach (or may fail the command because the child is already gone).
   */
  private async detachChildTarget(entry: TabEntry, child: string, params: Json, via?: string): Promise<unknown> {
    const owned = this.childSessions.get(child) === entry.tab.tabId;
    try {
      if (owned && this.waitingChildren.has(child)) {
        this.waitingChildren.delete(child);
        await entry.tab.debugger.sendCommand("Runtime.runIfWaitingForDebugger", {}, child).catch(() => {});
      }
      return await entry.tab.debugger.sendCommand("Target.detachFromTarget", params, via);
    } catch (error) {
      // Already gone on the browser side: detaching it is done.
      if (owned) return {};
      throw error;
    } finally {
      if (owned) {
        this.childSessions.delete(child);
        this.waitingChildren.delete(child);
      }
    }
  }

  private requireTarget(targetId: unknown): TabEntry {
    const tabId = tabIdFromTargetId(targetId);
    const entry = tabId === undefined ? undefined : this.tabs.get(tabId);
    if (!entry?.exposed) throw new CdpError("No target with given id found", -32602);
    return entry;
  }

  private ensureAttached(entry: TabEntry): void {
    const dbg = entry.tab.debugger;
    if (dbg.isAttached()) return;
    dbg.attach("1.3");
    entry.relayAttached = true;
  }

  private releaseDebugger(entry: TabEntry): void {
    if (!entry.relayAttached) return;
    entry.relayAttached = false;
    // Detaching the debugger ends every child session (OOPIFs, workers) it auto-attached.
    this.forgetChildSessions(entry.tab.tabId);
    try { if (entry.tab.debugger.isAttached()) entry.tab.debugger.detach(); } catch { /* tab gone */ }
  }

  /** New flat session for `client` on the tab; emits `Target.attachedToTarget`. */
  private attachClient(client: RelayClient, entry: TabEntry, parent?: string): string {
    const tabId = entry.tab.tabId;
    const base = `helm-session-${tabId}`;
    const sessionId = client.sessions.has(base) ? `${base}-${++this.sessionCounter}` : base;
    client.sessions.set(sessionId, { sessionId, tabId, ...(parent ? { parent } : {}) });
    client.send({
      ...(parent ? { sessionId: parent } : {}),
      method: "Target.attachedToTarget",
      params: { sessionId, targetInfo: { ...this.targetInfo(entry), attached: true }, waitingForDebugger: false },
    });
    return sessionId;
  }

  private detachClientSession(client: RelayClient, session: ClientSession): void {
    client.sessions.delete(session.sessionId);
    client.send({
      ...(session.parent ? { sessionId: session.parent } : {}),
      method: "Target.detachedFromTarget",
      params: { sessionId: session.sessionId, targetId: targetIdFor(session.tabId) },
    });
  }

  private detachAllSessions(tabId: number): void {
    for (const client of this.clients) for (const session of client.sessionsFor(tabId)) this.detachClientSession(client, session);
  }

  private onDebuggerEvent(tabId: number, method: string, params: Json, sessionId?: string): void {
    if (method === "Target.attachedToTarget" && typeof params?.sessionId === "string") {
      this.childSessions.set(params.sessionId, tabId);
      if (params.waitingForDebugger === true) this.waitingChildren.add(params.sessionId);
    }
    try { this.opts.onTabEvent?.(tabId, method, params ?? {}, sessionId || undefined); } catch { /* observer bug must not break relaying */ }
    for (const client of this.clients) {
      const sessions = client.sessionsFor(tabId);
      if (!sessions.length) continue;
      if (sessionId) {
        client.send({ sessionId, method, params });
      } else {
        for (const session of sessions) client.send({ sessionId: session.sessionId, method, params });
      }
    }
    if (method === "Target.detachedFromTarget" && typeof params?.sessionId === "string") {
      this.childSessions.delete(params.sessionId);
      this.waitingChildren.delete(params.sessionId);
    }
  }

  private onDebuggerDetached(tabId: number): void {
    const entry = this.tabs.get(tabId);
    if (entry) entry.relayAttached = false;
    this.forgetChildSessions(tabId);
    this.detachAllSessions(tabId);
    // Something else detached the debugger (e.g. DevTools): hand auto-attaching clients a fresh session.
    if (entry?.exposed) for (const client of this.clients) if (client.autoAttach) this.attachClient(client, entry);
  }
}
