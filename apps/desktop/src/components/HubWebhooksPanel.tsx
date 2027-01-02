import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Check, Copy, Github, Plus, RefreshCw, Slack, Trash2, Webhook } from "lucide-react";
import { THREAD_LINK_KIND_REGEX, toPlainError, type HubWebhook, type HubWebhookCreateInput, type HubWebhookKind } from "@helm/protocol";
import { useIsDeveloperMode } from "../lib/dev-mode";
import {
  closeHubSecret, createHubWebhook, deleteHubWebhook, forgetDeletedHubWebhook, hubSecretCopied, loadHubWebhooks, newHubWebhookSecret,
  secretAtRisk, updateHubWebhook, useHubWebhooks, useLoadHubWebhooks,
} from "../lib/hub-webhooks";
import { useHelmStore } from "../store/useHelmStore";
import { EmptyState, Panel, Pill, Spinner, useAction, useCopy } from "./ui";

const KINDS: Record<HubWebhookKind, { label: string; name: string; icon: typeof Webhook }> = {
  slack: { label: "Slack", name: "Team Slack", icon: Slack },
  generic: { label: "Any other sender", name: "Linear issues", icon: Webhook },
  github: { label: "GitHub", name: "GitHub PRs", icon: Github },
};
const OPTIONS = {
  defaultTopic: { label: "Topic", example: "linear.issue" },
  linkKind: { label: "Link kind", example: "linear_issue" },
  externalIdPath: { label: "Where the id is", example: "data.id" },
  signatureHeader: { label: "Signature header", example: "x-helm-signature" },
} as const;
type Option = keyof typeof OPTIONS;
export type HubWebhookForm = { kind: HubWebhookKind; name: string; slackSecret: string } & Record<Option, string>;

const emptyForm = (kind: HubWebhookKind = "slack"): HubWebhookForm =>
  ({ kind, name: "", slackSecret: "", defaultTopic: "", linkKind: "", externalIdPath: "", signatureHeader: "" });

/** The same again, for one that was deleted. Slack's secret has to be pasted once more. */
const formLike = (w: HubWebhook): HubWebhookForm =>
  ({ ...emptyForm(w.kind), name: w.name, defaultTopic: w.defaultTopic, linkKind: w.linkKind ?? "", externalIdPath: w.externalIdPath ?? "", signatureHeader: w.signatureHeader ?? "" });

export function hubWebhookInput(form: HubWebhookForm): { input: HubWebhookCreateInput; error?: undefined } | { input?: undefined; error: string } {
  const { kind } = form, name = form.name.trim(), slackSecret = form.slackSecret.trim();
  if (!name) return { error: "Give it a name." };
  if (kind === "slack") return slackSecret.length >= 8 ? { input: { kind, name, slackSecret } } : { error: "Paste the Signing Secret from Basic Information of your Slack app." };
  if (kind === "github") return { input: { kind, name } };
  const options = Object.fromEntries((Object.keys(OPTIONS) as Option[]).map((key) => [key, form[key].trim()] as const).filter(([, value]) => value)) as Partial<Record<Option, string>>;
  if (options.linkKind && !THREAD_LINK_KIND_REGEX.test(options.linkKind)) return { error: "Link kind takes lowercase letters, digits, _, : and -, such as linear_issue." };
  if (options.externalIdPath && !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(options.externalIdPath)) return { error: "Where the id is: names joined by dots, such as data.id." };
  if (options.signatureHeader && !/^[A-Za-z0-9-]+$/.test(options.signatureHeader)) return { error: "Signature header takes letters, digits and -." };
  return { input: { kind, name, ...options } };
}

function CopyLine({ value, label, onCopied }: { value: string; label: string; onCopied?: () => void }) {
  const { copied, copy } = useCopy();
  return <div className="flex min-w-0 items-center gap-2 rounded-lg border border-line bg-field px-3 py-1.5">
    <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg selectable" title={value}>{value}</code>
    <button type="button" className="btn h-6 shrink-0 px-2 text-xs" aria-label={`Copy ${label}`} onClick={() => copy(value, onCopied)}>
      {copied ? <Check size={11} className="text-ok" /> : <Copy size={11} />} {copied ? "Copied" : "Copy"}
    </button>
  </div>;
}

