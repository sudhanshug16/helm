/**
 * Crash & error reporting preference for Helm Desktop, persisted in
 * `userData/telemetry.json`. Electron-free so it can be unit tested; the
 * Sentry wiring lives in `sentry.ts`.
 *
 * Default: on when this build has a Sentry DSN, until the user turns it off.
 * The live `enabled` flag is consulted by every `beforeSend` / transport send,
 * so toggling it off stops all outgoing events immediately (no restart).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IPC } from "./channels";

export const TELEMETRY_FILE = "telemetry.json";

export interface TelemetryStatus {
  /** This build (or env) has a Sentry DSN. */
  configured: boolean;
  /** The user's preference (default true). */
  enabled: boolean;
  /** `configured && enabled`: events are being sent. */
  active: boolean;
  environment: "development" | "production";
  release: string;
}

/** Saved preference, or `undefined` when never set / unreadable. */
export function readTelemetryPref(userDataDir: string): boolean | undefined {
  try {
    const path = join(userDataDir, TELEMETRY_FILE);
    if (!existsSync(path)) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { enabled?: unknown };
    return typeof parsed.enabled === "boolean" ? parsed.enabled : undefined;
  } catch {
    return undefined;
  }
}

/** Atomically persist the preference. */
export function writeTelemetryPref(userDataDir: string, enabled: boolean): void {
  mkdirSync(userDataDir, { recursive: true });
  const path = join(userDataDir, TELEMETRY_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ enabled, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export interface TelemetryControllerOptions {
  userDataDir: string;
  dsn: string | undefined;
  /** Optional separate DSN for the bundled `helmd` sidecar (falls back to `dsn`). */
  sidecarDsn?: string | undefined;
  release: string;
  environment: "development" | "production";
  /** Called when reporting becomes active mid-session (lazy SDK init). */
  onActivate?: () => void;
}

export class TelemetryController {
  private enabledPref: boolean;

  constructor(private readonly opts: TelemetryControllerOptions) {
    this.enabledPref = readTelemetryPref(opts.userDataDir) ?? true;
  }

  get dsn(): string | undefined { return this.opts.dsn; }
  get configured(): boolean { return !!this.opts.dsn; }
  get enabled(): boolean { return this.enabledPref; }
  /** Live gate for every outgoing event. */
  get active(): boolean { return this.configured && this.enabledPref; }

  status(): TelemetryStatus {
    return { configured: this.configured, enabled: this.enabledPref, active: this.active, environment: this.opts.environment, release: this.opts.release };
  }

  setEnabled(enabled: boolean): TelemetryStatus {
    const wasActive = this.active;
    this.enabledPref = enabled;
    try { writeTelemetryPref(this.opts.userDataDir, enabled); } catch { /* keep the in-memory choice even if the disk is read-only */ }
    if (!wasActive && this.active) this.opts.onActivate?.();
    return this.status();
  }

  /**
   * Env overlay for the managed helmd sidecar: forward the DSN while active,
   * otherwise force `HELM_TELEMETRY=0` (overrides any inherited DSN).
   */
  sidecarEnv(): Record<string, string> {
    const dsn = this.opts.sidecarDsn || this.opts.dsn;
    return this.active && dsn ? { HELM_SENTRY_DSN: dsn, HELM_TELEMETRY: "1" } : { HELM_TELEMETRY: "0" };
  }
}

type Handle = (channel: string, fn: (...args: unknown[]) => unknown) => void;

/** `helm:telemetry:get` / `helm:telemetry:set` (shell-only; `handle` enforces the sender). */
export function registerTelemetryIpc(handle: Handle, controller: TelemetryController): void {
  handle(IPC.telemetryGet, () => controller.status());
  handle(IPC.telemetrySet, (enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new Error("Invalid telemetry preference.");
    return controller.setEnabled(enabled);
  });
}
