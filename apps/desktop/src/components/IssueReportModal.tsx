import { useMemo, useState, type FormEvent } from "react";
import { CheckCircle2, CloudOff, Flag, Paperclip, UploadCloud } from "lucide-react";
import type { IssueKind, IssueReport, IssueSeverity } from "@helm/protocol";
import { hubAutomationsApi, type HubAutomationsApi } from "../lib/helm-client";
import {
  attachmentCandidates, buildIssueInput, ISSUE_KINDS, ISSUE_SEVERITIES, issueKindLabel, type AttachmentCandidate, type IssueContext,
} from "../lib/automations";
import { useDraft } from "../lib/drafts";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { cx, Modal, Pill, Spinner } from "./ui";

type AttachKey = AttachmentCandidate["key"];

/** Confirmation after filing: whether it reached Helm Hub or waits in the pod's local queue. */
export function IssueFiledNotice({ issue }: { issue: IssueReport }) {
  return <div className="flex flex-col items-center gap-3 py-4 text-center" role="status">
    <span className="grid size-10 place-items-center rounded-xl border border-line bg-surface text-ok shadow-card"><CheckCircle2 size={18} /></span>
    <div>
      <p className="text-base font-medium text-fg">Issue filed</p>
      <p className="mt-0.5 text-sm text-fg-3">{issue.title}</p>
    </div>
    {issue.syncedToHub
      ? <Pill tone="ok"><UploadCloud size={11} /> Synced to Helm Hub</Pill>
      : <Pill tone="warn"><CloudOff size={11} /> Queued locally · syncs when Hub is reachable</Pill>}
    <p className="font-mono text-2xs text-fg-3 selectable">{issue.id}</p>
  </div>;
}

/**
 * Report an issue (backend N+1, slow tool, automation bug, …). Attachments are never
 * sent implicitly: each one is a checkbox with an editable preview.
 */
