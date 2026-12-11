/**
 * Managed local engine: the `helmd` sidecar bundled with Helm Desktop.
 *
 * Installers ship `helmd` in the app resources (`resources/bin`). Desktop
 * starts it on demand so a fresh install works with zero setup, and stops only
 * the child it spawned itself: an externally started helmd (CLI, service,
 * another app) is reused and never killed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, statSync, fstatSync, accessSync, constants } from "node:fs";
import { request } from "node:http";
import { delimiter, join, posix } from "node:path";
import { diag } from "./diagnostics";
import { dataDir } from "./pods";

export const LOCAL_PORT = 4242;
const START_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 120;
const STOP_GRACE_MS = 2500;
const LOG_LIMIT_BYTES = 5 * 1024 * 1024;
const LOG_TAIL_BYTES = 2048;

export const BINARY_NAME = process.platform === "win32" ? "helmd.exe" : "helmd";
export const localUrl = (port = LOCAL_PORT) => `http://127.0.0.1:${port}`;

/** What the renderer sees (`LocalPodStatus` in `src/lib/local-pod.ts`). */
export interface LocalPodStatus {
  bundled: boolean;
  running: boolean;
  managed: boolean;
  url: string;
  pid?: number;
  binaryPath?: string;
  error?: string;
}

/* ------------------------------------------------------------------------ */
/* Binary resolution                                                        */
/* ------------------------------------------------------------------------ */

/** Packaged app resources (`<resources>/bin/helmd`), then a local `prepare:sidecar` build. */
export function bundledCandidates(resourcesPath: string | undefined, appDir: string | undefined, name = BINARY_NAME): string[] {
  return [
    ...(resourcesPath ? [join(resourcesPath, "bin", name)] : []),
    ...(appDir ? [join(appDir, "resources", "bin", name)] : []),
  ];
}

/** Dev fallbacks: `~/.local/bin/helmd`, then `helmd` on PATH. */
export function fallbackCandidates(home: string | undefined, pathVar: string | undefined, name = BINARY_NAME): string[] {
  return [
    ...(home ? [join(home, ".local", "bin", name)] : []),
    ...(pathVar ? pathVar.split(delimiter).filter(Boolean).map((dir) => join(dir, name)) : []),
  ];
}

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size === 0) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function firstExecutable(candidates: readonly string[]): string | undefined {
  return candidates.find(isExecutableFile);
}

/**
 * Packaged resources, then `<appDir>/resources/bin` (a local `prepare:sidecar` build), then dev fallbacks.
 * `appDir` is Electron's `app.getAppPath()` (apps/desktop in development).
 */
export function findHelmdBinary(appDir?: string): string | undefined {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return firstExecutable(bundledCandidates(resourcesPath, appDir))
    ?? firstExecutable(fallbackCandidates(process.env.HOME || process.env.USERPROFILE, process.env.PATH));
}

/* ------------------------------------------------------------------------ */
/* Child environment                                                        */
/* ------------------------------------------------------------------------ */

const PREFIX_DIRS = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin"];
const HOME_DIRS = [".local/bin", ".bun/bin", ".volta/bin", ".mise/shims", ".local/share/mise/shims", ".asdf/shims", ".cargo/bin", ".npm-global/bin"];
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/**
 * PATH for helmd. An app opened from Finder/Dock/Spotlight inherits launchd's
 * stripped `/usr/bin:/bin:/usr/sbin:/sbin`, so helmd and everything it spawns
 * (ACP harnesses via `npx`, git, gh, node, whisper-cli) would miss Homebrew and
 * user-installed tools. Keeps the inherited order and appends standard
 * package-manager / user bin dirs that are missing. Windows is left untouched.
 */
export function sidecarPath(basePath: string | undefined, home: string | undefined, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return basePath ?? "";
  const dirs: string[] = [];
  const add = (dir: string) => { if (dir && !dirs.includes(dir)) dirs.push(dir); };
  for (const dir of (basePath ?? "").split(":")) add(dir);
  for (const dir of PREFIX_DIRS) add(dir);
  if (home) for (const rel of HOME_DIRS) add(posix.join(home, rel));
  for (const dir of SYSTEM_DIRS) add(dir);
  return dirs.join(":");
}

/** Environment for the helmd child: inherited env, enriched PATH, loopback port. */
export function sidecarEnv(port: number, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, HELM_PORT: String(port), HELM_HOST: "auto" };
  if (platform !== "win32") out.PATH = sidecarPath(env.PATH, env.HOME, platform);
  return out;
}

