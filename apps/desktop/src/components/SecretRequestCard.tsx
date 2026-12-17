import { useState } from "react";
import { ArrowUpRight, Eye, EyeOff, KeyRound, Lock, MessageSquare, X } from "lucide-react";
import type { SecretRequest, SecretRequestField, TaskId, ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { shortTime } from "../lib/presentation";
import { errorText, useHelmStore, withoutSecretRequest, type HelmState } from "../store/useHelmStore";
import { cx, openExternal, Pill, Spinner, useAction } from "./ui";

/** Plain-English reassurance shown under every secure-input card. */
export function secretDeliveryCaption(delivery: SecretRequest["delivery"]): string {
  return delivery === "file"
    ? "Written to a private 0600 temp file on this pod — never sent to the model or written to chat."
    : "Saved directly to this pod's local secret store as a reference — never sent to the model or written to chat.";
}

const isRequired = (field: SecretRequestField) => field.required !== false;
const isSecret = (field: SecretRequestField) => field.secret !== false;

/** Required fields that are still blank (whitespace counts as blank). */
export function missingSecretFields(request: Pick<SecretRequest, "fields">, values: Record<string, string>): string[] {
  return request.fields.filter((field) => isRequired(field) && !(values[field.name] ?? "").trim()).map((field) => field.name);
}

/** The `secrets.requests.submit` payload: only this card's fields, blank optional fields dropped. */
export function secretSubmitPayload(request: Pick<SecretRequest, "id" | "fields">, values: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const field of request.fields) {
    const value = values[field.name] ?? "";
    if (value.trim()) out[field.name] = value;
  }
  return { id: request.id, values: out };
}

