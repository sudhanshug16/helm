/**
 * Bare single-modifier Dictation hotkey (e.g. tap Right Option) on macOS.
 *
 * Electron's `globalShortcut` cannot bind a lone modifier, so this spawns the bundled
 * `helm-modifier-key` CGEventTap helper (`scripts/helm-modifier-key.swift`, compiled by
 * `prepare-sidecar.ts`) and turns its newline-delimited JSON into tap / hold events.
 * The helper exits as soon as its stdin closes, so stopping (or Helm crashing) never orphans it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { singleModifierInfo } from "../src/lib/shortcut-recorder";
import { bundledCandidates, firstExecutable } from "./sidecar";

export const MODIFIER_HOTKEY_BINARY = "helm-modifier-key";
const READY_TIMEOUT_MS = 2000;

export type ModifierHotkeyEvent =
  | { event: "ready" }
  | { event: "toggle" }
  | { event: "hold_start" }
  | { event: "hold_end" }
  | { event: "error"; code: string; message: string };

export type ModifierHotkeyAction = "toggle" | "start" | "stop";

/** Parse one stdout line from `helm-modifier-key`; undefined for blank / unknown / malformed lines. */
export function parseModifierHotkeyEvent(line: string): ModifierHotkeyEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const { event, code, message } = raw as Record<string, unknown>;
  switch (event) {
    case "ready":
    case "toggle":
    case "hold_start":
    case "hold_end":
      return { event };
    case "error":
      return {
        event,
        code: typeof code === "string" ? code : "unknown",
        message: typeof message === "string" && message ? message : "Modifier-key hotkey helper failed.",
      };
    default:
      return undefined;
  }
}

/** macOS `CGKeyCode` for a single-modifier shortcut token (`RightOption` → 61); undefined otherwise. */
export function modifierKeyCodeFor(shortcut: string): number | undefined {
  return singleModifierInfo(shortcut)?.macKeyCode;
}

/** Dictation action for a helper event: tap toggles, hold is push-to-talk. */
export function modifierHotkeyAction(event: ModifierHotkeyEvent): ModifierHotkeyAction | undefined {
  if (event.event === "toggle") return "toggle";
  if (event.event === "hold_start") return "start";
  if (event.event === "hold_end") return "stop";
  return undefined;
}

export function findModifierHotkeyBinary(appDir?: string): string | undefined {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return firstExecutable(bundledCandidates(resourcesPath, appDir, MODIFIER_HOTKEY_BINARY));
}

export type ModifierHotkeyStartResult = { ok: true } | { ok: false; code: string; error: string };

export interface ModifierHotkeyMonitorOptions {
  findBinary?: () => string | undefined;
  spawnProcess?: (binary: string, args: string[]) => ChildProcess;
  /** Called after `ready` when the helper exits or reports an error on its own. */
  onFailure?: (code: string, error: string) => void;
}

export class ModifierHotkeyMonitor {
  private child?: ChildProcess;
  private keyCode?: number;
  private settlePending?: (result: ModifierHotkeyStartResult) => void;

  constructor(private readonly opts: ModifierHotkeyMonitorOptions = {}) {}

  get running(): boolean {
    return Boolean(this.child);
  }

  /** Spawn the helper for `keyCode`; resolves once it reports `ready` (or fails / times out). */
  start(keyCode: number, onAction: (action: ModifierHotkeyAction) => void): Promise<ModifierHotkeyStartResult> {
    if (this.child && this.keyCode === keyCode) return Promise.resolve({ ok: true });
    this.stop();
    const binary = (this.opts.findBinary ?? findModifierHotkeyBinary)();
    if (!binary) {
      return Promise.resolve({
        ok: false,
        code: "missing_helper",
        error: "The Right Option hotkey helper is missing from this build. Pick a key combination instead.",
      });
    }

    let child: ChildProcess;
    try {
      child = (this.opts.spawnProcess ?? defaultSpawn)(binary, [String(keyCode)]);
    } catch (error) {
      return Promise.resolve({ ok: false, code: "spawn_failed", error: error instanceof Error ? error.message : String(error) });
    }
    this.child = child;
    this.keyCode = keyCode;

    return new Promise((resolve) => {
      let settled = false;
      const settle = (result: ModifierHotkeyStartResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.settlePending === settle) this.settlePending = undefined;
        resolve(result);
      };
      this.settlePending = settle;
      // No `ready` in time: keep it running and assume success (events will still flow).
      const timer = setTimeout(() => settle({ ok: true }), READY_TIMEOUT_MS);
      let stderr = "";

      child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-500); });
      if (child.stdout) {
        createInterface({ input: child.stdout }).on("line", (line) => {
          const event = parseModifierHotkeyEvent(line);
          if (!event || this.child !== child) return;
          if (event.event === "ready") return settle({ ok: true });
          if (event.event === "error") {
            const wasSettled = settled;
            settle({ ok: false, code: event.code, error: event.message });
            // The helper exits after reporting an error; detach so its exit isn't reported twice.
            this.stop();
            if (wasSettled) this.opts.onFailure?.(event.code, event.message);
            return;
          }
          const action = modifierHotkeyAction(event);
          if (action) onAction(action);
        });
      }
      child.on("error", (error) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.keyCode = undefined;
        if (settled) this.opts.onFailure?.("spawn_failed", error.message);
        settle({ ok: false, code: "spawn_failed", error: error.message });
      });
      child.on("exit", (code, signal) => {
        if (this.child !== child) return; // stopped on purpose
        this.child = undefined;
        this.keyCode = undefined;
        const error = `Modifier-key hotkey helper exited (${signal ?? `code ${code}`})${stderr.trim() ? `: ${stderr.trim()}` : ""}`;
        if (settled) this.opts.onFailure?.("exited", error);
        settle({ ok: false, code: "exited", error });
      });
    });
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    this.keyCode = undefined;
    this.settlePending?.({ ok: false, code: "stopped", error: "Modifier-key hotkey was stopped." });
    if (!child) return;
    try { child.stdin?.end(); } catch { /* ignore */ }
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  }

  dispose(): void {
    this.stop();
  }
}

function defaultSpawn(binary: string, args: string[]): ChildProcess {
  return spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}