/* ------------------------------------------------------------------------ */
/* Health                                                                   */
/* ------------------------------------------------------------------------ */

/** HTTP 200 with a helmd `/health` body (`"service":"helmd"`). */
export function isHelmHealthResponse(status: number, body: string): boolean {
  if (status !== 200) return false;
  try {
    const parsed = JSON.parse(body) as { service?: unknown };
    return parsed.service === "helmd";
  } catch {
    return false;
  }
}

/** `GET /health` on loopback with tight timeouts. */
export function probeLocalHealth(port = LOCAL_PORT, timeoutMs = 750): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path: "/health", method: "GET", timeout: timeoutMs, headers: { connection: "close" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 64 * 1024) req.destroy();
      });
      res.on("end", () => resolve(isHelmHealthResponse(res.statusCode ?? 0, body)));
      res.on("error", () => resolve(false));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

/* ------------------------------------------------------------------------ */
/* Logs                                                                     */
/* ------------------------------------------------------------------------ */

export function logPath(dir = dataDir()): string | undefined {
  return dir ? join(dir, "logs", "helmd-desktop.log") : undefined;
}

/** Append-mode log fd (truncated past 5 MB) so helmd's stdout/stderr never block on a pipe. */
export function openLog(path: string): number {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  let tooBig = false;
  try { tooBig = statSync(path).size > LOG_LIMIT_BYTES; } catch { /* new file */ }
  return openSync(path, tooBig ? "w" : "a", 0o600);
}

/** Last few error-looking lines of helmd's stdout/stderr log (for the diagnostic log; redacted on write). */
export function stderrErrorLines(tail: string | undefined, max = 5): string[] {
  if (!tail) return [];
  return tail.split("\n").map((line) => line.trim())
    .filter((line) => line && /"lvl":"(error|warn)"|\b(error|panic|fatal|exception|EADDRINUSE|EACCES)\b/i.test(line))
    .slice(-max).map((line) => line.slice(0, 400));
}