/** Pending secret requests raised on this thread or its task, oldest first. */
export function selectThreadSecretRequests(threadId?: ThreadId, taskId?: TaskId) {
  return (state: HelmState): SecretRequest[] => state.secretRequests
    .filter((item) => item.status === "pending" && ((!!threadId && item.threadId === threadId) || (!!taskId && item.taskId === taskId)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const dropRequest = (id: string) => useHelmStore.setState((state) => ({ secretRequests: withoutSecretRequest(state.secretRequests, id) }));

/** Submit values straight to the pod. Values live only in the caller's local state; nothing is kept in the store. */
export async function submitSecretRequest(request: Pick<SecretRequest, "id" | "fields">, values: Record<string, string>) {
  const { callSystem, notify } = useHelmStore.getState();
  await callSystem("secrets.requests.submit", secretSubmitPayload(request, values));
  dropRequest(request.id);
  notify("Credentials submitted securely");
}

export async function cancelSecretRequest(request: Pick<SecretRequest, "id">) {
  await useHelmStore.getState().callSystem("secrets.requests.cancel", { id: request.id });
  dropRequest(request.id);
}

/** DOM id for a field, scoped by request so several pending cards never collide. */
export const secretFieldId = (requestId: SecretRequest["id"], fieldName: string) => `secret-field-${requestId}-${fieldName}`;

/**
 * Submit, then clear the typed values only once the pod accepted them — a transient
 * failure keeps what the user typed so they can retry. Rejects with the submit error.
 */
export async function submitSecretValues(request: Pick<SecretRequest, "id" | "fields">, values: Record<string, string>, clear: () => void) {
  await submitSecretRequest(request, values);
  clear();
}

function SecretField({ id, field, value, onChange, disabled }: { id: string; field: SecretRequestField; value: string; onChange: (value: string) => void; disabled: boolean }) {
  const [shown, setShown] = useState(false);
  const secret = isSecret(field);
  return <div className="flex flex-col gap-1.5">
    <label htmlFor={id} className="flex items-center gap-1.5 text-xs font-medium text-fg-2">
      {field.label}{!isRequired(field) && <span className="font-normal text-fg-3">optional</span>}
    </label>
    <div className="relative">
      <input id={id} name={field.name} className={cx("field w-full text-sm", secret && "pr-9 font-mono")} disabled={disabled}
        type={secret && !shown ? "password" : "text"} autoComplete={secret ? "new-password" : "off"} spellCheck={false}
        placeholder={field.placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
      {secret && <button type="button" className="icon-btn absolute top-1/2 right-1 size-7 -translate-y-1/2" tabIndex={-1}
        aria-label={shown ? `Hide ${field.label}` : `Show ${field.label}`} title={shown ? "Hide" : "Show"} onClick={() => setShown(!shown)}>
        {shown ? <EyeOff size={13} /> : <Eye size={13} />}</button>}
    </div>
  </div>;
}

/**
 * Private input card for credentials an agent asked for. Values stay in this component's
 * local state only (cleared once a submit succeeds, on cancel and on unmount) and go straight to the pod.
 */
export function SecretRequestCard({ request, compact = false, showThreadLink = false }: { request: SecretRequest; compact?: boolean; showThreadLink?: boolean }) {
  const { role, openThread } = useHelmStore(useShallow((state) => ({
    role: state.roles.find((item) => item.id === request.roleId), openThread: state.openThread,
  })));
  // Ephemeral: dies with the component; cleared on cancel or once the pod accepts a submit.
  const [values, setValues] = useState<Record<string, string>>({});
  const action = useAction();
  const missing = missingSecretFields(request, values);
  const submit = () => {
    const snapshot = values;
    void action.run(() => submitSecretValues(request, snapshot, () => setValues({})));
  };
  const cancel = () => {
    setValues({});
    void action.run(() => cancelSecretRequest(request));
  };

  return <article data-secret-request={request.id} className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
    <form className={cx("flex flex-col", compact ? "gap-3 p-4" : "gap-4 p-5")} autoComplete="off"
      onSubmit={(event) => { event.preventDefault(); if (!missing.length && !action.busy) submit(); }}>
      <header className="flex items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2"><KeyRound size={14} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[14px] font-semibold text-fg">{request.title}</h3>
            {role && <Pill tone="info">{role.name}</Pill>}
          </div>
          <p className="mt-0.5 text-sm leading-relaxed text-fg-2">{request.reason}</p>
        </div>
        <time className="shrink-0 text-2xs text-fg-3 tnum">{shortTime(request.createdAt)}</time>
      </header>
      {(request.url || (showThreadLink && request.threadId)) && <div className="flex flex-wrap gap-2">
        {request.url && <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => void openExternal(request.url!).catch((error) => useHelmStore.getState().notify(errorText(error)))}>
          Open setup page <ArrowUpRight size={12} /></button>}
        {showThreadLink && request.threadId && <button type="button" className="btn btn-ghost h-7 px-2 text-xs" onClick={() => openThread(request.threadId!)}>
          <MessageSquare size={12} /> Open thread</button>}
      </div>}
      <div className="flex flex-col gap-3">
        {request.fields.map((field) => <SecretField key={field.name} id={secretFieldId(request.id, field.name)} field={field} value={values[field.name] ?? ""} disabled={action.busy}
          onChange={(value) => setValues((current) => ({ ...current, [field.name]: value }))} />)}
      </div>
      <p className="flex items-start gap-1.5 text-xs leading-relaxed text-fg-3"><Lock size={12} className="mt-0.5 shrink-0" />{secretDeliveryCaption(request.delivery)}</p>
      <div className="flex items-center gap-2">
        <button type="submit" className="btn btn-primary" disabled={action.busy || missing.length > 0}>
          {action.busy ? <Spinner size={12} /> : <Lock size={13} />} Submit securely</button>
        <button type="button" className="btn btn-ghost" disabled={action.busy} onClick={cancel}><X size={13} /> Cancel</button>
      </div>
    </form>
  </article>;
}

/**
 * Every pending secure-input request (Slack, cron, background runs — even ones without a chat thread),
 * completable right here. Lives at the top of Settings → Secrets & Data; in-thread cards render in `ActiveRunBar`.
 */
export function SecretRequestsStrip() {
  const requests = useHelmStore(useShallow((state) => state.secretRequests.filter((item) => item.status === "pending")));
  if (!requests.length) return null;
  const sorted = [...requests].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return <section aria-label="Secret requests" className="flex flex-col gap-3">
    <p className="section-title flex items-center gap-1.5"><KeyRound size={12} /> Secret requests <Pill tone="warn">{sorted.length}</Pill></p>
    {sorted.map((request) => <SecretRequestCard key={request.id} request={request} showThreadLink />)}
  </section>;
}