/** How many places show the secret now. When the last one goes, the person hears that it isn't copied yet. */
let showing = 0;

function Secret({ name, value, copied }: { name: string; value: string; copied: boolean }) {
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    showing++;
    const leaving = (event: BeforeUnloadEvent) => { if (secretAtRisk()) event.preventDefault(); };
    window.addEventListener("beforeunload", leaving);
    return () => {
      window.removeEventListener("beforeunload", leaving);
      if (--showing === 0) queueMicrotask(() => {
        const left = showing === 0 && secretAtRisk();
        if (left) useHelmStore.getState().notify(`The secret of ${left.name} isn’t copied yet. It is still in Settings › Integrations on this computer, until this page closes.`);
      });
    };
  }, []);
  const ask = closing && !copied;
  return <div role="status" aria-label={`Secret of ${name}`} className="flex flex-col gap-2 rounded-lg bg-warn-soft/40 p-3">
    <span className="text-xs text-fg-2">{ask ? "You haven’t copied the secret, and it can’t be shown again." : "The secret is shown only now. Paste it where the sender asks for it."}</span>
    <CopyLine value={value} label={`secret of ${name}`} onCopied={hubSecretCopied} />
    <div className="flex gap-2">
      <button type="button" className="btn h-6 px-2 text-xs" onClick={() => { if (copied || ask) closeHubSecret(); else setClosing(true); }}>{ask ? "Close without it" : "Done"}</button>
      {ask && <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={() => setClosing(false)}>Keep it here</button>}
    </div>
  </div>;
}

function Row({ webhook }: { webhook: HubWebhook }) {
  const { secret } = useHubWebhooks();
  const [asking, setAsking] = useState<"secret" | "delete">();
  const [slackSecret, setSlackSecret] = useState("");
  const action = useAction();
  const notify = useHelmStore((s) => s.notify);
  const Icon = KINDS[webhook.kind].icon, slack = webhook.kind === "slack";
  const run = (work: () => Promise<unknown>, done: string) => void action.run(async () => { await work(); setAsking(undefined); setSlackSecret(""); notify(done); });
  const small = "btn btn-ghost h-6 px-2 text-xs";
  return <li data-hub-webhook={webhook.id} className="flex flex-col gap-2 px-4 py-2.5">
    <div className="flex flex-wrap items-center gap-2">
      <Icon size={13} className="shrink-0 text-fg-3" aria-hidden />
      <span className="min-w-0 truncate text-sm font-medium text-fg">{webhook.name}</span>
      {!webhook.enabled && <Pill>Paused</Pill>}
      {webhook.defaultTopic && <span className="truncate font-mono text-2xs text-fg-3">{webhook.defaultTopic}</span>}
      <span className="ml-auto flex shrink-0 items-center">
        <button type="button" className={small} disabled={action.busy} aria-label={`${webhook.enabled ? "Pause" : "Resume"} ${webhook.name}`}
          onClick={() => run(() => updateHubWebhook({ id: webhook.id, enabled: !webhook.enabled }), `${webhook.enabled ? "Paused" : "Resumed"} ${webhook.name}`)}>{webhook.enabled ? "Pause" : "Resume"}</button>
        <button type="button" className={small} disabled={action.busy} aria-label={`New secret for ${webhook.name}`} onClick={() => setAsking("secret")}>New secret</button>
        <button type="button" className="icon-btn size-6 hover:text-bad" title="Delete" aria-label={`Delete ${webhook.name}`} disabled={action.busy} onClick={() => setAsking("delete")}><Trash2 size={12} /></button>
      </span>
    </div>
    <CopyLine value={webhook.url} label={`address of ${webhook.name}`} />
    {asking && <form aria-label={asking === "secret" ? `New secret for ${webhook.name}` : `Delete ${webhook.name}`} className="flex flex-wrap items-center gap-2 text-xs text-fg-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (asking === "delete") run(() => deleteHubWebhook(webhook), `Deleted ${webhook.name}`);
        else run(() => newHubWebhookSecret({ id: webhook.id, ...(slack && { slackSecret: slackSecret.trim() }) }), "The old secret no longer works");
      }}>
      <span>{asking === "delete" ? "Its address stops working and never comes back."
        : slack ? "The old one stops working at once." : "The old one stops working at once, until you give the sender the new one."}</span>
      {asking === "secret" && slack && <input autoFocus type="password" autoComplete="off" className="field h-7 min-w-[180px] flex-1 font-mono text-xs" aria-label="Slack’s new signing secret"
        placeholder="Slack’s new signing secret" value={slackSecret} onChange={(e) => setSlackSecret(e.target.value)} />}
      <button type="submit" className={`btn h-6 px-2 text-xs ${asking === "delete" ? "btn-danger" : ""}`} disabled={action.busy || (asking === "secret" && slack && slackSecret.trim().length < 8)}>
        {action.busy && <Spinner size={11} />}{asking === "delete" ? "Delete" : slack ? "Save" : "Make a new secret"}</button>
      <button type="button" className={small} onClick={() => setAsking(undefined)}>Cancel</button>
    </form>}
    {secret?.id === webhook.id && <Secret key={secret.value} name={webhook.name} value={secret.value} copied={secret.copied} />}
  </li>;
}

