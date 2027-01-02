import { close, closed, fetch, message, send, websocket } from "ardia/net";
import { paths, readText } from "ardia/fs";
import { get as secret } from "ardia/secrets";
import { Model } from "./model";

type Listener = () => void;
const TOPICS = ["thread", "run", "secret_request", "task", "desktop"];

/** One live link to helmd: the lists once, then every event. Reconnects by itself. */
export class Connection {
  model = new Model();
  /** Where Helm's pages are opened. */
  base = "";
  /** Where the plugin itself reaches helmd. Only a browser knows that `helm.localhost` is this computer. */
  private api = "";
  state: "unset" | "offline" | "live" = "unset";
  private listeners = new Set<Listener>();
  private socket = 0;
  private early: { id: number; data: string }[] = [];
  private queue: any[] | null = null;
  private wait = 1000;
  private token: string | null = null;
  /** Lets Helm's pages change the Helm app's settings. The app wrote it to helm.json; only its own pages get it. */
  appKey = "";
  /** The Helm app wants a chat on screen (Ask Helm). */
  onShow: (thread: string) => Promise<void> = async () => {};
  /** The same for any of Helm's pages. */
  onPage: (url: string) => Promise<void> = async () => {};
  /** A tab or bookmark that was chosen in the search panel. */
  onTab: (id: string) => Promise<void> = async () => {};

  /** Every address Helm's own pages answer at from here. */
  get addresses(): string[] { return [this.base, this.api].filter(Boolean); }
  socketUrl(path: string): string { return `${this.api.replace(/^http/, "ws")}${path}`; }

  onChange(listener: Listener) { this.listeners.add(listener); }
  private changed() { for (const listener of this.listeners) listener(); }

  async start() {
    await this.readSetup();
    if (!this.base) { console.log("[helm] no address in helm.json"); this.changed(); return; }
    message.on((event: { id: number; data: string }) => {
      if (event.id === this.socket) this.hear(event.data);
      else if (!this.socket) this.early.push(event);
    });
    closed.on((event: { id: number }) => { if (event.id === this.socket) this.lost(); });
    void this.connect();
  }

  /** The Helm app writes its address and keys, and may write new ones while Ardia runs: so this is read before every try. */
  private async readSetup() {
    // Helm's address is the person's choice. Without one the plugin stays quiet instead of guessing a port.
    try {
      const { url, key, token } = JSON.parse(await readText(`${paths().configDir}/helm.json`));
      if (typeof url !== "string" || !/^https?:\/\//.test(url)) return;
      this.appKey = typeof key === "string" ? key : "";
      this.base = url.replace(/\/+$/, "");
      this.api = this.base.replace(/\/\/helm\.localhost(?=:|$)/, "//127.0.0.1");
      this.token = typeof token === "string" && token.trim() ? token.trim() : await secret("token").catch(() => null);
    } catch { /* not set up yet, or just being written */ }
  }

  private headers(): Record<string, string> {
    return { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) };
  }

  async rpc(method: string, params: unknown = {}): Promise<any> {
    const answer = await fetch(`${this.api}/api/rpc`, { method: "POST", headers: this.headers(), timeoutMs: 15000,
      body: JSON.stringify({ id: method, method, params }) });
    if (answer.status !== 200) throw new Error(`${method}: ${answer.status}`);
    const body = JSON.parse(answer.body ?? "{}");
    if (!body.ok) throw new Error(`${method}: ${body.error?.message}`);
    return body.result;
  }

  /** Asks the Helm app on this computer. helmd takes this only from its own pages, so it goes out as one. */
  async app(method: string, params?: unknown, timeoutMs = 4000): Promise<any> {
    const answer = await fetch(`${this.api}/api/desktop/call`, { method: "POST", timeoutMs,
      headers: { ...this.headers(), origin: this.api, "x-helm-app-key": this.appKey }, body: JSON.stringify({ method, params }) });
    if (answer.status !== 200) throw new Error(`${method}: ${answer.status}`);
    return JSON.parse(answer.body ?? "{}").result;
  }

  /** Whether the Helm app is there to be asked. */
  async appThere(): Promise<boolean> {
    if (this.state !== "live" || !this.appKey) return false;
    const answer = await fetch(`${this.api}/api/desktop/status`, { headers: this.headers(), timeoutMs: 4000 }).catch(() => null);
    return answer?.status === 200 && JSON.parse(answer.body ?? "{}").connected === true;
  }

  private async connect() {
    this.early = [];
    this.socket = 0;
    await this.readSetup();
    try {
      const { id } = await websocket(`${this.api.replace(/^http/, "ws")}/ws`, { headers: this.token ? { authorization: `Bearer ${this.token}` } : {} });
      this.socket = id;
      for (const event of this.early.splice(0)) if (event.id === id) this.hear(event.data);
    } catch { this.lost(); }
  }

  private lost() {
    this.socket = 0;
    this.queue = null;
    if (this.state !== "offline") { this.state = "offline"; this.changed(); }
    setTimeout(() => void this.connect(), this.wait);
    this.wait = Math.min(this.wait * 2, 30000);
  }

  private hear(data: string) {
    const frame = JSON.parse(data);
    if (frame.kind === "hello") void this.load(frame.seq);
    else if (frame.kind === "event" && ["desktop.show_chat", "desktop.show_page", "desktop.show_tab"].includes(frame.event?.type)) void this.show(frame.event);
    else if (frame.kind === "event") {
      if (this.queue) this.queue.push(frame.event);
      else if (this.model.apply(frame.event)) this.changed();
    }
  }

  private async show(event: { threadId?: string; path?: string; tab?: string; requestId: string }) {
    try {
      await (event.tab ? this.onTab(event.tab) : event.threadId ? this.onShow(event.threadId) : this.onPage(`${this.base}${event.path}`));
      // Without this answer the app opens the chat's address itself.
      await fetch(`${this.api}/api/desktop/shown`, { method: "POST", headers: this.headers(), timeoutMs: 5000, body: JSON.stringify({ requestId: event.requestId }) });
    } catch (error) { console.warn("[helm] couldn't show it", String(error)); }
  }

  private async load(seq: number) {
    const socket = this.socket;
    this.queue = [];
    try {
      await send(socket, JSON.stringify({ kind: "subscribe", topics: TOPICS, sinceSeq: seq }));
      const [threads, runs, asks, tasks] = await Promise.all([
        this.rpc("threads.list", { limit: 500, status: "active" }),
        this.rpc("runs.list", { limit: 200, status: ["queued", "running", "waiting_input"] }),
        this.rpc("secrets.requests.list", { status: ["pending"] }),
        this.rpc("tasks.list", { limit: 200 }).catch(() => ({ items: [] })),
      ]);
      if (socket !== this.socket) return;
      this.model.load(threads.items, runs.items, asks.items, tasks.items);
      for (const event of this.queue.splice(0)) this.model.apply(event);
      this.queue = null;
      this.wait = 1000;
      this.state = "live";
      this.changed();
    } catch (error) {
      console.warn("[helm] couldn't read chats", String(error));
      if (socket === this.socket) close(socket);
    }
  }
}
