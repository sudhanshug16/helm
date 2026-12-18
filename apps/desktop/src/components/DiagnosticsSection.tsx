import { useCallback, useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ChevronDown, ChevronRight, Copy, Cpu, Flag, FolderOpen, Moon, RefreshCw, Stethoscope } from "lucide-react";
import { DIAG_LOG_CAP_NOTE } from "@helm/protocol";
import { getDesktopBridge, type DesktopMemorySnapshot, type HelmDesktopBridge } from "../lib/desktop-bridge";
import { buildDiagnosticsReport } from "../lib/diagnostics-bundle";
import type { CallSystemFn, HubAutomationsApi } from "../lib/helm-client";
import type { IssueContext } from "../lib/automations";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { IssueReportModal } from "./IssueReportModal";
import { Spinner } from "./ui";

function formatMB(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

/** Prefilled Helm-bug report with the redacted Diagnostics bundle offered (and pre-checked) as an attachment. */
export function diagnosticsIssueContext(diagnostics: string): IssueContext {
  return { draft: { kind: "helm_bug", severity: "medium" }, diagnostics, attach: { diagnostics: true } };
}

/**
 * Settings → General → Diagnostics: copy the 1-click redacted Diagnostics
 * bundle, file it with an issue, or open the local rotating logs folder.
 */
export function DiagnosticsSection({ bridge: bridgeOverride, api, writeClipboard }: {
  bridge?: HelmDesktopBridge | null;
  api?: HubAutomationsApi;
  writeClipboard?: (text: string) => Promise<void>;
} = {}) {
  const { callSystem, origin, connected, notify } = useHelmStore(useShallow((s) => ({ callSystem: s.callSystem, origin: s.origin, connected: s.mode === "live", notify: s.notify })));
  const bridge = bridgeOverride === undefined ? getDesktopBridge() : bridgeOverride ?? undefined;
  const [busy, setBusy] = useState<"copy" | "report" | "logs" | "memory" | "sleep">();
  const [error, setError] = useState("");
  const [reporting, setReporting] = useState<IssueContext>();
  const [memory, setMemory] = useState<DesktopMemorySnapshot>();
  const [showProcesses, setShowProcesses] = useState(false);

  const loadMemory = useCallback(async () => {
    if (!bridge?.diagnostics?.memory) return;
    const snap = await bridge.diagnostics.memory();
    setMemory(snap);
  }, [bridge]);

  useEffect(() => {
    if (!bridge?.diagnostics?.memory) return;
    let active = true;
    void bridge.diagnostics.memory().then((snap) => { if (active) setMemory(snap); }, () => {});
    return () => { active = false; };
  }, [bridge]);

  const build = () => buildDiagnosticsReport({
    ...(bridge ? { bridge } : {}),
    callSystem: callSystem as CallSystemFn,
    podConnected: connected,
    origin,
    ...(typeof navigator !== "undefined" ? { userAgent: navigator.userAgent } : {}),
  });

  async function run(kind: "copy" | "report" | "logs" | "memory" | "sleep", work: () => Promise<void>) {
    setBusy(kind);
    setError("");
    try { await work(); } catch (reason) { setError(errorText(reason)); } finally { setBusy(undefined); }
  }

  const copy = () => run("copy", async () => {
    const { text } = await build();
    await (writeClipboard ?? ((value: string) => navigator.clipboard.writeText(value)))(text);
    notify("Copied diagnostics bundle");
  });
  const report = () => run("report", async () => {
    const { text } = await build();
    setReporting(diagnosticsIssueContext(text));
  });
  const openLogs = () => run("logs", async () => {
    const res = await bridge?.diagnostics?.openLogs();
    if (res && !res.ok) throw new Error(res.error ?? "Could not open the logs folder.");
  });
  const refreshMemory = () => run("memory", loadMemory);
  const sleepIdle = () => run("sleep", async () => {
    const res = await bridge?.browser?.sleepIdleTabs?.();
    const count = res?.slept ?? 0;
    notify(count > 0 ? `Put ${count} background tab${count === 1 ? "" : "s"} to sleep` : "No eligible background tabs to sleep");
    await loadMemory();
  });

  return <section className="flex flex-col gap-3" aria-label="Diagnostics">
    <header>
      <h2 className="text-sm font-semibold text-fg">Diagnostics</h2>
      <p className="mt-0.5 text-xs text-fg-3">For focus, permission, dictation, Clips or agent glitches that don't crash Helm.</p>
    </header>
    <div className="card flex flex-col gap-2.5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-field text-fg-3"><Stethoscope size={13} /></span>
        <span className="min-w-0 flex-1 text-sm text-fg-2">Redacted diagnostics bundle</span>
        <button type="button" className="btn h-7 px-2.5 text-xs" disabled={!!busy} onClick={() => void copy()}>
          {busy === "copy" ? <Spinner size={11} /> : <Copy size={12} />} Copy diagnostics</button>
        <button type="button" className="btn h-7 px-2.5 text-xs" disabled={!!busy} onClick={() => void report()}>
          {busy === "report" ? <Spinner size={11} /> : <Flag size={12} />} Report issue…</button>
        {bridge?.diagnostics && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" disabled={!!busy} onClick={() => void openLogs()}>
          {busy === "logs" ? <Spinner size={11} /> : <FolderOpen size={12} />} Open logs folder</button>}
      </div>
      <p className="text-2xs text-fg-3">{DIAG_LOG_CAP_NOTE}</p>
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
    </div>
    {bridge?.diagnostics?.memory && <div className="card flex flex-col gap-2.5 px-4 py-3" data-diagnostics-memory>
      <div className="flex flex-wrap items-center gap-2">
        <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-field text-fg-3"><Cpu size={13} /></span>
        <div className="min-w-0 flex-1">
          <div className="text-sm text-fg-2">Memory &amp; processes</div>
          {memory && <div className="tnum text-2xs text-fg-3">
            {formatMB(memory.totalMB)} total · GPU {formatMB(memory.gpuMB)} · {memory.rendererCount} renderer{memory.rendererCount === 1 ? "" : "s"} · {memory.liveTabCount} live / {memory.sleepingTabCount} sleeping tabs
          </div>}
        </div>
        {bridge.browser?.sleepIdleTabs && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" disabled={!!busy} onClick={() => void sleepIdle()}>
          {busy === "sleep" ? <Spinner size={11} /> : <Moon size={12} />} Sleep idle tabs</button>}
        <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" disabled={!!busy} onClick={() => void refreshMemory()}>
          {busy === "memory" ? <Spinner size={11} /> : <RefreshCw size={12} />} Refresh</button>
      </div>
      {memory && memory.processes.length > 0 && <>
        <button type="button" className="flex items-center gap-1 self-start text-2xs text-fg-3 hover:text-fg-2"
          onClick={() => setShowProcesses((open) => !open)}>
          {showProcesses ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {showProcesses ? "Hide" : "Show"} {memory.processes.length} processes
        </button>
        {showProcesses && <div className="flex max-h-60 flex-col divide-y divide-line overflow-y-auto rounded-md border border-line bg-surface">
          {memory.processes.map((proc) => <div key={proc.pid} className="flex items-center gap-2 px-2.5 py-1.5 text-xs">
            <span className="w-16 shrink-0 rounded bg-field px-1.5 py-0.5 text-center font-mono text-2xs text-fg-3">{proc.kind}</span>
            <span className="min-w-0 flex-1 truncate text-fg-2" title={`${proc.label} (PID ${proc.pid})`}>{proc.label}</span>
            <span className="tnum shrink-0 font-mono text-2xs text-fg-3">PID {proc.pid}</span>
            <span className="tnum w-16 shrink-0 text-right font-mono text-xs text-fg">{formatMB(proc.memoryMB)}</span>
          </div>)}
        </div>}
      </>}
    </div>}
    {reporting && <IssueReportModal context={reporting} {...(api ? { api } : {})} onClose={() => setReporting(undefined)} />}
  </section>;
}
