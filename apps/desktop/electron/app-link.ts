/**
 * The Helm app's side of the link to its own helmd: answers the few calls Helm's pages in Ardia may make, and asks for a
 * chat to be shown there. See `DESKTOP_CALLS` in `@helm/protocol` for what is allowed and why.
 */
import { timingSafeEqual } from "node:crypto";
import { DESKTOP_CALLS, isDesktopCall, type DesktopCall, type DesktopLinkDown, type DesktopLinkUp } from "@helm/protocol";
import { diag } from "./diagnostics";

export type AppCallHandlers = { [K in DesktopCall]: (params: any) => unknown };

export interface AppLinkClientOptions {
  /** The app's own helmd, always on this computer. */
  url: string;
  version: string;
  platform: string;
  token: () => string | undefined;
  /** Key the app wrote for Ardia; undefined refuses every call. */
  key: () => string | undefined;
  handlers: AppCallHandlers;
  onBrowser?: (connected: boolean) => void;
  /** The link to helmd came up or went down. */
  onLink?: (up: boolean) => void;
  retryMs?: number;
}

const CALLS_PER_WINDOW = 40;
const WINDOW_MS = 10_000;
const MAX_RETRY_MS = 15_000;

export function sameKey(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== "string" || !given || !expected) return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class AppLinkClient {
  private socket?: WebSocket;
  private ready = false;
  private stopped = true;
  private timer?: ReturnType<typeof setTimeout>;
  private retry: number;
  private recent: number[] = [];
  private counter = 0;
  private readonly showing = new Map<string, () => void>();

  constructor(private readonly opts: AppLinkClientOptions) { this.retry = opts.retryMs ?? 1000; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    this.lost();
    try { socket?.close(); } catch { /* closing */ }
  }

  private lost(): void {
    this.ready = false;
    this.opts.onBrowser?.(false);
    if (!this.stopped) this.opts.onLink?.(false);
  }

  private connect(): void {
    if (this.stopped) return;
    const token = this.opts.token();
    if (!token) { this.again(); return; }
    const socket = new WebSocket(`${this.opts.url.replace(/^http/, "ws")}/ws/desktop`);
    this.socket = socket;
    socket.onopen = () => this.send({ type: "hello", token, version: this.opts.version, platform: this.opts.platform });
    socket.onmessage = (event) => { if (this.socket === socket) void this.hear(String(event.data)); };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.lost();
      this.again();
    };
    socket.onerror = () => {};
  }

  private again(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), this.retry);
    this.retry = Math.min(this.retry * 2, MAX_RETRY_MS);
  }

  private send(frame: DesktopLinkUp): void {
    try { this.socket?.send(JSON.stringify(frame)); } catch { /* closing */ }
  }

  private async hear(raw: string): Promise<void> {
    let frame: DesktopLinkDown;
    try { frame = JSON.parse(raw) as DesktopLinkDown; } catch { return; }
    if (frame.type === "ready") { this.ready = true; this.opts.onLink?.(true); this.retry = this.opts.retryMs ?? 1000; }
    else if (frame.type === "browser") this.opts.onBrowser?.(frame.connected);
    else if (frame.type === "shown") this.showing.get(frame.id)?.();
    else if (frame.type === "call") {
      const { id } = frame;
      try {
        this.send({ type: "result", id, ok: true, result: await this.run(frame) });
      } catch (error) {
        this.send({ type: "result", id, ok: false, error: error instanceof Error ? error.message : "The Helm app could not do that." });
      }
    }
  }

  private async run(call: Extract<DesktopLinkDown, { type: "call" }>): Promise<unknown> {
    const now = Date.now();
    this.recent = this.recent.filter((at) => now - at < WINDOW_MS);
    if (this.recent.length >= CALLS_PER_WINDOW) throw new Error("Too many requests. Try again in a moment.");
    this.recent.push(now);
    if (!sameKey(call.key, this.opts.key())) {
      diag.warn("app", "browser call refused: wrong key", { method: isDesktopCall(call.method) ? call.method : "unknown" });
      throw new Error("Add Helm to Ardia again from the Helm app.");
    }
    if (!isDesktopCall(call.method)) throw new Error("Unknown call.");
    const params = DESKTOP_CALLS[call.method].parse(call.params);
    diag.info("app", "browser call", { method: call.method });
    return this.opts.handlers[call.method](params);
  }

  /** Ask the browser plugin to show a chat. True once it has. */
  showChat(threadId: string, timeoutMs?: number): Promise<boolean> {
    return this.show({ type: "show_chat", threadId: threadId as Extract<DesktopLinkUp, { type: "show_chat" }>["threadId"] }, timeoutMs);
  }

  /** The same for any of Helm's pages (`url`: from `placeUrl`). */
  showPage(url: string, timeoutMs?: number): Promise<boolean> {
    const { pathname, search, hash } = new URL(url);
    return this.show({ type: "show_page", path: pathname + search + hash }, timeoutMs);
  }

  /** One of the tabs or bookmarks the plugin gave for the search panel. */
  showTab(tab: string, timeoutMs?: number): Promise<boolean> { return this.show({ type: "show_tab", tab }, timeoutMs); }

  private show(what: { type: "show_chat"; threadId: Extract<DesktopLinkUp, { type: "show_chat" }>["threadId"] } | { type: "show_page"; path: string } | { type: "show_tab"; tab: string }, timeoutMs = 1500): Promise<boolean> {
    if (!this.ready) return Promise.resolve(false);
    const id = `show_${++this.counter}`;
    return new Promise((resolve) => {
      const done = (shown: boolean) => { clearTimeout(timer); this.showing.delete(id); resolve(shown); };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.showing.set(id, () => done(true));
      this.send({ ...what, id });
    });
  }
}