export function IssueReportModal({ context, onClose, onFiled, api: apiOverride, filed: initialFiled }: {
  context?: IssueContext; onClose: () => void; onFiled?: (issue: IssueReport) => void; api?: HubAutomationsApi; filed?: IssueReport;
}) {
  const callSystem = useHelmStore((state) => state.callSystem);
  const api = useMemo(() => apiOverride ?? hubAutomationsApi(callSystem), [apiOverride, callSystem]);
  const draft = context?.draft ?? {};
  const [kind, setKind] = useState<IssueKind>(draft.kind ?? "automation_bug");
  const [severity, setSeverity] = useState<IssueSeverity>(draft.severity ?? "medium");
  // Kept per reported thing, so text about one run never shows up in a report about another. Cancel discards it.
  const scope = ["issue", draft.automationId, draft.runId, draft.mcpServerId, draft.mcpTool].filter(Boolean).join(".");
  const issueOwner = useMemo(() => ({ company: "company" }), []);
  const [title, setTitle, clearTitle] = useDraft(`${scope}.title`, draft.title, issueOwner);
  const [description, setDescription, clearDescription] = useDraft(`${scope}.description`, draft.description, issueOwner);
  const discard = () => { clearTitle(); clearDescription(); };
  const [automationId, setAutomationId] = useState(draft.automationId ?? "");
  const [runId, setRunId] = useState(draft.runId ?? "");
  const [mcpServerId, setMcpServerId] = useState(draft.mcpServerId ?? "");
  const [mcpTool, setMcpTool] = useState(draft.mcpTool ?? "");
  const candidates = useMemo(() => attachmentCandidates(context ?? {}), [context]);
  const [selected, setSelected] = useState<Partial<Record<AttachKey, boolean>>>(() => ({
    telemetry: !!context?.attach?.telemetry, logs: !!context?.attach?.logs, diagnostics: !!context?.attach?.diagnostics,
  }));
  const [edits, setEdits] = useState<Partial<Record<AttachKey, string>>>({});
  const [preview, setPreview] = useState<AttachKey>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [filed, setFiled] = useState<IssueReport | undefined>(initialFiled);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) { setError("Add a short title."); return; }
    setBusy(true);
    setError("");
    try {
      const input = buildIssueInput({ kind, severity, title, description, automationId, runId, mcpServerId, mcpTool }, candidates, selected, edits);
      const { issue } = await api.issuesCreate(input);
      discard();
      setFiled(issue);
      onFiled?.(issue);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return <Modal title={filed ? "Issue filed" : "Flag an issue"} width={620} onClose={onClose}
    description={filed ? undefined : "Reports go to your Helm Hub (or wait in this pod's queue until it is reachable)."}>
    {filed ? <>
      <IssueFiledNotice issue={filed} />
      <div className="mt-2 flex justify-end"><button type="button" className="btn btn-primary" onClick={onClose} autoFocus>Done</button></div>
    </> : <form className="flex flex-col gap-3.5" onSubmit={(event) => void submit(event)}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="label">Kind
          <select className="field" name="kind" value={kind} onChange={(e) => setKind(e.target.value as IssueKind)}>
            {ISSUE_KINDS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>
        <label className="label">Severity
          <select className="field" name="severity" value={severity} onChange={(e) => setSeverity(e.target.value as IssueSeverity)}>
            {ISSUE_SEVERITIES.map((item) => <option key={item} value={item}>{item.charAt(0).toUpperCase() + item.slice(1)}</option>)}
          </select>
        </label>
      </div>
      <label className="label">Title
        <input className="field" name="title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder={issueKindLabel(kind)} autoFocus />
      </label>
      <label className="label">Description
        <textarea className="field min-h-[96px]" name="description" value={description} onChange={(e) => setDescription(e.target.value)}
          placeholder="What happened, what you expected, and how to reproduce it." />
      </label>
      <details className="group rounded-lg border border-line" open={!!(automationId || runId || mcpServerId || mcpTool)}>
        <summary className="cursor-default px-3 py-2 text-xs font-medium text-fg-2 select-none">Context (optional)</summary>
        <div className="grid grid-cols-1 gap-3 border-t border-line p-3 sm:grid-cols-2">
          <label className="label">Automation ID<input className="field font-mono text-sm" name="automationId" value={automationId} onChange={(e) => setAutomationId(e.target.value)} /></label>
          <label className="label">Run ID<input className="field font-mono text-sm" name="runId" value={runId} onChange={(e) => setRunId(e.target.value)} /></label>
          <label className="label">MCP server<input className="field font-mono text-sm" name="mcpServerId" value={mcpServerId} onChange={(e) => setMcpServerId(e.target.value)} /></label>
          <label className="label">MCP tool<input className="field font-mono text-sm" name="mcpTool" value={mcpTool} onChange={(e) => setMcpTool(e.target.value)} /></label>
        </div>
      </details>
      {candidates.length > 0 && <fieldset className="flex flex-col gap-2 rounded-lg border border-line p-3" aria-label="Attachments">
        <legend className="section-title flex items-center gap-1.5 px-1"><Paperclip size={11} /> Attachments · you choose what is shared</legend>
        {candidates.map((candidate) => {
          const checked = !!selected[candidate.key];
          const content = edits[candidate.key] ?? candidate.attachment.content;
          return <div key={candidate.key} className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <label className="flex flex-1 items-center gap-2 text-sm text-fg">
                <input type="checkbox" name={`attach-${candidate.key}`} checked={checked} className="size-3.5 accent-[var(--c-fg-2)]"
                  onChange={(e) => setSelected((prev) => ({ ...prev, [candidate.key]: e.target.checked }))} />
                {candidate.label}
                <span className="font-mono text-2xs text-fg-3">{candidate.attachment.name} · {content.length.toLocaleString()} chars</span>
              </label>
              <button type="button" className="btn btn-ghost h-6 px-2 text-xs" aria-expanded={preview === candidate.key}
                onClick={() => setPreview((value) => value === candidate.key ? undefined : candidate.key)}>
                {preview === candidate.key ? "Hide preview" : "Preview & edit"}</button>
            </div>
            {preview === candidate.key && <textarea className={cx("field min-h-[140px] font-mono text-xs", !checked && "opacity-60")}
              aria-label={`${candidate.label} preview`} value={content} spellCheck={false}
              onChange={(e) => setEdits((prev) => ({ ...prev, [candidate.key]: e.target.value }))} />}
          </div>;
        })}
        <p className="text-2xs text-fg-3">Unchecked attachments are not sent. Redact anything sensitive in the preview first.</p>
      </fieldset>}
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <button type="button" className="btn" onClick={() => { discard(); onClose(); }}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy || !title.trim()}>
          {busy ? <Spinner size={12} className="text-primary-ink" /> : <Flag size={12} />} File issue</button>
      </div>
    </form>}
  </Modal>;
}
