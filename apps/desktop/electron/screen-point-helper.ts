/**
 * Protocol + process wrapper for `helm-screen-point` (`scripts/helm-screen-point.swift`), the macOS
 * Accessibility element hit-tester behind Point & Ask.
 *
 * The helper is spawned on demand only while Point mode is active and stopped as soon as it is
 * dismissed (zero background CPU/RAM). It speaks line-delimited JSON over stdio; each request
 * carries an `id` echoed in its response. A crashed helper rejects its in-flight requests and is
 * respawned on the next request; a hung one times out per request.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { PointRect } from "../src/lib/point-context";
import { bundledCandidates, firstExecutable } from "./sidecar";

export const SCREEN_POINT_BINARY = "helm-screen-point";
const DEFAULT_TIMEOUT_MS = 900;
const MAX_TEXT = 600;
const MAX_CONTEXT = 4000;

/** An OS element under the cursor (macOS logical points). */
export interface ScreenPointElementHit {
  helm?: false;
  appName?: string;
  bundleId?: string;
  pid?: number;
  windowId?: number;
  windowTitle?: string;
  role: string;
  subrole?: string;
  title?: string;
  description?: string;
  value?: string;
  bounds?: PointRect;
  snippet?: string;
  contextText?: string;
}

/** The topmost window under the cursor belongs to Helm: hit-test its DOM instead. */
export interface ScreenPointHelmHit {
  helm: true;
  pid?: number;
  windowId?: number;
}

export type ScreenPointHit = ScreenPointElementHit | ScreenPointHelmHit;

export type ScreenPointCommand =
  | { cmd: "perm" }
  | { cmd: "prompt" }
  | { cmd: "hit"; x: number; y: number; helmPid?: number; ignoreWindowIds?: number[] };

export type ScreenPointLine =
  | { kind: "ready"; trusted: boolean }
  | { kind: "response"; id: number; ok: true; trusted?: boolean; hit?: ScreenPointHit | null }
  | { kind: "response"; id: number; ok: false; code: string; error: string; window?: { pid?: number; windowId?: number; appName?: string } }
  /** A response without a usable id (e.g. bad JSON): logged, never matched. */
  | { kind: "orphan"; code: string; error: string };

/** One request line (with trailing newline). Coordinates are rounded to 0.5 pt and must be finite. */
export function buildScreenPointRequest(id: number, command: ScreenPointCommand): string {
  if (command.cmd === "hit") {
    if (!Number.isFinite(command.x) || !Number.isFinite(command.y)) throw new Error("hit needs finite coordinates");
    const round = (n: number) => Math.round(n * 2) / 2;
    return `${JSON.stringify({
      id,
      cmd: "hit",
      x: round(command.x),
      y: round(command.y),
      ...(command.helmPid !== undefined && { helmPid: command.helmPid }),
      ...(command.ignoreWindowIds?.length && { ignoreWindowIds: command.ignoreWindowIds.filter(Number.isInteger) }),
    })}\n`;
  }
  return `${JSON.stringify({ id, cmd: command.cmd })}\n`;
}

const str = (value: unknown, max = MAX_TEXT): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

const int = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) ? value : undefined);

/** Validate a `bounds` object (finite numbers, non-negative size); undefined otherwise. */
export function normalizeBounds(raw: unknown): PointRect | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { x, y, width, height } = raw as Record<string, unknown>;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
  if ((width as number) <= 0 || (height as number) <= 0) return undefined;
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

/** Validate a raw `hit` payload into a typed hit (null = nothing under the point). */
export function normalizeHit(raw: unknown): ScreenPointHit | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.helm === true) {
    return { helm: true, ...(int(value.pid) !== undefined && { pid: int(value.pid) }), ...(int(value.windowId) !== undefined && { windowId: int(value.windowId) }) };
  }
  const bounds = normalizeBounds(value.bounds);
  const hit: ScreenPointElementHit = { role: str(value.role, 60) ?? "AXUnknown" };
  const fields = {
    appName: str(value.appName, 120), bundleId: str(value.bundleId, 200), windowTitle: str(value.windowTitle, 300),
    subrole: str(value.subrole, 60), title: str(value.title), description: str(value.description), value: str(value.value),
    snippet: str(value.snippet, 120), contextText: str(value.contextText, MAX_CONTEXT),
  };
  for (const [key, field] of Object.entries(fields)) if (field) (hit as unknown as Record<string, unknown>)[key] = field;
  if (int(value.pid) !== undefined) hit.pid = int(value.pid);
  if (int(value.windowId) !== undefined) hit.windowId = int(value.windowId);
  if (bounds) hit.bounds = bounds;
  return hit;
}

/** Parse one stdout line; undefined for blank / non-JSON / unrecognised lines. */
export function parseScreenPointLine(line: string): ScreenPointLine | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.event === "ready") return { kind: "ready", trusted: value.trusted === true };
  if (typeof value.ok !== "boolean") return undefined;
  const id = int(value.id);
  if (!value.ok) {
    const code = str(value.code, 60) ?? "error";
    const error = str(value.error, 300) ?? "Screen point helper failed.";
    if (id === undefined) return { kind: "orphan", code, error };
    const win = value.window && typeof value.window === "object" ? value.window as Record<string, unknown> : undefined;
    return {
      kind: "response", id, ok: false, code, error,
      ...(win && { window: { pid: int(win.pid), windowId: int(win.windowId), appName: str(win.appName, 120) } }),
    };
  }
  if (id === undefined) return undefined;
  return {
    kind: "response", id, ok: true,
    ...(typeof value.trusted === "boolean" && { trusted: value.trusted }),
    ...("hit" in value && { hit: normalizeHit(value.hit) }),
  };
}

