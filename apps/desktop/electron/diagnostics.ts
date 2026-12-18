/**
 * Helm Desktop main-process diagnostics: a local rotating, redacted JSONL log
 * (`<userData>/logs/main.jsonl` + `main.prev.jsonl`, 2 × 5 MB) for non-crash UX
 * bugs (focus, permissions, dictation, Clips, sidecar), and the main half of
 * the 1-click Diagnostics bundle.
 *
 * Safe before `initDiagnostics` (entries stay in memory and are flushed to disk
 * once the log opens) and in tests (memory only). Never logs transcripts,
 * clipboard contents, prompts or full URLs: callers pass hosts / sizes /
 * statuses, and the redactor strips anything that slips through.
 */
import { RotatingDiagLog, redactDiagText, type DiagArea, type DiagLevel, type DiagLogEntry } from "@helm/protocol";
import { openDiagLog } from "@helm/protocol/diag-log-node";
import { join } from "node:path";
import type { DesktopDiagnosticsBundle, DesktopMemorySnapshot } from "../src/lib/desktop-bridge";
import type { OsPermissionsSnapshot } from "../src/lib/permissions";

let log = new RotatingDiagLog({ memory: 300 });
let logDir: string | null = null;

/** Open `<userDataDir>/logs/main.jsonl`; entries logged before this are flushed into it. */
export function initDiagnostics(userDataDir: string): string {
  if (logDir) return logDir;
  const dir = join(userDataDir, "logs");
  const early = log.tail(300);
  log = openDiagLog(dir, "main", { memory: 300 });
  logDir = dir;
  for (const entry of early) log.write(entry);
  return dir;
}

/** Absolute logs directory (unredacted, for `shell.openPath`), once initialized. */
export const diagnosticsLogDir = (): string | null => logDir;

function write(level: DiagLevel, area: DiagArea, msg: string, data?: Record<string, unknown>): void {
  try { log.log(level, area, msg, data); } catch { /* diagnostics never break the app */ }
}

export const diag = {
  debug: (area: DiagArea, msg: string, data?: Record<string, unknown>) => write("debug", area, msg, data),
  info: (area: DiagArea, msg: string, data?: Record<string, unknown>) => write("info", area, msg, data),
  warn: (area: DiagArea, msg: string, data?: Record<string, unknown>) => write("warn", area, msg, data),
  error: (area: DiagArea, msg: string, data?: Record<string, unknown>) => write("error", area, msg, data),
};

/** Newest `limit` main-process entries (oldest first). */
export const diagTail = (limit = 300): DiagLogEntry[] => log.tail(limit);

/** `scheme://host` only — never a path, query or fragment. */
export function urlSummary(raw: unknown): string {
  try {
    const url = new URL(String(raw));
    return url.host ? `${url.protocol}//${url.host}` : url.protocol;
  } catch {
    return "(invalid url)";
  }
}

/** Host of an origin / URL for diagnostics (`"(invalid url)"` when unparsable). */
export function hostSummary(raw: unknown): string {
  try { return new URL(String(raw)).host || "(none)"; } catch { return "(invalid url)"; }
}

export interface DesktopDiagnosticsInput {
  appVersion: string;
  electronVersion: string;
  chromeVersion?: string;
  platform: string;
  arch: string;
  osRelease?: string;
  osPermissions?: OsPermissionsSnapshot | null;
  memory?: DesktopMemorySnapshot | null;
  limit?: number;
}

/** The main-process half of the Diagnostics bundle (redacted again here on export). */
export function buildDesktopDiagnostics(input: DesktopDiagnosticsInput): DesktopDiagnosticsBundle {
  return {
    generatedAt: new Date().toISOString(),
    appVersion: input.appVersion,
    electronVersion: input.electronVersion,
    ...(input.chromeVersion ? { chromeVersion: input.chromeVersion } : {}),
    platform: input.platform,
    arch: input.arch,
    ...(input.osRelease ? { osRelease: input.osRelease } : {}),
    osPermissions: input.osPermissions ?? null,
    ...(input.memory !== undefined ? { memory: input.memory } : {}),
    logDir: logDir ? redactDiagText(logDir) : null,
    mainEntries: diagTail(input.limit ?? 300),
  };
}

/** Tests only: drop the singleton back to a fresh memory-only log. */
export function resetDiagnosticsForTests(): void {
  log = new RotatingDiagLog({ memory: 300 });
  logDir = null;
}
