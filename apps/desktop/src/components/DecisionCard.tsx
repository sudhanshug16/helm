import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowUpRight, Check, ChevronDown, MessageSquare, ShieldCheck, StickyNote, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { DecisionRequest, DecisionResolution, RiskClass } from "@helm/protocol";
import { dateTime, isEditing, shortTime, textLabel } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";
import { ProjectBadge } from "./ProjectPicker";
import { cx, Kbd, Pill, RoleAvatar, useAction, type Tone } from "./ui";

export const riskTone: Record<RiskClass, Tone> = {
  read: "ok", low_write: "info", external_comms: "warn", code_merge: "warn", ux_change: "info",
  payments_auth_secrets: "bad", device_private: "bad",
};

export function RiskPill({ risk }: { risk: RiskClass }) {
  return <Pill tone={riskTone[risk]}><ShieldCheck size={11} />{textLabel(risk)}</Pill>;
}

/**
 * A standalone decision. In the Inbox it is the focused canvas and owns the A / L / D
 * shortcuts; inside the task inspector it renders compact without shortcuts.
 */
export function DecisionCard({ decision, compact = false, shortcuts = false }: { decision: DecisionRequest; compact?: boolean; shortcuts?: boolean }) {
  const { call, role, task, openTask, openThread } = useHelmStore(useShallow((state) => ({
    call: state.call, openTask: state.openTask, openThread: state.openThread,
    role: state.roles.find((item) => item.id === decision.roleId),
    task: decision.taskId ? state.tasks.find((item) => item.id === decision.taskId) : undefined,
  })));
  const [allowance, setAllowance] = useState(false);
  const [note, setNote] = useState("");
  const [noting, setNoting] = useState(!compact);
  const [preview, setPreview] = useState(!compact);
  const action = useAction();
  const pending = decision.status === "pending";
  const resolve = (resolution: DecisionResolution) => void action.run(async () => {
    const trimmed = note.trim();
    const result = await call("decisions.resolve", { id: decision.id, resolution: trimmed ? { ...resolution, note: trimmed } : resolution });
    useHelmStore.setState((state) => ({
      decisions: upsert(state.decisions, result.decision),
      allowances: result.allowance ? upsert(state.allowances, result.allowance) : state.allowances,
    }));
    setAllowance(false);
    setNote("");
    useHelmStore.getState().notify(`Decision ${textLabel(result.decision.status).toLowerCase()}`);
  });
  // Latest `resolve` (it closes over the note) for the window listener, which binds once per card state.
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  useEffect(() => {
    if (!shortcuts || !pending) return;
    const keydown = (event: KeyboardEvent) => {
      if (isEditing(event.target) || event.metaKey || event.ctrlKey || event.altKey || document.querySelector("dialog[open]")) return;
      const key = event.key.toLowerCase();
      if (key === "a") { event.preventDefault(); resolveRef.current({ kind: "approve_once" }); }
      if (key === "l") { event.preventDefault(); setAllowance((value) => !value); }
      if (key === "d") { event.preventDefault(); resolveRef.current({ kind: "deny" }); }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [shortcuts, pending]);

  return <article className={cx("overflow-hidden rounded-xl border bg-surface shadow-card",
    decision.urgentBypass && pending ? "border-[color-mix(in_srgb,var(--c-bad)_35%,transparent)]" : "border-line")}>
    {decision.urgentBypass && pending && <div className="flex items-center gap-2 border-b border-[color-mix(in_srgb,var(--c-bad)_25%,transparent)] bg-bad-soft px-4 py-2 text-sm text-bad">
      <AlertTriangle size={13} /><strong className="font-semibold">Urgent</strong><span className="text-fg-2">Flagged to break through Quiet Time.</span></div>}
    <div className={cx("flex flex-col", compact ? "gap-3 p-4" : "gap-5 p-6")}>
      <div className="flex items-center gap-2">
        <RiskPill risk={decision.riskClass} />
        {!pending && <Pill tone={decision.status.startsWith("approved") ? "ok" : "quiet"}>{textLabel(decision.status)}</Pill>}
        {!compact && <ProjectBadge projectId={decision.projectId ?? task?.projectId} />}
        <time className="ml-auto text-xs text-fg-3 tnum" title={dateTime(decision.createdAt)}>{compact ? shortTime(decision.createdAt) : dateTime(decision.createdAt)}</time>
      </div>
      <h2 className={cx("font-semibold tracking-[-0.01em] text-fg", compact ? "text-[14px] leading-5" : "text-[19px] leading-7")}>{decision.summary}</h2>

      <div className="flex items-center gap-2.5">
        <RoleAvatar slug={role?.slug} size={compact ? "sm" : "md"} />
        <div className="min-w-0 flex-1 text-sm"><span className="font-medium text-fg">{decision.requesterName || "Requester"}</span>
          <span className="text-fg-3"> · {textLabel(decision.requesterType)}{role ? ` · ${role.name}` : ""}</span></div>
        {!compact && decision.taskId && <button className="btn btn-ghost h-6 px-2 font-mono text-xs" onClick={() => openTask(decision.taskId)}>
          {task?.key ?? "Open task"} <ArrowUpRight size={12} /></button>}
        {!compact && decision.threadId && <button className="btn btn-ghost h-6 px-2 text-xs" onClick={() => openThread(decision.threadId!)}>
          <MessageSquare size={12} /> Open thread</button>}
      </div>

      <dl className="overflow-hidden rounded-lg border border-line bg-canvas font-mono text-xs">
        <div className="flex gap-3 border-b border-line px-3 py-2"><dt className="w-12 shrink-0 text-fg-3">tool</dt><dd className="min-w-0 break-all text-fg selectable">{decision.actionTool}</dd></div>
        <div className="flex gap-3 border-b border-line px-3 py-2"><dt className="w-12 shrink-0 text-fg-3">target</dt><dd className="min-w-0 break-all text-fg selectable">{decision.actionTarget || "—"}</dd></div>
        <div className="flex gap-3 px-3 py-2"><dt className="w-12 shrink-0 text-fg-3">digest</dt><dd className="text-fg-3">{decision.actionDigest.slice(0, 16)}</dd></div>
      </dl>

      {Object.keys(decision.previewPayload).length > 0 && <div>
        <button type="button" onClick={() => setPreview(!preview)} className="flex items-center gap-1 text-xs font-medium text-fg-3 hover:text-fg-2">
          <ChevronDown size={12} className={cx("transition-transform", !preview && "-rotate-90")} /> Redacted preview</button>
        {preview && <pre className="mt-2 max-h-[280px] overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-xs leading-5 text-fg-2">{JSON.stringify(decision.previewPayload, null, 2)}</pre>}
      </div>}

      {pending && <div className="flex flex-col gap-3">
        {noting && <label className="label">Note <span className="font-normal text-fg-3">(optional, shared with the agent)</span>
          <input className="field text-sm" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500}
            placeholder={compact ? "Why, or what to do instead" : "Add context for the agent — e.g. why, or what to do instead"} /></label>}
        <div className="flex flex-wrap items-center gap-2">
          <button className={cx("btn btn-primary", !compact && "btn-lg")} disabled={action.busy} onClick={() => resolve({ kind: "approve_once" })}>
            <Check size={14} strokeWidth={2.2} /> Approve once {shortcuts && <Kbd>A</Kbd>}</button>
          <button className={cx("btn", !compact && "btn-lg")} aria-expanded={allowance} disabled={action.busy} onClick={() => setAllowance(!allowance)}>
            Create allowance {shortcuts && <Kbd>L</Kbd>}<ChevronDown size={13} className={cx("transition-transform", allowance && "rotate-180")} /></button>
          <button className={cx("btn btn-danger", !compact && "btn-lg")} disabled={action.busy} onClick={() => resolve({ kind: "deny" })}>
            <X size={14} /> Deny {shortcuts && <Kbd>D</Kbd>}</button>
          {!noting && <button type="button" className="btn btn-ghost h-7 px-2 text-xs text-fg-3" onClick={() => setNoting(true)}><StickyNote size={12} /> Note</button>}
        </div>
        {allowance && <form className="flex flex-col gap-3 rounded-xl border border-line-2 bg-raised p-4 shadow-pop animate-pop-in"
          onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setAllowance(false); } }} onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const expiry = String(form.get("expiry") ?? "");
          const cap = String(form.get("cap") ?? "");
          resolve({
            kind: "approve_allowance",
            allowance: {
              toolPattern: String(form.get("tool")).trim(), targetPattern: String(form.get("target")).trim(),
              maxUsesPerDay: cap ? Number(cap) : undefined, expiresAt: expiry ? new Date(expiry).toISOString() : undefined,
            },
          });
        }}>
          <p className="text-sm text-fg-2">Let <span className="font-medium text-fg">{role?.name ?? "this role"}</span> repeat matching actions without asking.</p>
          <div className="grid grid-cols-2 gap-3">
            <label className="label">Tool pattern<input className="field font-mono text-sm" name="tool" required defaultValue={decision.actionTool} /></label>
            <label className="label">Target pattern<input className="field font-mono text-sm" name="target" required defaultValue={decision.actionTarget || "**"} /></label>
            <label className="label">Daily cap<input className="field tnum" name="cap" type="number" min={1} placeholder="Unlimited" /></label>
            <label className="label">Expires<input className="field" name="expiry" type="datetime-local" /></label>
          </div>
          <div className="flex justify-end gap-2"><button type="button" className="btn btn-ghost" onClick={() => setAllowance(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={action.busy}>Approve & create allowance</button></div>
        </form>}
      </div>}
    </div>
  </article>;
}
