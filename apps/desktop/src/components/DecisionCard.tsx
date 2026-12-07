import { useState } from "react";
import { AlertTriangle, Check, ChevronDown, Shield, X } from "lucide-react";
import type { DecisionRequest, DecisionResolution } from "@helm/protocol";
import { dateTime, textLabel } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";
import { Badge, RoleAvatar, useAction } from "./ui";

export function DecisionCard({ decision, compact = false }: { decision: DecisionRequest; compact?: boolean }) {
  const { call, roles, tasks, openTask } = useHelmStore();
  const role = roles.find((item) => item.id === decision.roleId);
  const task = tasks.find((item) => item.id === decision.taskId);
  const [allowance, setAllowance] = useState(false);
  const action = useAction();
  const resolve = (resolution: DecisionResolution) => void action.run(async () => {
    const result = await call("decisions.resolve", { id: decision.id, resolution });
    useHelmStore.setState((state) => ({
      decisions: upsert(state.decisions, result.decision),
      allowances: result.allowance ? upsert(state.allowances, result.allowance) : state.allowances,
    }));
    setAllowance(false);
    useHelmStore.getState().notify(`Decision ${textLabel(result.decision.status).toLowerCase()}`);
  });

  return <article className={`decision-card ${compact ? "compact" : ""}`}>
    {decision.urgentBypass && <div className="urgent-banner"><AlertTriangle size={16} /><strong>Urgent bypass</strong><span>The requester flagged this decision for Quiet Time bypass.</span></div>}
    <div className="decision-content">
      <div className="decision-topline">
        <Badge tone={decision.urgentBypass ? "danger" : "amber"}><Shield size={12} /> {textLabel(decision.riskClass)}</Badge>
        <time>{dateTime(decision.createdAt)}</time>
      </div>
      <h2>{decision.summary}</h2>
      <div className="decision-requester"><RoleAvatar slug={role?.slug} /><div><strong>{decision.requesterName || "Requester"}</strong>
        <small>{textLabel(decision.requesterType)}{role ? ` · ${role.name}` : ""}</small></div>
        {!compact && decision.taskId && <button className="btn subtle" onClick={() => openTask(decision.taskId)}>{task?.key ?? "Open task"}</button>}
      </div>
      <dl className="decision-target">
        <div><dt>Tool</dt><dd className="mono">{decision.actionTool}</dd></div>
        <div><dt>Canonical target</dt><dd className="mono">{decision.actionTarget || "—"}</dd></div>
      </dl>
      <div className="preview">
        <header>Redacted preview <span className="mono" title="Action digest">{decision.actionDigest.slice(0, 12)}</span></header>
        <pre>{JSON.stringify(decision.previewPayload, null, 2)}</pre>
      </div>
      {decision.status !== "pending" ? <Badge tone={decision.status.startsWith("approved") ? "green" : "quiet"}>{textLabel(decision.status)}</Badge>
        : <>
          <div className="decision-actions">
            <button className="btn primary" disabled={action.busy} onClick={() => resolve({ kind: "approve_once" })}><Check size={15} /> Approve once</button>
            <button className="btn" aria-expanded={allowance} disabled={action.busy} onClick={() => setAllowance(!allowance)}>
              Create allowance <ChevronDown size={14} />
            </button>
            <button className="btn deny" disabled={action.busy} onClick={() => resolve({ kind: "deny" })}><X size={15} /> Deny</button>
          </div>
          {allowance && <form className="allowance-form" onSubmit={(event) => {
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
            <div className="form-grid">
              <label>Role<input value={role?.name ?? decision.roleId} readOnly /></label>
              <label>Tool pattern<input name="tool" required defaultValue={decision.actionTool} /></label>
              <label>Target pattern<input name="target" required defaultValue={decision.actionTarget || "**"} /></label>
              <label>Daily cap<input name="cap" type="number" min={1} placeholder="Unlimited" /></label>
              <label>Expiry<input name="expiry" type="datetime-local" /></label>
            </div>
            <button className="btn primary" disabled={action.busy}>Approve and create allowance</button>
          </form>}
        </>}
    </div>
  </article>;
}