function CreateForm({ start, kinds, onDone, onCreated }: { start: HubWebhookForm; kinds: readonly HubWebhookKind[]; onDone: () => void; onCreated?: () => Promise<void> }) {
  const [form, setForm] = useState(start);
  const [error, setError] = useState<string>();
  const action = useAction();
  const change = (patch: Partial<HubWebhookForm>) => { setForm((now) => ({ ...now, ...patch })); setError(undefined); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const { input, error: problem } = hubWebhookInput(form);
    if (!input) { setError(problem); return; }
    void action.run(async () => { await createHubWebhook(input); onDone(); await onCreated?.(); });
  };
  return <form aria-label="New webhook" className="flex flex-col gap-3 px-4 py-3" onSubmit={submit}>
    <div className="flex flex-wrap items-end gap-3">
      {kinds.length > 1 && <label className="label">From
        <select aria-label="Webhook from" className="field text-sm" value={form.kind} onChange={(e) => change({ kind: e.target.value as HubWebhookKind })}>
          {kinds.map((kind) => <option key={kind} value={kind}>{KINDS[kind].label}</option>)}
        </select></label>}
      <label className="label min-w-[180px] flex-1">Name
        <input autoFocus aria-label="Webhook name" className="field text-sm" value={form.name} placeholder={KINDS[form.kind].name} onChange={(e) => change({ name: e.target.value })} /></label>
    </div>
    {form.kind === "slack" && <label className="label">Slack’s signing secret
      <input aria-label="Slack’s signing secret" type="password" autoComplete="off" className="field font-mono text-sm" value={form.slackSecret} onChange={(e) => change({ slackSecret: e.target.value })} />
      <span className="text-2xs font-normal text-fg-3">In Basic Information of your Slack app. Slack makes this one.</span></label>}
    {form.kind === "generic" && <div className="grid gap-3 sm:grid-cols-2">
      {(Object.keys(OPTIONS) as Option[]).map((key) => <label key={key} className="label"><span>{OPTIONS[key].label} <span className="text-2xs font-normal text-fg-3">optional</span></span>
        <input aria-label={OPTIONS[key].label} className="field font-mono text-xs" spellCheck={false} value={form[key]} placeholder={OPTIONS[key].example} onChange={(e) => change({ [key]: e.target.value })} /></label>)}
    </div>}
    {error && <p role="alert" className="text-xs text-warn">{error}</p>}
    <div className="flex gap-2">
      <button type="submit" className="btn btn-primary h-7 px-3 text-xs" disabled={action.busy}>{action.busy && <Spinner size={11} className="text-primary-ink" />}Create</button>
      <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" onClick={onDone}>Cancel</button>
    </div>
  </form>;
}