export function logTail(path: string): string | undefined {
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      const text = buffer.toString("utf8").trim();
      return text || undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------------ */
/* Lifecycle                                                                */
/* ------------------------------------------------------------------------ */

interface Managed {
  child: ChildProcess;
  binary: string;
  exited?: { code: number | null; signal: NodeJS.Signals | null };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface SidecarOptions {
  port?: number;
  findBinary?: () => string | undefined;
  probe?: (port: number) => Promise<boolean>;
  startTimeoutMs?: number;
  /** Extra env for the helmd child, read at spawn time (crash-reporting DSN / `HELM_TELEMETRY=0`). */
  env?: () => Record<string, string>;
}

export class Sidecar {
  private managed?: Managed;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly port: number;
  private readonly findBinary: () => string | undefined;
  private readonly probe: (port: number) => Promise<boolean>;
  private readonly startTimeoutMs: number;
  private readonly extraEnv: () => Record<string, string>;

  constructor(opts: SidecarOptions = {}) {
    this.port = opts.port ?? LOCAL_PORT;
    this.findBinary = opts.findBinary ?? findHelmdBinary;
    this.probe = opts.probe ?? ((port) => probeLocalHealth(port));
    this.startTimeoutMs = opts.startTimeoutMs ?? START_TIMEOUT_MS;
    this.extraEnv = opts.env ?? (() => ({}));
  }

  /** One operation at a time (status / ensure / stop never interleave). */
  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private reap() {
    if (this.managed?.exited) this.managed = undefined;
  }

  private statusFor(running: boolean): LocalPodStatus {
    const binary = this.managed?.binary ?? this.findBinary();
    const managed = running && !!this.managed;
    return {
      bundled: !!binary, running, managed, url: localUrl(this.port),
      ...(managed && this.managed?.child.pid !== undefined && { pid: this.managed.child.pid }),
      ...(binary && { binaryPath: binary }),
    };
  }

  status(): Promise<LocalPodStatus> {
    return this.serial(async () => {
      this.reap();
      return this.statusFor(await this.probe(this.port));
    });
  }

  ensure(): Promise<LocalPodStatus> {
    return this.serial(async () => {
      this.reap();
      // Already answering (ours or external): never spawn a duplicate.
      if (await this.probe(this.port)) return this.statusFor(true);
      // Our child is alive but not healthy yet (still booting): wait for it instead of spawning again.
      if (!this.managed) {
        const binary = this.findBinary();
        if (!binary) return { bundled: false, running: false, managed: false, url: localUrl(this.port), error: "Bundled helmd binary not found." };
        try {
          this.managed = this.spawn(binary);
        } catch (error) {
          diag.error("sidecar", "helmd spawn failed", { error });
          return { bundled: true, running: false, managed: false, url: localUrl(this.port), binaryPath: binary, error: error instanceof Error ? error.message : String(error) };
        }
      }
      const deadline = Date.now() + this.startTimeoutMs;
      for (;;) {
        if (await this.probe(this.port)) return this.statusFor(true);
        const managed = this.managed;
        if (managed?.exited) {
          this.managed = undefined;
          const exit = managed.exited.signal ? `signal ${managed.exited.signal}` : `exit status: ${managed.exited.code}`;
          const path = logPath();
          const tail = path ? logTail(path) : undefined;
          diag.error("sidecar", "helmd exited during startup", { code: managed.exited.code, signal: managed.exited.signal, stderr: stderrErrorLines(tail) });
          return {
            bundled: true, running: false, managed: false, url: localUrl(this.port), binaryPath: managed.binary,
            error: tail ? `helmd exited (${exit}).\n${tail}` : `helmd exited (${exit}).`,
          };
        }
        if (Date.now() >= deadline) {
          diag.warn("sidecar", "helmd start timed out", { timeoutMs: this.startTimeoutMs, port: this.port });
          return { ...this.statusFor(false), error: `helmd did not answer on 127.0.0.1:${this.port} within ${Math.round(this.startTimeoutMs / 1000)}s.` };
        }
        await sleep(POLL_INTERVAL_MS);
      }
    });
  }

  /** Stop the helmd this app started; an external helmd is left alone. */
  stop(): Promise<LocalPodStatus> {
    return this.serial(async () => {
      this.reap();
      const managed = this.managed;
      this.managed = undefined;
      if (managed) {
        diag.info("sidecar", "stopping helmd", { pid: managed.child.pid });
        await terminate(managed);
      }
      return this.statusFor(await this.probe(this.port));
    });
  }

  /** App exit: stop our child, if any (never an external helmd). */
  async shutdownManaged(): Promise<void> {
    const managed = this.managed;
    this.managed = undefined;
    if (managed && !managed.exited) await terminate(managed);
  }

  private spawn(binary: string): Managed {
    const path = logPath();
    let fd: number | undefined;
    try { fd = path ? openLog(path) : undefined; } catch { fd = undefined; }
    let child: ChildProcess;
    try {
      child = spawn(binary, [], {
        env: { ...sidecarEnv(this.port), ...this.extraEnv() },
        stdio: ["ignore", fd ?? "ignore", fd ?? "ignore"],
        windowsHide: true,
        detached: false,
      });
    } catch (error) {
      throw new Error(`Could not start ${binary}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const managed: Managed = { child, binary };
    const startedAt = Date.now();
    diag.info("sidecar", "helmd spawned", { pid: child.pid, port: this.port, binary });
    child.once("exit", (code, signal) => {
      managed.exited = { code, signal };
      const clean = code === 0 || signal === "SIGTERM";
      diag[clean ? "info" : "error"]("sidecar", "helmd exited", {
        code, signal, uptimeMs: Date.now() - startedAt, ...(!clean && path ? { stderr: stderrErrorLines(logTail(path)) } : {}),
      });
    });
    child.once("error", (error) => {
      managed.exited ??= { code: null, signal: null };
      diag.error("sidecar", "helmd process error", { error });
    });
    return managed;
  }
}

/** SIGTERM with a grace period, then SIGKILL. Waits for exit, so no zombie lingers. */
async function terminate(managed: Managed): Promise<void> {
  if (managed.exited) return;
  const exited = new Promise<void>((resolve) => {
    if (managed.exited) return resolve();
    managed.child.once("exit", () => resolve());
  });
  managed.child.kill(process.platform === "win32" ? undefined : "SIGTERM");
  const graceful = await Promise.race([exited.then(() => true), sleep(STOP_GRACE_MS).then(() => false)]);
  if (graceful) return;
  managed.child.kill("SIGKILL");
  await Promise.race([exited, sleep(1000)]);
}
