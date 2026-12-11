import { join } from "node:path";
import { RotatingDiagLog, toDiagArea, type DiagArea, type DiagLevel } from "@helm/protocol";
import { openDiagLog } from "@helm/protocol/diag-log-node";
import type { Logger } from "./log";

/**
 * helmd's local diagnostic log: `<dataDir>/logs/helmd.jsonl` (+ `.prev`),
 * capped at 2 × 5 MB and redacted on write. A memory-only ring when the pod
 * has no data dir on disk (`:memory:` / tests).
 */
export function createDaemonDiagLog(dataDir: string | undefined): RotatingDiagLog {
  if (!dataDir) return new RotatingDiagLog();
  return openDiagLog(join(dataDir, "logs"), "helmd");
}

const DIAG_ORDER: Record<DiagLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Wrap a {@link Logger} so every call at or above `minLevel` is also appended
 * to the diagnostic log. Callers tag the area with a `data.area` field
 * (`logger.warn("mcp call failed", { area: "mcp", ... })`); untagged lines land
 * in `app`. The wrapped logger's own output is unchanged.
 */
export function teeDiagLogger(base: Logger, diag: RotatingDiagLog, minLevel: DiagLevel = "info", fallbackArea: DiagArea = "app"): Logger {
  const min = DIAG_ORDER[minLevel];
  const tee = (level: DiagLevel) => (msg: string, data?: Record<string, unknown>) => {
    base[level](msg, data);
    if (DIAG_ORDER[level] < min) return;
    try {
      const { area, ...rest } = data ?? {};
      diag.log(level, toDiagArea(area, fallbackArea), msg, Object.keys(rest).length ? rest : undefined);
    } catch { /* diagnostics never break the caller */ }
  };
  return { debug: tee("debug"), info: tee("info"), warn: tee("warn"), error: tee("error") };
}

/** `bun 1.x` / `node 2x.x`. */
export function runtimeLabel(): string {
  const bun = (process.versions as Record<string, string | undefined>).bun;
  return bun ? `bun ${bun}` : `node ${process.versions.node}`;
}
