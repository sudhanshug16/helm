import { DESKTOP_CALLS, DesktopLinkUp, isDesktopCall, type DesktopLinkDown, type DesktopLinkStatus, type HelmStreamEvent } from "@helm/protocol";
import { safeEqual } from "../util/crypto";

export interface LinkSocket { send(text: string): unknown; close(code?: number, reason?: string): void }
export class AppLinkError extends Error {
  constructor(readonly status: 400 | 403 | 503 | 504 | 502, message: string) { super(message); }
}

const HELLO_MS = 5_000;
/** macOS permission prompts wait for the person. */
const CALL_MS = 60_000;
const SHOW_MS = 10_000;
const MAX_WAITING = 32;

interface Waiting { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; socket: LinkSocket }

/**
 * The Helm app's link to its own helmd (`/ws/desktop`). helmd relays a fixed list of calls to it (`DESKTOP_CALLS`) and
 * tells a browser plugin which chat to show. It keeps nothing and decides nothing about the app key: the app does.
 */
export class AppLink {
  private app?: { socket: LinkSocket; version: string; platform: string };
  private readonly greeting = new Map<LinkSocket, ReturnType<typeof setTimeout>>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly showing = new Map<string, { id: string; socket: LinkSocket; timer: ReturnType<typeof setTimeout> }>();

  private readonly plugins = new Set<object>();

  constructor(private readonly opts: { ownerToken: () => string; publish: (event: HelmStreamEvent) => void; helloMs?: number; callMs?: number }) {}

  status(): DesktopLinkStatus {
    return this.app ? { connected: true, version: this.app.version, platform: this.app.platform } : { connected: false };
  }

  open(socket: LinkSocket): void {
    this.greeting.set(socket, setTimeout(() => { this.greeting.delete(socket); socket.close(4001, "hello timeout"); }, this.opts.helloMs ?? HELLO_MS));
  }

  message(socket: LinkSocket, raw: string | Buffer): void {
    let frame: DesktopLinkUp;
    try { frame = DesktopLinkUp.parse(JSON.parse(String(raw))); } catch { socket.close(4003, "protocol"); return; }
    if (frame.type === "hello") {
      const timer = this.greeting.get(socket);
      if (!timer) return;
      clearTimeout(timer);
      this.greeting.delete(socket);
      // Only the owner token: the mesh and browser tokens are handed to other programs and computers.
      if (!safeEqual(frame.token, this.opts.ownerToken())) { socket.close(4004, "auth"); return; }
      const previous = this.app;
      this.app = { socket, version: frame.version, platform: frame.platform };
      if (previous) { this.fail(previous.socket); previous.socket.close(4006, "replaced"); }
      this.send(socket, { type: "ready" });
      this.send(socket, { type: "browser", connected: this.plugins.size > 0 });
      return;
    }
    if (this.app?.socket !== socket) { socket.close(4002, "hello required"); return; }
    if (frame.type === "result") {
      const call = this.waiting.get(frame.id);
      if (!call) return;
      this.waiting.delete(frame.id);
      clearTimeout(call.timer);
      if (frame.ok) call.resolve(frame.result ?? null);
      else call.reject(new AppLinkError(502, frame.error || "The Helm app could not do that."));
      return;
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => this.showing.delete(requestId), SHOW_MS);
    this.showing.set(requestId, { id: frame.id, socket, timer });
    this.opts.publish(frame.type === "show_chat" ? { type: "desktop.show_chat", requestId, threadId: frame.threadId }
      : frame.type === "show_tab" ? { type: "desktop.show_tab", requestId, tab: frame.tab }
      : { type: "desktop.show_page", requestId, path: frame.path });
  }

  close(socket: LinkSocket): void {
    clearTimeout(this.greeting.get(socket));
    this.greeting.delete(socket);
    if (this.app?.socket === socket) this.app = undefined;
    this.fail(socket);
  }

  /** A client that shows chats (it subscribed to `desktop`) came or went. */
  plugin(client: object, present: boolean): void {
    const before = this.plugins.size > 0;
    if (present) this.plugins.add(client);
    else this.plugins.delete(client);
    const connected = this.plugins.size > 0;
    if (connected !== before && this.app) this.send(this.app.socket, { type: "browser", connected });
  }

  /** Relay one listed call to the app. */
  async call(method: unknown, params: unknown, key: string): Promise<unknown> {
    if (!isDesktopCall(method)) throw new AppLinkError(400, "Unknown call.");
    const parsed = DESKTOP_CALLS[method].safeParse(params ?? {});
    if (!parsed.success) throw new AppLinkError(400, "Wrong details for this call.");
    if (!key) throw new AppLinkError(403, "This page is not connected to the Helm app.");
    const app = this.app;
    if (!app) throw new AppLinkError(503, "The Helm app is not running.");
    if (this.waiting.size >= MAX_WAITING) throw new AppLinkError(503, "The Helm app is busy.");
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new AppLinkError(504, "The Helm app did not answer.")); }, this.opts.callMs ?? CALL_MS);
      this.waiting.set(id, { resolve, reject, timer, socket: app.socket });
      this.send(app.socket, { type: "call", id, method, params: parsed.data, key });
    });
  }

  /** The plugin has shown the chat an event asked for. False when nobody waits for it any more. */
  shown(requestId: unknown): boolean {
    const item = typeof requestId === "string" ? this.showing.get(requestId) : undefined;
    if (!item) return false;
    this.showing.delete(requestId as string);
    clearTimeout(item.timer);
    this.send(item.socket, { type: "shown", id: item.id });
    return true;
  }

  /** Close the current `/ws/desktop` socket after an owner-token rotation so the app immediately reconnects with the new token and syncs `helm.json`. */
  disconnectForTokenRotation(): void {
    const app = this.app;
    if (!app) return;
    this.app = undefined;
    this.fail(app.socket);
    try { app.socket.close(4007, "Main key rotated"); } catch { /* closing */ }
  }

  shutdown(): void {
    for (const timer of this.greeting.values()) clearTimeout(timer);
    for (const item of this.showing.values()) clearTimeout(item.timer);
    this.greeting.clear();
    this.showing.clear();
    if (this.app) this.fail(this.app.socket);
    this.app = undefined;
  }

  private fail(socket: LinkSocket): void {
    for (const [id, call] of this.waiting) {
      if (call.socket !== socket) continue;
      this.waiting.delete(id);
      clearTimeout(call.timer);
      call.reject(new AppLinkError(503, "The Helm app stopped."));
    }
  }

  private send(socket: LinkSocket, frame: DesktopLinkDown): void {
    try { socket.send(JSON.stringify(frame)); } catch { /* closing */ }
  }
}

/** A page served by this helmd itself: same name and port, not merely another page on this computer. */
export function isOwnPage(origin: string | null, host: string | null): boolean {
  return !!origin && !!host && origin.toLowerCase() === `http://${host.toLowerCase()}`;
}
