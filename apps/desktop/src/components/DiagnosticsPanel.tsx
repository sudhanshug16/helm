import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, RefreshCw, Stethoscope, Wand2 } from "lucide-react";
import { PendingId, type DiagnosticIssue, type DiagnosticsResult, type MessageId, type ThreadId } from "@helm/protocol";
import { chatIdFor, postMessage } from "../lib/post-message";
import { textLabel } from "../lib/presentation";
import { applyEvent, defaultRoleOf, errorText, upsert, useHelmStore } from "../store/useHelmStore";
import { Pill, Spinner, useAction, type Tone } from "./ui";

export const HEALTHY_DIAGNOSTICS_TEXT = "All checks passing — connectors, routing, secrets, and agents look healthy";

const kindTone: Record<DiagnosticIssue["kind"], Tone> = {
  connector_unavailable: "bad", pending_event: "warn", failed_run: "bad", missing_secret: "warn", missing_default_agent: "warn", missing_catch_all: "info", memory_copy_failed: "bad",
};

/** Plain-English troubleshooting prompt for the default agent. */
export function diagnosticsPrompt(issues: DiagnosticIssue[]): string {
  const lines = issues.map((issue, index) =>
    `${index + 1}. [${textLabel(issue.kind)}] ${issue.message}${issue.target ? ` (target: ${issue.target})` : ""}${issue.cause ? ` — cause: ${issue.cause}` : ""}`);
  return [
    "Please diagnose and fix these workspace issues:",
    "",
    ...lines,
    "",
    "Use your Helm tools to reconfigure what you can. If you need a credential from me, open a secure secret request instead of asking in chat.",
  ].join("\n");
}

/** Post the troubleshooting prompt to the default agent's main thread (creating a chat if needed), wake it, and open the thread. */
export async function askAgentToFix(issues: DiagnosticIssue[], messageId?: MessageId): Promise<ThreadId> {
  const state = useHelmStore.getState();
  const role = defaultRoleOf(state);
  if (!role) throw new Error("Helm is not set up yet — set up Helm's model first.");
  let threadId = state.threads.find((thread) => thread.kind === "role_main")?.id;
  if (!threadId) {
    const { thread } = await state.call("threads.create", { ...(messageId && { id: chatIdFor(messageId) }), kind: "side_chat", title: "Workspace diagnostics" });
    useHelmStore.setState((current) => ({ threads: upsert(current.threads, thread) }));
    threadId = thread.id;
  }
  const message = await postMessage(state.call, { threadId, content: diagnosticsPrompt(issues), wake: true, ...(messageId && { messageId }) });
  useHelmStore.setState((current) => applyEvent(current, { type: "message.created", message }));
  useHelmStore.getState().openThread(threadId);
  useHelmStore.getState().notify(`Asked ${role.name} to fix ${issues.length} ${issues.length === 1 ? "issue" : "issues"}`);
  return threadId;
}

const unsupported = (message: string) => /method_not_found|unknown method|not found/i.test(message);

/** Presentational body (exported for tests); the panel below owns loading. */
export function DiagnosticsView({ result, error, busy, recheck, askAgent, asking = false }: {
  result?: DiagnosticsResult; error?: string; busy: boolean; recheck: () => void; askAgent: () => void; asking?: boolean;
}) {
  const recheckButton = <button type="button" className="btn btn-ghost h-6 shrink-0 px-2 text-xs" disabled={busy} onClick={recheck}>
    {busy ? <Spinner size={11} /> : <RefreshCw size={11} />} Re-check</button>;
  if (error) {
    return <div role="status" className="flex h-10 items-center gap-2.5 rounded-xl border border-line bg-surface px-3 shadow-card">
      <Stethoscope size={13} className="shrink-0 text-fg-3" />
      <span className="min-w-0 flex-1 truncate text-sm text-fg-3">{unsupported(error) ? "This pod does not report diagnostics yet — update helmd to enable health checks." : `Couldn’t run diagnostics: ${error}`}</span>
      {recheckButton}
    </div>;
  }
  if (!result) {
    return <div role="status" className="flex h-10 items-center gap-2.5 rounded-xl border border-line bg-surface px-3 shadow-card">
      <Spinner size={12} /><span className="text-sm text-fg-3">Checking pod health…</span></div>;
  }
  if (!result.issues.length) {
    return <div role="status" className="flex h-10 items-center gap-2.5 rounded-xl border border-line bg-surface px-3 shadow-card">
      <CheckCircle2 size={14} className="shrink-0 text-ok" />
      <span className="min-w-0 flex-1 truncate text-sm text-fg-2">{HEALTHY_DIAGNOSTICS_TEXT}</span>
      {recheckButton}
    </div>;
  }
  return <section aria-label="Pod diagnostics" className="overflow-hidden rounded-xl border border-[color-mix(in_srgb,var(--c-warn)_35%,transparent)] bg-surface shadow-card">
    <header className="flex items-center gap-2.5 border-b border-line px-4 py-2.5">
      <AlertTriangle size={14} className="shrink-0 text-warn" />
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold text-fg">{result.issues.length} {result.issues.length === 1 ? "issue needs" : "issues need"} attention</h3>
        {result.summary && <p className="truncate text-xs text-fg-3">{result.summary}</p>}
      </div>
      {recheckButton}
      <button type="button" className="btn btn-primary h-6 shrink-0 px-2 text-xs" disabled={asking} onClick={askAgent}>
        {asking ? <Spinner size={11} /> : <Wand2 size={11} />} Ask agent to fix</button>
    </header>
    <ul className="divide-y divide-line">
      {result.issues.map((issue, index) => <li key={`${issue.kind}:${issue.target}:${index}`} className="flex items-start gap-3 px-4 py-2.5">
        <Pill tone={kindTone[issue.kind] ?? "quiet"} className="mt-0.5 shrink-0">{textLabel(issue.kind)}</Pill>
        <div className="min-w-0 flex-1 text-sm">
          <p className="text-fg">{issue.message}</p>
          {issue.cause && <p className="text-xs text-fg-3">{issue.cause}</p>}
        </div>
        {issue.target && <span className="max-w-[40%] shrink-0 truncate font-mono text-2xs text-fg-3" title={issue.target}>{issue.target}</span>}
      </li>)}
    </ul>
  </section>;
}

/** Pod health card: compact when healthy, an actionable list when not. */
export function DiagnosticsPanel() {
  const callSystem = useHelmStore((state) => state.callSystem);
  const [result, setResult] = useState<DiagnosticsResult>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const ask = useAction();
  const [pending] = useState(() => new PendingId("message"));
  const load = useCallback((signal?: AbortSignal) => {
    setBusy(true);
    callSystem("system.diagnostics", {}, signal).then((next) => {
      if (signal?.aborted) return;
      setResult(next);
      setError(undefined);
    }, (reason: unknown) => { if (!signal?.aborted) setError(errorText(reason)); })
      .finally(() => { if (!signal?.aborted) setBusy(false); });
  }, [callSystem]);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);
  return <DiagnosticsView result={result} error={error} busy={busy} recheck={() => load()} asking={ask.busy}
    askAgent={() => { 
      if (!result) return;
      const id = pending.for(diagnosticsPrompt(result.issues));
      void ask.run(async () => { await askAgentToFix(result.issues, id); pending.clear(id); });
    }} />;
}
