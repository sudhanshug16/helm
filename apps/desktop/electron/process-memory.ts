/**
 * Live OS process & memory snapshot for Helm Desktop (`app.getAppMetrics()` +
 * `webContents.getAllWebContents()` mapped by OS PID).
 *
 * Pure data builder so it can be unit-tested without Electron. Every entry carries
 * both a local `label` (for the Settings → Diagnostics UI) and a `redactedLabel`
 * (hostnames / generic categories only, for the exported Diagnostics bundle).
 */
import type { DesktopMemorySnapshot, DesktopProcessKind, DesktopProcessMemoryEntry } from "../src/lib/desktop-bridge";

export interface ProcessMetricLike {
  pid: number;
  type: string;
  name?: string;
  serviceName?: string;
  memory?: {
    workingSetSize?: number;
    privateBytes?: number;
  };
  cpu?: {
    percentCPUUsage?: number;
  };
}

export interface WebContentsProcessInfo {
  pid: number;
  kind: Exclude<DesktopProcessKind, "main" | "gpu" | "network" | "utility">;
  label: string;
  redactedLabel: string;
}

export interface CollectProcessMemoryInput {
  metrics: readonly ProcessMetricLike[];
  webContents: readonly WebContentsProcessInfo[];
  tabCounts: { live: number; sleeping: number; frozen?: number };
}

const KIND_PRIORITY: Record<WebContentsProcessInfo["kind"], number> = {
  shell: 6,
  tab: 5,
  extension: 4,
  overlay: 3,
  hud: 2,
  renderer: 1,
};

const round1 = (value: number) => Math.round(value * 10) / 10;

function workingSetMB(metric: ProcessMetricLike): number {
  const kb = metric.memory?.workingSetSize ?? metric.memory?.privateBytes ?? 0;
  return round1(Math.max(0, kb) / 1024);
}

function summarizeLabels(labels: readonly string[]): string {
  const unique: string[] = [];
  for (const item of labels) {
    const trimmed = item.trim();
    if (trimmed && !unique.includes(trimmed)) unique.push(trimmed);
  }
  if (unique.length === 0) return "Renderer";
  if (unique.length === 1) return unique[0]!;
  if (unique.length === 2) return `${unique[0]} · ${unique[1]}`;
  return `${unique[0]} + ${unique.length - 1} more`;
}

/** Build a sorted memory breakdown across all Chromium/Electron processes. */
export function collectProcessMemory(input: CollectProcessMemoryInput): DesktopMemorySnapshot {
  const byPid = new Map<number, WebContentsProcessInfo[]>();
  for (const wc of input.webContents) {
    if (!Number.isFinite(wc.pid) || wc.pid <= 0) continue;
    const list = byPid.get(wc.pid) ?? [];
    list.push(wc);
    byPid.set(wc.pid, list);
  }

  const processes: DesktopProcessMemoryEntry[] = [];
  let totalMB = 0;
  let mainMB = 0;
  let gpuMB = 0;
  let rendererMB = 0;
  let rendererCount = 0;

  for (const metric of input.metrics) {
    const memoryMB = workingSetMB(metric);
    totalMB += memoryMB;
    const cpuRaw = metric.cpu?.percentCPUUsage;
    const cpuPercent = typeof cpuRaw === "number" && Number.isFinite(cpuRaw) ? round1(Math.max(0, cpuRaw)) : undefined;

    let kind: DesktopProcessKind;
    let label: string;
    let redactedLabel: string;
    let webContentsCount: number | undefined;

    if (metric.type === "Browser") {
      kind = "main";
      label = "Helm (Main process)";
      redactedLabel = label;
      mainMB += memoryMB;
    } else if (metric.type === "GPU") {
      kind = "gpu";
      label = "GPU / Compositor";
      redactedLabel = label;
      gpuMB += memoryMB;
    } else if (metric.type === "Tab") {
      rendererCount++;
      rendererMB += memoryMB;
      const attached = byPid.get(metric.pid) ?? [];
      webContentsCount = attached.length || undefined;
      if (attached.length > 0) {
        const sorted = [...attached].sort((a, b) => KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind]);
        kind = sorted[0]!.kind;
        label = summarizeLabels(sorted.map((item) => item.label));
        redactedLabel = summarizeLabels(sorted.map((item) => item.redactedLabel));
      } else {
        kind = "renderer";
        label = "Background / subframe renderer";
        redactedLabel = label;
      }
    } else if (metric.type === "Utility") {
      const service = metric.serviceName || metric.name || "";
      if (/network/i.test(service)) {
        kind = "network";
        label = "Network Service";
      } else {
        kind = "utility";
        label = service || "Utility process";
      }
      redactedLabel = label;
    } else {
      kind = "utility";
      label = metric.name || metric.type || "Helper";
      redactedLabel = label;
    }

    processes.push({
      pid: metric.pid,
      kind,
      type: metric.type,
      label,
      redactedLabel,
      memoryMB,
      ...(cpuPercent !== undefined && { cpuPercent }),
      ...(webContentsCount !== undefined && { webContentsCount }),
    });
  }

  processes.sort((a, b) => b.memoryMB - a.memoryMB || a.pid - b.pid);

  return {
    capturedAt: new Date().toISOString(),
    totalMB: round1(totalMB),
    mainMB: round1(mainMB),
    gpuMB: round1(gpuMB),
    rendererMB: round1(rendererMB),
    processCount: processes.length,
    rendererCount,
    liveTabCount: input.tabCounts.live,
    ...(typeof input.tabCounts.frozen === "number" && input.tabCounts.frozen > 0 && { frozenTabCount: input.tabCounts.frozen }),
    sleepingTabCount: input.tabCounts.sleeping,
    processes,
  };
}

/** Redact process labels (hostnames / generic categories only) before attaching to an exported Diagnostics bundle. */
export function redactMemorySnapshot(snapshot: DesktopMemorySnapshot): DesktopMemorySnapshot {
  return {
    ...snapshot,
    processes: snapshot.processes.map((entry) => ({
      ...entry,
      label: entry.redactedLabel,
    })),
  };
}
