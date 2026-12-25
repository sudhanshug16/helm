/**
 * Test-only stand-in for Electron's `webContents.debugger`: a real headless
 * Chromium page target reached over its own page-scoped DevTools WebSocket
 * (the same scope Electron's debugger has, flat child sessions included).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayDebugger } from "../../../electron/cdp-relay";

export function findChromium(): string | undefined {
  const candidates: string[] = [];
  if (process.env.HELM_TEST_CHROMIUM) candidates.push(process.env.HELM_TEST_CHROMIUM);
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    candidates.push(require("playwright-core").chromium.executablePath());
  } catch { /* not installed */ }
  const cache = join(homedir(), ".cache", "ms-playwright");
  try {
    for (const dir of readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()) {
      candidates.push(join(cache, dir, "chrome-linux64", "chrome"), join(cache, dir, "chrome-linux", "chrome"));
      candidates.push(join(cache, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"));
    }
  } catch { /* no cache */ }
  candidates.push("/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome");
  return candidates.find((path) => path && existsSync(path));
}

type Listener = (...args: any[]) => void;

/** A page-target CDP connection shaped like Electron's `Debugger`. */
export class ChromiumPageDebugger implements RelayDebugger {
  private ws?: WebSocket;
  private reopening?: Promise<void>;
  private attached = false;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private readonly listeners = new Map<string, Set<Listener>>();
  readonly methods: string[] = [];

  constructor(readonly wsUrl: string, readonly targetId: string) {}

  async open(): Promise<void> {
    const ws = new WebSocket(this.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("page websocket failed"));
    });
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number") {
        const waiter = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) waiter?.reject(new Error(msg.error.message));
        else waiter?.resolve(msg.result);
        return;
      }
      if (!this.attached || this.ws !== ws) return;
      for (const listener of this.listeners.get("message") ?? []) listener({}, msg.method, msg.params, msg.sessionId ?? "");
    };
    this.ws = ws;
  }

  isAttached(): boolean {
    return this.attached;
  }

  attach(): void {
    if (this.attached) throw new Error("Debugger is already attached to the target");
    this.attached = true;
    if (!this.ws) this.reopening = this.open();
  }

  /** Ends the CDP session, as Electron's `webContents.debugger.detach()` does (enabled domains are reset). */
  detach(): void {
    this.attached = false;
    const ws = this.ws;
    this.ws = undefined;
    ws?.close();
    for (const waiter of this.pending.values()) waiter.reject(new Error("Debugger is not attached"));
    this.pending.clear();
  }

  async sendCommand(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    if (!this.attached) throw new Error("Debugger is not attached");
    if (!this.ws) await this.reopening;
    this.methods.push(method);
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(event: string, listener: Listener): this {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return this;
  }

  removeListener(event: string, listener: Listener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  close(): void {
    this.ws?.close();
  }
}

/** Hook timeout that fits both launch attempts below. */
export const CHROMIUM_LAUNCH_HOOK_MS = 60_000;

/** `deviceScale` is the screen's (2 for Retina), `pageZoom` the browser's page zoom (0.5 for 50%). */
export interface TestChromiumOptions {
  deviceScale?: number;
  pageZoom?: number;
}

/** A headless Chromium process with helpers to open page targets. */
export class TestChromium {
  private constructor(private readonly proc: ChildProcess, private readonly httpBase: string, private readonly dataDir: string) {}

  private static async launchOnce(executable: string, timeoutMs: number, options: TestChromiumOptions): Promise<TestChromium> {
    const dataDir = mkdtempSync(join(tmpdir(), "helm-relay-test-"));
    if (options.pageZoom) {
      mkdirSync(join(dataDir, "Default"));
      const level = Math.log(options.pageZoom) / Math.log(1.2);
      writeFileSync(join(dataDir, "Default", "Preferences"), JSON.stringify({ partition: { default_zoom_level: { x: level } } }));
    }
    const env = { ...process.env };
    // Strip broken container D-Bus addresses so Chromium doesn't spin in dbus/bus.cc reconnect retries.
    delete env.DBUS_SESSION_BUS_ADDRESS;
    delete env.DBUS_SYSTEM_BUS_ADDRESS;
    const proc = spawn(executable, [
      "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dataDir}`, "--no-first-run",
      "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage", "--window-size=1280,720",
      "--no-sandbox", "--password-store=basic", "--use-mock-keychain", "--disable-background-networking",
      "--disable-extensions", "--disable-sync", "--disable-default-apps", "--metrics-recording-only",
      "--mute-audio", ...(options.deviceScale ? [`--force-device-scale-factor=${options.deviceScale}`] : []), "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"], env });
    try {
      const wsUrl = await new Promise<string>((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(() => reject(new Error(`Chromium did not start: ${buffer}`)), timeoutMs);
        proc.stderr!.on("data", (chunk: Buffer) => {
          buffer += chunk.toString();
          const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
          if (match) { clearTimeout(timer); resolve(match[1]!); }
        });
        proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Chromium exited (${code}): ${buffer}`)); });
      });
      const url = new URL(wsUrl);
      return new TestChromium(proc, `http://${url.host}`, dataDir);
    } catch (error) {
      try { proc.kill("SIGKILL"); } catch { /* already gone */ }
      try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  /** Up to 45s: callers' `beforeAll` must allow `CHROMIUM_LAUNCH_HOOK_MS`, or the retry is cut off half-way. */
  static async launch(executable: string, options: TestChromiumOptions = {}): Promise<TestChromium> {
    try {
      return await TestChromium.launchOnce(executable, 20_000, options);
    } catch {
      return await TestChromium.launchOnce(executable, 25_000, options);
    }
  }

  async newPage(url = "about:blank"): Promise<ChromiumPageDebugger> {
    const res = await fetch(`${this.httpBase}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
    const target = (await res.json()) as { id: string; webSocketDebuggerUrl: string };
    const dbg = new ChromiumPageDebugger(target.webSocketDebuggerUrl, target.id);
    await dbg.open();
    return dbg;
  }

  async close(): Promise<void> {
    this.proc.kill("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 100));
    rmSync(this.dataDir, { recursive: true, force: true });
  }
}
