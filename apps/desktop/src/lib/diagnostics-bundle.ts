import {
  DIAG_LOG_CAP_NOTE, formatDiagEntry, redactDiagEntry, redactDiagText,
  type DiagLogEntry, type PodDiagnosticsBundle,
} from "@helm/protocol";
import type { DesktopDiagnosticsBundle, HelmDesktopBridge } from "./desktop-bridge";
import type { CallSystemFn } from "./helm-client";
import { rendererDiagnosticEntries } from "./renderer-diagnostics";

/**
 * The 1-click redacted Diagnostics bundle: Electron main (`main.jsonl` tail +
 * OS permissions), the renderer's in-memory ring, and the connected pod's
 * `system.diagnostics_bundle` (`helmd.jsonl` tail). Every part is optional so
 * the bundle still builds in a plain browser or with the pod offline, and the
 * whole report is redacted once more on export.
 */
export interface DiagnosticsBundleParts {
  generatedAt: string;
  /** Shell build / browser facts. */
  client?: { userAgent?: string; origin?: string; desktop: boolean };
  desktop?: DesktopDiagnosticsBundle | null;
  desktopError?: string;
  renderer: DiagLogEntry[];
  pod?: PodDiagnosticsBundle | null;
  /** Why the pod part is missing (offline, older pod, …). */
  podError?: string;
}