export function findScreenPointBinary(appDir?: string): string | undefined {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return firstExecutable(bundledCandidates(resourcesPath, appDir, SCREEN_POINT_BINARY));
}

export class ScreenPointHelperError extends Error {
  constructor(readonly code: string, message: string, readonly window?: { pid?: number; windowId?: number; appName?: string }) {
    super(message);
    this.name = "ScreenPointHelperError";
  }
}

export interface ScreenPointHelperOptions {
  findBinary?: () => string | undefined;
  spawnProcess?: (binary: string) => ChildProcess;
  timeoutMs?: number;
  onLog?: (message: string, fields?: Record<string, unknown>) => void;
}

interface Pending {
  resolve: (line: Extract<ScreenPointLine, { kind: "response"; ok: true }>) => void;
  reject: (error: ScreenPointHelperError) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ScreenPointHelper {
  private child?: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private lastTrusted?: boolean;

  constructor(private readonly opts: ScreenPointHelperOptions = {}) {}

  get running(): boolean {
    return Boolean(this.child);
  }

  /** Whether the helper binary exists in this build (macOS builds only). */
  get available(): boolean {
    return Boolean((this.opts.findBinary ?? findScreenPointBinary)());
  }

  /** Last `trusted` value the helper reported (ready line or `perm`). */
  get trusted(): boolean | undefined {
    return this.lastTrusted;
  }

  async permission(): Promise<boolean> {
    const res = await this.request({ cmd: "perm" });
    this.lastTrusted = res.trusted === true;
    return this.lastTrusted;
  }

  /** Show the macOS Accessibility prompt (registers Helm in System Settings). */
  async prompt(): Promise<boolean> {
    const res = await this.request({ cmd: "prompt" }, 3000);
    this.lastTrusted = res.trusted === true;
    return this.lastTrusted;
  }

  async hit(x: number, y: number, extra: { helmPid?: number; ignoreWindowIds?: number[] } = {}): Promise<ScreenPointHit | null> {
    const res = await this.request({ cmd: "hit", x, y, ...extra });
    return res.hit ?? null;
  }

  request(command: ScreenPointCommand, timeoutMs = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS): Promise<Extract<ScreenPointLine, { kind: "response"; ok: true }>> {
    let child: ChildProcess;
    try {
      child = this.ensure();
    } catch (error) {
      return Promise.reject(error instanceof ScreenPointHelperError ? error : new ScreenPointHelperError("spawn_failed", String(error)));
    }
    const id = this.nextId++;
    let line: string;
    try {
      line = buildScreenPointRequest(id, command);
    } catch (error) {
      return Promise.reject(new ScreenPointHelperError("bad_request", error instanceof Error ? error.message : String(error)));
    }
    return new Promise<Extract<ScreenPointLine, { kind: "response"; ok: true }>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new ScreenPointHelperError("timeout", `Screen point helper did not answer "${command.cmd}" in ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin?.write(line);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new ScreenPointHelperError("write_failed", error instanceof Error ? error.message : String(error)));
      }
    });
  }

  private ensure(): ChildProcess {
    if (this.child) return this.child;
    const binary = (this.opts.findBinary ?? findScreenPointBinary)();
    if (!binary) throw new ScreenPointHelperError("missing_helper", "The screen point helper is not part of this build.");
    let child: ChildProcess;
    try {
      child = (this.opts.spawnProcess ?? defaultSpawn)(binary);
    } catch (error) {
      throw new ScreenPointHelperError("spawn_failed", error instanceof Error ? error.message : String(error));
    }
    this.child = child;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-400); });
    if (child.stdout) {
      createInterface({ input: child.stdout }).on("line", (raw) => {
        if (this.child !== child) return;
        const parsed = parseScreenPointLine(raw);
        if (!parsed) return;
        if (parsed.kind === "ready") {
          this.lastTrusted = parsed.trusted;
          return;
        }
        if (parsed.kind === "orphan") {
          this.opts.onLog?.("screen point helper orphan error", { code: parsed.code });
          return;
        }
        const pending = this.pending.get(parsed.id);
        if (!pending) return;
        this.pending.delete(parsed.id);
        clearTimeout(pending.timer);
        if (parsed.ok) pending.resolve(parsed);
        else {
          if (parsed.code === "not_trusted") this.lastTrusted = false;
          pending.reject(new ScreenPointHelperError(parsed.code, parsed.error, parsed.window));
        }
      });
    }
    const fail = (code: string, message: string) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.rejectAll(code, message);
      this.opts.onLog?.("screen point helper stopped", { code, message });
    };
    child.on("error", (error) => fail("spawn_failed", error.message));
    child.on("exit", (code, signal) => fail("exited", `Screen point helper exited (${signal ?? `code ${code}`})${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    return child;
  }

  private rejectAll(code: string, message: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new ScreenPointHelperError(code, message));
    }
  }

  /** Close stdin (the helper exits on EOF) and kill it; in-flight requests reject with `stopped`. */
  stop(): void {
    const child = this.child;
    this.child = undefined;
    this.rejectAll("stopped", "Screen point helper was stopped.");
    if (!child) return;
    try { child.stdin?.end(); } catch { /* ignore */ }
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  }

  dispose(): void {
    this.stop();
  }
}

function defaultSpawn(binary: string): ChildProcess {
  return spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}