/** The person's webhooks, all or of one kind, with everything there is to do with them. Used wherever webhooks are managed. */
export function HubWebhookList({ kind, onCreated, empty }: { kind?: HubWebhookKind; onCreated?: () => Promise<void>; empty: ReactNode }) {
  const developerMode = useIsDeveloperMode();
  const openSettings = useHelmStore((s) => s.openSettings);
  const { webhooks, error, deleted } = useHubWebhooks();
  useLoadHubWebhooks();
  const [form, setForm] = useState<HubWebhookForm>();
  if (!webhooks) {
    if (!error) return <div className="grid h-16 place-items-center"><Spinner /></div>;
    if (/not connected|not configured/i.test(error)) {
      return <div role="alert" className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm text-fg-3">
        <span>Your company isn&apos;t connected yet. Connect it in Settings › Company to add webhooks.</span>
        <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => openSettings("hub")}>Open Settings › Company</button>
      </div>;
    }
    const plain = toPlainError(error, { isHub: true });
    return <div role="alert" className="flex flex-col gap-1.5 px-4 py-3 text-sm text-fg-2">
      <p>{plain.message}</p>
      {plain.details && <details className="text-2xs text-fg-3">
        <summary className="cursor-pointer hover:text-fg-2">Details</summary>
        <p className="mt-1 break-all font-mono text-fg-3 selectable">{plain.details}</p>
      </details>}
    </div>;
  }
  const shown = webhooks.filter((w) => !kind || w.kind === kind), gone = deleted && (!kind || deleted.kind === kind) ? deleted : undefined;
  const kinds: HubWebhookKind[] = kind ? [kind] : developerMode ? ["slack", "generic", "github"] : ["slack", "generic"];
  const inlineError = error ? toPlainError(error, { isHub: true }) : undefined;
  return <div className="flex flex-col">
    {inlineError && <div role="alert" className="flex flex-col gap-1 px-4 pt-3 text-xs text-warn">
      <p>{inlineError.message}</p>
      {inlineError.details && <details className="text-2xs text-fg-3">
        <summary className="cursor-pointer hover:text-fg-2">Details</summary>
        <p className="mt-1 break-all font-mono text-fg-3 selectable">{inlineError.details}</p>
      </details>}
    </div>}
    {gone && !form && <p className="flex flex-wrap items-center gap-2 px-4 pt-3 text-xs text-fg-2">{gone.name} is deleted.
      <button type="button" className="btn h-6 px-2 text-xs" onClick={() => setForm(formLike(gone))}>Create again</button>
      <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={forgetDeletedHubWebhook}>Dismiss</button></p>}
    {shown.length > 0 ? <ul aria-label="Your webhooks" className="divide-y divide-line">{shown.map((w) => <Row key={w.id} webhook={w} />)}</ul> : !form && !gone && empty}
    {form ? <CreateForm start={form} kinds={kinds.includes(form.kind) ? kinds : [form.kind]} onDone={() => setForm(undefined)} {...(onCreated && { onCreated })} />
      : <div className="px-4 py-3"><button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setForm(emptyForm(kinds[0]))}><Plus size={12} /> New webhook</button></div>}
  </div>;
}

/** Settings › Integrations: every webhook the person has on Helm Hub. */
export function HubWebhooksPanel() {
  const refresh = useAction();
  return <Panel title="Webhooks" icon={Webhook} actions={<button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" aria-label="Refresh webhooks" disabled={refresh.busy}
    onClick={() => void refresh.run(() => loadHubWebhooks())}>{refresh.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Refresh</button>}>
    <HubWebhookList empty={<EmptyState compact icon={Webhook} title="No webhooks yet">Slack, Linear or any other service can send events to an address of your own through your company. They come only to your Helm, and wait while it is off.</EmptyState>} />
  </Panel>;
}
