/**
 * Managed local engine: the `helmd` sidecar bundled with Helm Desktop.
 *
 * Installers ship `helmd` in the app resources (`resources/bin`). Desktop
 * starts it on demand so a fresh install works with zero setup, and stops only
 * the child it spawned itself: an externally started helmd (CLI, service,
 * another app) is reused and never killed.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, statSync, fstatSync, accessSync, constants } from "node:fs";
import { request } from "node:http";
import { basename, delimiter, join, posix } from "node:path";
import { diag } from "./diagnostics";
import { dataDir } from "./pods";

/** Another port only for running a scratch copy beside the real one (`HELM_LOCAL_PORT`). */
export const LOCAL_PORT = /^\d{4,5}$/.test(process.env.HELM_LOCAL_PORT ?? "") ? Number(process.env.HELM_LOCAL_PORT) : 4242;
const START_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 120;
const STOP_GRACE_MS = 2500;
const PORT_FREE_TIMEOUT_MS = 3000;
const LOG_LIMIT_BYTES = 5 * 1024 * 1024;
const LOG_TAIL_BYTES = 2048;

export const BINARY_NAME = process.platform === "win32" ? "helmd.exe" : "helmd";
export const localUrl = (port = LOCAL_PORT) => `http://127.0.0.1:${port}`;

export interface LocalPodStatus {
  /** A helmd binary is available to start (bundled beside the app, or a dev fallback). */
  bundled: boolean;
  /** helmd answers `GET /health` on the local port. */
  running: boolean;
  /** The running helmd was started (and will be stopped) by this app. */
  managed: boolean;
  url: string;
  pid?: number;
  binaryPath?: string;
  error?: string;
  /** A process holds the port but never answers `/health` (a hung helmd, usually). */
  unresponsive?: boolean;
  /** A non-helmd service answers on the port. */
  otherService?: boolean;
  /** PID / command of the process holding the port, when known. */
  blockingPid?: number;
  blockingCommand?: string;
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

/** Packaged resources, or a local `prepare:sidecar` build — never dev PATH fallbacks. */
export function findBundledHelmdBinary(appDir?: string): string | undefined {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return firstExecutable(bundledCandidates(resourcesPath, appDir));
}

/**
 * Packaged resources, then `<appDir>/resources/bin` (a local `prepare:sidecar` build), then dev fallbacks.
 * `appDir` is Electron's `app.getAppPath()` (apps/desktop in development).
 */
export function findHelmdBinary(appDir?: string): string | undefined {
  return findBundledHelmdBinary(appDir)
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

/**
 * What answers on the loopback port:
 * - `healthy`: helmd's `/health` (HTTP 200, `"service":"helmd"`)
 * - `stopped`: connection refused, nothing listens
 * - `unresponsive`: something accepted the connection (or the attempt timed out) but `/health` never answered
 * - `other_service`: an HTTP server that is not helmd
 */
export type LocalHealthState = "healthy" | "stopped" | "unresponsive" | "other_service";

/** `GET /health` on loopback, classified (see `LocalHealthState`). 2 s tolerates a briefly busy helmd event loop. */
export function probeLocalHealthState(port = LOCAL_PORT, timeoutMs = 2000): Promise<LocalHealthState> {
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let timedOut = false;
    const done = (state: LocalHealthState) => {
      if (settled) return;
      settled = true;
      resolve(state);
    };
    const req = request({ host: "127.0.0.1", port, path: "/health", method: "GET", timeout: timeoutMs, agent: false, headers: { connection: "close" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 64 * 1024) { body = ""; req.destroy(); done("other_service"); }
      });
      res.on("end", () => done(isHelmHealthResponse(res.statusCode ?? 0, body) ? "healthy" : "other_service"));
      // Headers arrived, then the body stalled or the socket died.
      res.on("error", () => done(timedOut ? "unresponsive" : "other_service"));
      res.on("aborted", () => done(timedOut ? "unresponsive" : "other_service"));
    });
    req.on("socket", (socket) => {
      if (!socket.connecting) connected = true;
      socket.once("connect", () => { connected = true; });
    });
    req.on("timeout", () => {
      timedOut = true;
      req.destroy();
      done("unresponsive");
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (timedOut) return done("unresponsive");
      if (error.code === "ECONNREFUSED") return done("stopped");
      if (!connected) return done("stopped");
      // Connected, then the reply was not HTTP (parse error) or the peer hung up without one.
      done(error.code?.startsWith("HPE_") ? "other_service" : "unresponsive");
    });
    req.end();
  });
}

