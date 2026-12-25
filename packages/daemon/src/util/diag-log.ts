import { join } from "node:path";
import { RotatingDiagLog, toDiagArea, type DiagLevel } from "@helm/protocol";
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

/**
 * Wrap a {@link Logger} so every call at info or above is also appended
 * to the diagnostic log. Callers tag the area with a `data.area` field
 * (`logger.warn("mcp call failed", { area: "mcp", ... })`); untagged lines land
 * in `app`. The wrapped logger's own output is unchanged.
 */
export function teeDiagLogger(base: Logger, diag: RotatingDiagLog): Logger {
  const tee = (level: DiagLevel) => (msg: string, data?: Record<string, unknown>) => {
    base[level](msg, data);
    if (level === "debug") return;
    try {
      const { area, ...rest } = data ?? {};
      diag.log(level, toDiagArea(area), msg, Object.keys(rest).length ? rest : undefined);
    } catch { /* diagnostics never break the caller */ }
  };
  return { debug: tee("debug"), info: tee("info"), warn: tee("warn"), error: tee("error") };
}

/** `bun 1.x` / `node 2x.x`. */
export function runtimeLabel(): string {
  const bun = (process.versions as Record<string, string | undefined>).bun;
  return bun ? `bun ${bun}` : `node ${process.versions.node}`;
}
