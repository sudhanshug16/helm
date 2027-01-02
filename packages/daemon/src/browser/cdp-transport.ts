import { accessSync, chmodSync, constants, mkdirSync, readdirSync, statSync } from "node:fs";
import { resolveHomeDir } from "../util/home-dir";
import { join } from "node:path";
import { BrowserError } from "./ardia-hub";

type Env = Record<string, string | undefined>;

export interface CdpEvent {
  method: string;
  sessionId?: string;
  params: Record<string, any>;
}

export interface CdpTransport {
  send<T = unknown>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  onEvent(listener: (event: CdpEvent) => void): void;
  onClose(listener: () => void): void;
  close(): Promise<void>;
}

/** Where a browser listens for CDP (`ws://…`) and the token it wants. */
export interface RemoteCdp {
  url: string;
  token: string;
}

export function detectChromiumBinary(env: Env = process.env): string | undefined {
  const executable = (path: string | undefined): path is string => {
    if (!path) return false;
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  const system = [
    env.HELM_CHROMIUM_PATH,
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ].find(executable);
  if (system) return system;
  for (const name of ["google-chrome", "chromium", "chromium-browser"]) {
    const path = Bun.which(name, { PATH: env.PATH ?? "" });
    if (path) return path;
  }

  const readDir = (path: string) => {
    try { return readdirSync(path); } catch { return []; }
  };
  const home = resolveHomeDir(env);
  const caches = [join(home, ".cache", "ms-playwright"), join(home, "Library", "Caches", "ms-playwright")];
  for (const cache of caches) {
    const versions = readDir(cache).filter((name) => /^chromium-\d+$/.test(name));
    versions.sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
    for (const version of versions) {
      const dir = join(cache, version);
      for (const platform of readDir(dir)) {
        const path = platform.startsWith("chrome-linux") ? join(dir, platform, "chrome")
          : platform.startsWith("chrome-mac") ? join(dir, platform, "Chromium.app", "Contents", "MacOS", "Chromium")
          : undefined;
        if (executable(path)) return path;
      }
    }
  }
}

export function chromiumArgs(profileDir: string, headless: boolean, opts?: { mockKeychain?: boolean }): string[] {
  return [
    `--user-data-dir=${profileDir}`, "--remote-debugging-port=0",
    ...(headless ? ["--headless=new"] : []),
    ...(opts?.mockKeychain ? ["--use-mock-keychain", "--password-store=basic"] : []),
    "--no-first-run", "--no-default-browser-check", "--disable-sync",
    "--disable-blink-features=AutomationControlled", "--disable-dev-shm-usage",
    "--disable-background-networking", "--window-size=1280,800", "about:blank",
  ];
}

export async function launchChromium(
  binary: string,
  profileDir: string,
  headless: boolean,
  opts?: { mockKeychain?: boolean },
): Promise<CdpTransport> {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  chmodSync(profileDir, 0o700);
  // Web pages have no business near helmd's credentials, so its browser doesn't get them either.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^HELM_|TOKEN|SECRET|PASSWORD|KEY/i.test(name)));
  const proc = Bun.spawn([binary, ...chromiumArgs(profileDir, headless, opts)], {
    env,
    stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const reader = proc.stderr.getReader();
  const stopProcess = async (graceful = false) => {
    if (!graceful) proc.kill();
    const terminateTimer = graceful ? setTimeout(() => proc.kill(), 1500) : undefined;
    const killTimer = setTimeout(() => proc.kill("SIGKILL"), 3000);
    try { await proc.exited; } finally {
      clearTimeout(terminateTimer);
      clearTimeout(killTimer);
      void reader.cancel().catch(() => {});
    }
  };
  let socket: WebSocket | undefined;
  let launchTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const connect = async () => {
      const decoder = new TextDecoder();
      let stderr = "";
      while (!socket) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Chromium exited before opening DevTools");
        stderr += decoder.decode(value, { stream: true });
        const url = stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)\r?\n/)?.[1];
        if (url) socket = new WebSocket(url);
        stderr = stderr.slice(-4096);
      }
      void (async () => { while (!(await reader.read()).done) { /* drain Chromium stderr */ } })().catch(() => {});
      const ws = socket;
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("Failed to connect to Chromium DevTools")), { once: true });
        ws.addEventListener("close", () => reject(new Error("Chromium DevTools closed during launch")), { once: true });
      });
      return ws;
    };
    const ws = await Promise.race([connect(), new Promise<never>((_, reject) => {
      launchTimer = setTimeout(() => reject(new Error("Timed out starting Chromium DevTools")), 15_000);
    })]);
    return new SocketTransport(ws, stopProcess);
  } catch (error) {
    socket?.close();
    await stopProcess();
    throw error;
  } finally {
    clearTimeout(launchTimer);
  }
}

/** A browser that already runs somewhere else, behind a token. */
export async function connectCdp({ url, token }: RemoteCdp): Promise<CdpTransport> {
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("it did not answer in 10 seconds")), 10_000);
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("the connection failed")), { once: true });
      socket.addEventListener("close", ({ code }) => reject(new Error(`the connection was refused (${code})`)), { once: true });
    });
    return new SocketTransport(socket);
  } catch (error) {
    socket.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

class SocketTransport implements CdpTransport {
  private nextId = 0;
  private listener?: (event: CdpEvent) => void;
  private closed?: () => void;
  private readonly pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();

  /** `stopProcess` only for a browser that was started here: any other is left running. */
  constructor(private readonly socket: WebSocket, private readonly stopProcess?: (graceful?: boolean) => Promise<void>) {
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.id === undefined) {
        this.listener?.({ ...message, params: message.params ?? {} });
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Browser DevTools disconnected"));
      }
      this.pending.clear();
      this.closed?.();
    });
  }

  send<T>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) return reject(new Error("Browser DevTools is disconnected"));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserError(`Browser command timed out: ${method}`, "timeout"));
      }, 15_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params, sessionId }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  onEvent(listener: (event: CdpEvent) => void): void { this.listener = listener; }
  onClose(listener: () => void): void { this.closed = listener; }

  async close(): Promise<void> {
    if (!this.stopProcess) return this.socket.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const graceful = this.socket.readyState === WebSocket.OPEN;
    try {
      if (graceful) {
        await Promise.race([
          this.send("Browser.close").catch(() => {}),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, 1000); }),
        ]);
      }
    } finally {
      clearTimeout(timer);
      this.socket.close();
      await this.stopProcess(graceful);
    }
  }
}