/** `GET /health` on loopback with tight timeouts: true only for a healthy helmd. */
export async function probeLocalHealth(port = LOCAL_PORT, timeoutMs = 2000): Promise<boolean> {
  return (await probeLocalHealthState(port, timeoutMs)) === "healthy";
}

/* ------------------------------------------------------------------------ */
/* Port holder                                                              */
/* ------------------------------------------------------------------------ */

export interface PortHolder {
  pid: number;
  command?: string;
  /** The process is a helmd binary (safe for Force restart to stop). */
  isHelmd: boolean;
}

/** Runs a command and resolves its stdout, or undefined if it is missing / fails / times out. Never throws. */
export type CommandRunner = (command: string, args: readonly string[]) => Promise<string | undefined>;

export const runCommand: CommandRunner = (command, args) => new Promise((resolve) => {
  try {
    execFile(command, [...args], { timeout: 2000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      // lsof exits 1 with partial output when some fds are unreadable: keep what it printed.
      const out = typeof stdout === "string" ? stdout : "";
      resolve(out.trim() ? out : error ? undefined : out);
    });
  } catch {
    resolve(undefined);
  }
});

/** `helmd`, `helmd.exe`, `/Applications/Helm.app/.../helmd` → helmd. */
export function isHelmdCommand(command: string | undefined): boolean {
  if (!command) return false;
  const name = basename(command.trim().replace(/\\/g, "/")).toLowerCase();
  return name === "helmd" || name === "helmd.exe";
}

/** `lsof -Fpc` output: `p<pid>` / `c<command>` field lines. */
export function parseLsof(output: string): { pid: number; command?: string } | undefined {
  let pid: number | undefined;
  let command: string | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      if (pid !== undefined) break;
      const value = Number(line.slice(1));
      if (Number.isInteger(value) && value > 0) pid = value;
    } else if (line.startsWith("c") && pid !== undefined && command === undefined) {
      command = line.slice(1).trim() || undefined;
    }
  }
  return pid === undefined ? undefined : { pid, ...(command && { command }) };
}

/** `ss -ltnpH` output: `users:(("helmd",pid=1234,fd=3))`. */
export function parseSs(output: string, port: number): { pid: number; command?: string } | undefined {
  for (const line of output.split(/\r?\n/)) {
    if (!new RegExp(`[:.]${port}\\s`).test(`${line} `)) continue;
    const match = /\(\("([^"]*)",pid=(\d+)/.exec(line);
    if (match) return { pid: Number(match[2]), ...(match[1] && { command: match[1] }) };
  }
  return undefined;
}

/** `netstat -ano -p TCP` output: `TCP  127.0.0.1:4242  0.0.0.0:0  LISTENING  1234`. */
export function parseNetstat(output: string, port: number): number | undefined {
  for (const line of output.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || !/^TCP$/i.test(cols[0]!) || !/LISTEN/i.test(cols[3]!)) continue;
    if (!cols[1]!.endsWith(`:${port}`)) continue;
    const pid = Number(cols[4]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return undefined;
}

/** `tasklist /FO CSV /NH` output: `"helmd.exe","1234",...`. */
export function parseTasklist(output: string): string | undefined {
  const match = /^"([^"]+)"/m.exec(output.trim());
  return match?.[1];
}

/**
 * Best-effort: which process listens on `port`? Uses `lsof` (macOS/Linux), then
 * `ss` (Linux), or `netstat` + `tasklist` (Windows). Returns undefined when the
 * tools are missing or nothing is found; never throws.
 */
