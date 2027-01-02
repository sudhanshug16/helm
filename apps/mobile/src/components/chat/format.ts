import {
  isTerminalRunStatus, NOBODY, runStatusLabel as protocolRunStatusLabel, runWaitingForComputer,
  type AgentRun, type ModelConfig,
} from "@helm/protocol";

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return formatElapsed(ms);
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Token counts as a quiet readout matching desktop: `842`, `14.2k`, `1.6M`, `2B`. */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return String(Math.round(n));
  const units = [["k", 1e3], ["M", 1e6], ["B", 1e9]] as const;
  let index = n < 1e6 ? 0 : n < 1e9 ? 1 : 2;
  if (index < 2 && Number((n / units[index]![1]).toFixed(1)) >= 1000) index++;
  const [suffix, size] = units[index]!;
  const value = n / size;
  return `${value >= 100 ? Math.round(value) : String(Number(value.toFixed(1)))}${suffix}`;
}

export function runTokenUsage(run: Pick<AgentRun, "inputTokens" | "outputTokens" | "cachedTokens">) {
  const input = Math.max(0, run.inputTokens || 0);
  const cached = Math.max(0, run.cachedTokens || 0);
  const output = Math.max(0, run.outputTokens || 0);
  return { input, cached, output, total: input + cached + output };
}

/**
 * Canonical mobile status label for a turn: delegates status words to `@helm/protocol`'s `runStatusLabel`,
 * layering live `pause` / `NOBODY` computer-wait text and live `doing` text on top.
 */
export function runStatusLabel(
  run: Pick<AgentRun, "status"> & Partial<Pick<AgentRun, "error" | "summary" | "podId">>,
  { doing, pause, modelConfig }: { doing?: string; pause?: string; modelConfig?: Pick<ModelConfig, "provider" | "acpPreset" | "acpCommand" | "acpCwd"> } = {},
): string {
  if (pause) return pause;
  if (!isTerminalRunStatus(run.status) && run.podId === NOBODY) {
    return runWaitingForComputer(modelConfig).text;
  }
  if (run.status === "running" && doing) return doing;
  if (run.status === "waiting_input") return "Needs input";
  return protocolRunStatusLabel({
    status: run.status,
    error: run.error,
    summary: run.summary,
  });
}