export interface CollectDiagnosticsDeps {
  bridge?: HelmDesktopBridge;
  callSystem?: CallSystemFn;
  /** Whether a pod is connected; when false the pod part is skipped without a request. */
  podConnected?: boolean;
  origin?: string;
  userAgent?: string;
  /** Per-source timeout (default 4 s): a hung pod never blocks the bundle. */
  timeoutMs?: number;
  rendererEntries?: () => DiagLogEntry[];
  now?: () => Date;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error(`timed out after ${Math.round(ms / 1000)}s`)); }, ms);
  });
  return Promise.race([work(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

/** Gather every available part (never throws; missing parts carry an `…Error`). */
export async function collectDiagnosticsBundle(deps: CollectDiagnosticsDeps = {}): Promise<DiagnosticsBundleParts> {
  const timeoutMs = deps.timeoutMs ?? 4_000;
  const parts: DiagnosticsBundleParts = {
    generatedAt: (deps.now?.() ?? new Date()).toISOString(),
    client: { desktop: !!deps.bridge, ...(deps.userAgent ? { userAgent: deps.userAgent } : {}), ...(deps.origin ? { origin: deps.origin } : {}) },
    renderer: (deps.rendererEntries ?? rendererDiagnosticEntries)(),
  };
  const desktop = deps.bridge?.diagnostics
    ? withTimeout(() => deps.bridge!.diagnostics!.bundle(), timeoutMs).then(
      (bundle) => { parts.desktop = bundle; },
      (error) => { parts.desktop = null; parts.desktopError = errorText(error); })
    : Promise.resolve();
  const pod = deps.callSystem && deps.podConnected !== false
    ? withTimeout((signal) => deps.callSystem!("system.diagnostics_bundle", { limit: 200 }, signal), timeoutMs).then(
      (bundle) => { parts.pod = bundle; },
      (error) => { parts.pod = null; parts.podError = errorText(error); })
    : Promise.resolve().then(() => { parts.pod = null; parts.podError = "No pod connected."; });
  await Promise.all([desktop, pod]);
  return parts;
}

const section = (title: string) => `\n## ${title}`;
const kv = (pairs: [string, unknown][]) => pairs
  .filter(([, value]) => value !== undefined && value !== null && value !== "")
  .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
  .join("\n");
const entryLines = (entries: readonly DiagLogEntry[] | undefined, empty: string) =>
  entries?.length ? entries.map((entry) => formatDiagEntry(redactDiagEntry(entry))).join("\n") : empty;
const countBy = (entries: readonly DiagLogEntry[], level: DiagLogEntry["level"]) => entries.filter((entry) => entry.level === level).length;

function formatUptime(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 120 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
}

/**
 * Plain-text, human-readable, redacted report (headers + one line per log
 * entry). Degrades gracefully: a missing part becomes a one-line note.
 */
export function formatDiagnosticsBundle(parts: DiagnosticsBundleParts): string {
  const desktopEntries = parts.desktop?.mainEntries ?? [];
  const podEntries = parts.pod?.entries ?? [];
  const all = [...desktopEntries, ...parts.renderer, ...podEntries];
  const out: string[] = [
    "# Helm diagnostics",
    kv([
      ["generated", parts.generatedAt],
      ["summary", `${all.length} entries · ${countBy(all, "error")} errors · ${countBy(all, "warn")} warnings`],
      ["note", DIAG_LOG_CAP_NOTE],
    ]),
  ];

  out.push(section("Helm Desktop"));
  if (parts.desktop) {
    const d = parts.desktop;
    out.push(kv([
      ["app", d.appVersion], ["electron", d.electronVersion], ["chrome", d.chromeVersion],
      ["os", `${d.platform} ${d.arch}${d.osRelease ? ` (${d.osRelease})` : ""}`], ["logs", d.logDir],
    ]));
    if (d.osPermissions) {
      const p = d.osPermissions;
      out.push(`os permissions: microphone=${p.microphone} camera=${p.camera} screen=${p.screen} accessibility=${String(p.accessibility)} notifications=${p.notifications}`);
    }
    if (d.memory) {
      const m = d.memory;
      out.push(`memory: ${m.totalMB} MB across ${m.processCount} processes (main ${m.mainMB} MB · GPU ${m.gpuMB} MB · ${m.rendererCount} renderers ${m.rendererMB} MB · ${m.liveTabCount} live${m.frozenTabCount ? ` (${m.frozenTabCount} paused)` : ""} / ${m.sleepingTabCount} sleeping tabs)`);
      const top = m.processes.slice(0, 8).map((p) => `${p.redactedLabel} (${p.memoryMB} MB)`).join(", ");
      if (top) out.push(`top processes: ${top}`);
    }
  } else {
    out.push(parts.client?.desktop ? `(desktop diagnostics unavailable${parts.desktopError ? `: ${parts.desktopError}` : ""})` : "(not running in Helm Desktop)");
  }
  if (parts.client?.userAgent || parts.client?.origin) out.push(kv([["shell", parts.client.userAgent], ["pod url", parts.client.origin]]));

  out.push(section("Pod (helmd)"));
  if (parts.pod) {
    const p = parts.pod;
    out.push(kv([
      ["pod", p.podId], ["version", p.version], ["runtime", p.runtime], ["os", `${p.platform}${p.arch ? ` ${p.arch}` : ""}`],
      ["uptime", formatUptime(p.uptimeMs)], ["logs", p.logDir ?? "(in memory)"],
    ]));
  } else {
    out.push(`(pod diagnostics unavailable${parts.podError ? `: ${parts.podError}` : ""})`);
  }

  out.push(section(`Desktop main log (${desktopEntries.length})`), entryLines(desktopEntries, parts.desktop ? "(empty)" : "(unavailable)"));
  out.push(section(`Renderer (${parts.renderer.length})`), entryLines(parts.renderer, "(no renderer errors or notes)"));
  out.push(section(`Pod log (${podEntries.length})`), entryLines(podEntries, parts.pod ? "(empty)" : "(unavailable)"));

  return redactDiagText(out.join("\n")).trimEnd() + "\n";
}

/** Collect + format in one call (Settings → Copy diagnostics / Report issue…). */
export async function buildDiagnosticsReport(deps: CollectDiagnosticsDeps = {}): Promise<{ parts: DiagnosticsBundleParts; text: string }> {
  const parts = await collectDiagnosticsBundle(deps);
  return { parts, text: formatDiagnosticsBundle(parts) };
}