export async function inspectPortHolder(port = LOCAL_PORT, run: CommandRunner = runCommand, platform: NodeJS.Platform = process.platform): Promise<PortHolder | undefined> {
  try {
    let found: { pid: number; command?: string } | undefined;
    if (platform === "win32") {
      const netstat = await run("netstat", ["-ano", "-p", "TCP"]);
      const pid = netstat ? parseNetstat(netstat, port) : undefined;
      if (pid === undefined) return undefined;
      const tasks = await run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
      const command = tasks ? parseTasklist(tasks) : undefined;
      found = { pid, ...(command && { command }) };
    } else {
      const lsof = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"]);
      found = lsof ? parseLsof(lsof) : undefined;
      if (!found && platform === "linux") {
        const ss = await run("ss", ["-ltnpH", `sport = :${port}`]);
        found = ss ? parseSs(ss, port) : undefined;
      }
      if (found && !isHelmdCommand(found.command)) {
        // lsof truncates names (and ss may omit them): ask ps for the full executable name.
        const comm = (await run("ps", ["-o", "comm=", "-p", String(found.pid)]))?.trim();
        if (comm) found = { ...found, command: isHelmdCommand(comm) ? comm : found.command ?? comm };
      }
    }
    if (!found) return undefined;
    return { pid: found.pid, ...(found.command && { command: found.command }), isHelmd: isHelmdCommand(found.command) };
  } catch {
    return undefined;
  }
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

/**
 * The last `LOG_TAIL_BYTES` of helmd's log, starting no earlier than `fromOffset`
 * (the log size right before a spawn), so lines from earlier runs never show up
 * in a startup error.
 */
export function logTail(path: string, fromOffset = 0): string | undefined {
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      // Truncated since (offset past the end): everything left is new.
      const from = fromOffset > size ? 0 : Math.max(0, fromOffset);
      const start = Math.max(from, size - LOG_TAIL_BYTES);
      const length = size - start;
      if (length <= 0) return undefined;
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, start);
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
  /** Log size right before this spawn: startup errors only show bytes written after it. */
  logOffset: number;
  exited?: { code: number | null; signal: NodeJS.Signals | null };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `process.kill(pid, 0)`: EPERM still means the process exists. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface SidecarOptions {
  port?: number;
  findBinary?: () => string | undefined;
  probeState?: (port: number) => Promise<LocalHealthState>;
  /** Who holds the port (`inspectPortHolder` by default). */
  inspectPort?: (port: number) => Promise<PortHolder | undefined>;
  /** Signal a PID that is not our child (Force restart of a verified hung helmd). */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  startTimeoutMs?: number;
  /** SIGTERM → SIGKILL grace for Force restart. */
  stopGraceMs?: number;
  /** Extra env for the helmd child, read at spawn time (crash-reporting DSN / `HELM_TELEMETRY=0`). */
  env?: () => Record<string, string>;
}

export class Sidecar {
  /** The app is quitting: nothing is started any more. */
  private closing = false;
  private managed?: Managed;
  /** This app started the helmd that runs, and stops it when it quits. */
  get owns(): boolean { return !!this.managed && !this.managed.exited; }
  private queue: Promise<unknown> = Promise.resolve();
  private readonly port: number;
  private readonly findBinary: () => string | undefined;
  private readonly probe: (port: number) => Promise<LocalHealthState>;
  private readonly inspectPort: (port: number) => Promise<PortHolder | undefined>;
  private readonly killPid: (pid: number, signal: NodeJS.Signals) => void;
  private readonly startTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly extraEnv: () => Record<string, string>;

  constructor(opts: SidecarOptions = {}) {
    this.port = opts.port ?? LOCAL_PORT;
    this.findBinary = opts.findBinary ?? findHelmdBinary;
    this.probe = opts.probeState ?? ((port) => probeLocalHealthState(port));
    this.inspectPort = opts.inspectPort ?? ((port) => inspectPortHolder(port));
    this.killPid = opts.kill ?? ((pid, signal) => { process.kill(pid, signal); });
    this.startTimeoutMs = opts.startTimeoutMs ?? START_TIMEOUT_MS;
    this.stopGraceMs = opts.stopGraceMs ?? STOP_GRACE_MS;
    this.extraEnv = opts.env ?? (() => ({}));
  }

  /** One operation at a time (status / ensure / stop / forceRestart never interleave). */
  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private reap() {
    if (this.managed?.exited) this.managed = undefined;
  }

  private liveManaged(): Managed | undefined {
    return this.managed && !this.managed.exited ? this.managed : undefined;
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

  /** Who holds the port: the OS answer, else our own child. */
  private async holder(): Promise<PortHolder | undefined> {
    const found = await this.inspectPort(this.port).catch(() => undefined);
    if (found) return found;
    const pid = this.liveManaged()?.child.pid;
    return pid === undefined ? undefined : { pid, command: "helmd", isHelmd: true };
  }

  /** Port taken by something that is not a healthy helmd: report it, never spawn a duplicate (EADDRINUSE). */
  private async blockedStatus(state: "unresponsive" | "other_service", holder?: PortHolder): Promise<LocalPodStatus> {
    holder ??= await this.holder();
    const own = holder !== undefined && holder.pid === this.liveManaged()?.child.pid;
    const helmd = holder?.isHelmd || own;
    const who = holder ? `${holder.command ?? "unknown"}, PID ${holder.pid}` : undefined;
    const error = state === "unresponsive"
      ? helmd
        ? `An unresponsive helmd process (PID ${holder!.pid}) is holding port ${this.port}.`
        : who
          ? `Another process (${who}) is holding port ${this.port} and not answering.`
          : `A process is holding port ${this.port} but not answering /health.`
      : who
        ? `Another process (${who}) is using port ${this.port}.`
        : `Another service is using port ${this.port}.`;
    return {
      ...this.statusFor(false),
      ...(state === "unresponsive" ? { unresponsive: true } : { otherService: true }),
      ...(holder && { blockingPid: holder.pid }),
      ...(holder?.command && { blockingCommand: holder.command }),
      error,
    };
  }

  status(): Promise<LocalPodStatus> {
    return this.serial(async () => {
      this.reap();
      const state = await this.probe(this.port);
      if (state === "unresponsive" || state === "other_service") return this.blockedStatus(state);
      return this.statusFor(state === "healthy");
    });
  }

  ensure(): Promise<LocalPodStatus> {
    return this.serial(() => this.ensureNow());
  }

  private async ensureNow(): Promise<LocalPodStatus> {
    this.reap();
    const state = await this.probe(this.port);
    // Already answering (ours or external): never spawn a duplicate.
    if (state === "healthy") return this.statusFor(true);
    // Something else holds the port (a hung helmd, another app): spawning would only crash with EADDRINUSE.
    if (state === "other_service" || (state === "unresponsive" && !this.liveManaged())) {
      const status = await this.blockedStatus(state);
      diag.warn("sidecar", "port blocked, not spawning helmd", { port: this.port, state, pid: status.blockingPid, command: status.blockingCommand });
      return status;
    }
    // Our child is alive but not healthy yet (still booting): wait for it instead of spawning again.
    if (this.closing) return this.statusFor(false);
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
      if (this.closing) return this.statusFor(false);
      const current = await this.probe(this.port);
      if (current === "healthy") return this.statusFor(true);
      const managed = this.managed;
      if (managed?.exited) {
        this.managed = undefined;
        const exit = managed.exited.signal ? `signal ${managed.exited.signal}` : `exit status: ${managed.exited.code}`;
        const path = logPath();
        const tail = path ? logTail(path, managed.logOffset) : undefined;
        diag.error("sidecar", "helmd exited during startup", { code: managed.exited.code, signal: managed.exited.signal, stderr: stderrErrorLines(tail) });
        return {
          bundled: true, running: false, managed: false, url: localUrl(this.port), binaryPath: managed.binary,
          error: tail ? `helmd exited (${exit}).\n${tail}` : `helmd exited (${exit}).`,
        };
      }
      if (Date.now() >= deadline) {
        diag.warn("sidecar", "helmd start timed out", { timeoutMs: this.startTimeoutMs, port: this.port, state: current });
        if (current === "unresponsive" || current === "other_service") return this.blockedStatus(current);
        return { ...this.statusFor(false), error: `helmd did not answer on 127.0.0.1:${this.port} within ${Math.round(this.startTimeoutMs / 1000)}s.` };
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  /** Stop the helmd this app started; an external helmd is left alone. */
  stop(): Promise<LocalPodStatus> {
    return this.serial(async () => {
      this.reap();
      const managed = this.managed;
      this.managed = undefined;
      if (managed) {
        diag.info("sidecar", "stopping helmd", { pid: managed.child.pid });
        await terminate(managed, this.stopGraceMs);
      }
      const state = await this.probe(this.port);
      if (state === "unresponsive" || state === "other_service") return this.blockedStatus(state);
      return this.statusFor(state === "healthy");
    });
  }

  /**
   * Force restart: stop whatever helmd holds the port (our child, or a process
   * verified as helmd), wait for the port to free, then start a fresh helmd.
   * Never kills a process that is not helmd: that returns an error naming it.
   */
  forceRestart(): Promise<LocalPodStatus> {
    return this.serial(async () => {
      this.reap();
      const own = this.liveManaged();
      const holder = await this.inspectPort(this.port).catch(() => undefined);
      if (holder && !holder.isHelmd && holder.pid !== own?.child.pid) {
        diag.warn("sidecar", "force restart refused: port held by another process", { port: this.port, pid: holder.pid, command: holder.command });
        const state = await this.probe(this.port);
        const base = await this.blockedStatus(state === "other_service" ? "other_service" : "unresponsive", holder);
        return {
          ...base,
          error: `Port ${this.port} is held by ${holder.command ?? "another process"} (PID ${holder.pid}), which is not helmd. Helm will not stop it; quit that app or free the port.`,
        };
      }
      if (own) {
        diag.info("sidecar", "force restart: stopping managed helmd", { pid: own.child.pid });
        this.managed = undefined;
        await terminate(own, this.stopGraceMs);
      }
      if (holder && holder.pid !== own?.child.pid) {
        diag.info("sidecar", "force restart: stopping helmd holding the port", { pid: holder.pid, command: holder.command });
        const stopped = await this.terminatePid(holder.pid);
        if (!stopped) {
          return { ...(await this.blockedStatus("unresponsive", holder)), error: `Could not stop helmd (PID ${holder.pid}) holding port ${this.port}.` };
        }
      }
      if (!holder && !own) {
        const state = await this.probe(this.port);
        if (state !== "stopped" && state !== "healthy") {
          // Cannot verify what holds the port, so do not kill anything.
          const base = await this.blockedStatus(state);
          return { ...base, error: `${base.error} Helm could not identify the process, so it was not stopped.` };
        }
      }
      if (!(await this.waitForPortFree())) {
        const state = await this.probe(this.port);
        if (state === "unresponsive" || state === "other_service") return this.blockedStatus(state);
      }
      return this.ensureNow();
    });
  }

  /** SIGTERM, a grace period, then SIGKILL. True once the PID is gone. */
  private async terminatePid(pid: number): Promise<boolean> {
    const waitGone = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (!pidAlive(pid)) return true;
        await sleep(50);
      }
      return !pidAlive(pid);
    };
    try { this.killPid(pid, "SIGTERM"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      diag.warn("sidecar", "SIGTERM failed", { pid, error });
    }
    if (await waitGone(this.stopGraceMs)) return true;
    try { this.killPid(pid, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      diag.warn("sidecar", "SIGKILL failed", { pid, error });
    }
    return waitGone(1000);
  }

  /** Until nothing listens on the port (true) or the timeout passes (false). */
  private async waitForPortFree(): Promise<boolean> {
    const deadline = Date.now() + PORT_FREE_TIMEOUT_MS;
    for (;;) {
      const state = await this.probe(this.port);
      if (state === "stopped") return true;
      if (Date.now() >= deadline) return false;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  /** App exit: stop our child, if any (never an external helmd). */
  async shutdownManaged(): Promise<void> {
    this.closing = true;
    const managed = this.managed;
    this.managed = undefined;
    if (managed && !managed.exited) await terminate(managed, this.stopGraceMs);
    // A restart in progress still has to finish stopping the old helmd.
    await Promise.race([this.serial(async () => {}), sleep(this.stopGraceMs + 1500)]);
  }

  private spawn(binary: string): Managed {
    const path = logPath();
    let fd: number | undefined;
    try { fd = path ? openLog(path) : undefined; } catch { fd = undefined; }
    // Append mode: the current size is where this run starts (0 when openLog truncated or created it).
    let logOffset = 0;
    if (fd !== undefined) {
      try { logOffset = fstatSync(fd).size; } catch { logOffset = 0; }
    }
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
    const managed: Managed = { child, binary, logOffset };
    const startedAt = Date.now();
    diag.info("sidecar", "helmd spawned", { pid: child.pid, port: this.port, binary });
    child.once("exit", (code, signal) => {
      managed.exited = { code, signal };
      const clean = code === 0 || signal === "SIGTERM";
      diag[clean ? "info" : "error"]("sidecar", "helmd exited", {
        code, signal, uptimeMs: Date.now() - startedAt, ...(!clean && path ? { stderr: stderrErrorLines(logTail(path, logOffset)) } : {}),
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
async function terminate(managed: Managed, graceMs = STOP_GRACE_MS): Promise<void> {
  if (managed.exited) return;
  const exited = new Promise<void>((resolve) => {
    managed.child.once("exit", () => resolve());
  });
  managed.child.kill(process.platform === "win32" ? undefined : "SIGTERM");
  const graceful = await Promise.race([exited.then(() => true), sleep(graceMs).then(() => false)]);
  if (graceful) return;
  managed.child.kill("SIGKILL");
  await Promise.race([exited, sleep(1000)]);
}
