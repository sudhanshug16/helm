import { DiagRing, makeDiagEntry, type DiagArea, type DiagLevel, type DiagLogEntry } from "@helm/protocol";

/**
 * Renderer half of Helm's diagnostics: a tiny in-memory ring (last 100
 * entries, redacted on write) of uncaught errors, unhandled rejections and
 * explicit notes. Nothing is persisted and nothing is monkey-patched: only
 * `error` / `unhandledrejection` listeners are added, once.
 */

const RENDERER_DIAG_CAPACITY = 100;
const ring = new DiagRing(RENDERER_DIAG_CAPACITY);
let installedOn: EventTarget | undefined;
let detach: (() => void) | undefined;

/** Record an explicit diagnostic note (never pass transcripts, prompts or clipboard text). */
export function noteDiagnostic(area: DiagArea, msg: string, data?: Record<string, unknown>, level: DiagLevel = "info"): void {
  try { ring.push(makeDiagEntry(level, area, msg, data)); } catch { /* diagnostics never break the UI */ }
}

/** Newest renderer entries, oldest first. */
export function rendererDiagnosticEntries(limit = RENDERER_DIAG_CAPACITY): DiagLogEntry[] {
  return ring.entries(limit);
}

function errorData(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack.split("\n").slice(0, 6).join("\n") } : {}) };
  }
  return { value: typeof error === "string" ? error : (() => { try { return JSON.stringify(error); } catch { return String(error); } })() };
}

/** Listen for uncaught errors / unhandled rejections on `target` (default `window`). Idempotent. */
export function installRendererDiagnostics(target: EventTarget | undefined = typeof window === "undefined" ? undefined : window): () => void {
  if (!target) return () => {};
  if (installedOn === target && detach) return detach;
  detach?.();
  const onError = (event: Event) => {
    const e = event as ErrorEvent;
    noteDiagnostic("renderer", "uncaught error", {
      ...errorData(e.error ?? e.message),
      ...(e.filename ? { source: e.filename.replace(/^.*\//, "") } : {}),
      ...(e.lineno ? { line: e.lineno, column: e.colno } : {}),
    }, "error");
  };
  const onRejection = (event: Event) => {
    noteDiagnostic("renderer", "unhandled promise rejection", errorData((event as PromiseRejectionEvent).reason), "error");
  };
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  installedOn = target;
  detach = () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
    if (installedOn === target) { installedOn = undefined; detach = undefined; }
  };
  return detach;
}

/** Tests only. */
export function resetRendererDiagnostics(): void {
  detach?.();
  ring.clear();
}
