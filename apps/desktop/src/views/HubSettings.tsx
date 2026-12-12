import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight, Check, Circle, ClipboardCheck, Cloud, Copy, Eye, EyeOff, Flag, GitBranch, KeyRound, LayoutTemplate, LogIn, Plus, PlugZap, RefreshCw, Route,
  TriangleAlert, WandSparkles, Webhook,
} from "lucide-react";
import type {
  DaemonSystemOutput, HubConfigPatch, HubIdentity, HubMasterTemplate, HubStatus, HubTemplateApplyResult, HubTemplateChecklistItem, IssueReport, IssueStatus,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { IssueReportModal } from "../components/IssueReportModal";
import { useMcpOAuthSignIn } from "../components/McpOAuth";
import { cx, EmptyState, openExternal, Panel, Pill, Spinner, Toggle, useAction, type Tone } from "../components/ui";
import { hubMacrosApi, type HubMacrosApi } from "../lib/helm-client";
import { HUB_API_KEY_SECRET, normalizeHubUrl, saveHubSettings, storeHubApiKey } from "../lib/hub";
import { formatDate, formatInt, issueKindLabel, severityTone } from "../lib/macros";
import { errorText, useHelmStore } from "../store/useHelmStore";

export interface HubDraft {
  url: string;
  apiKey: string;
  enabled: boolean;
  proxyLlm: boolean;
  proxyDictation: boolean;
  maxEventsPerBatch: string;
  maxEventsPerMinute: string;
  syncIntervalSec: string;
}

export function hubDraft(status?: HubStatus): HubDraft {
  const config = status?.config;
  return {
    url: config?.url ?? status?.url ?? "",
    apiKey: "",
    enabled: config?.enabled ?? false,
    proxyLlm: config?.proxyLlm ?? false,
    proxyDictation: config?.proxyDictation ?? false,
    maxEventsPerBatch: String(config?.maxEventsPerBatch ?? 10),
    maxEventsPerMinute: String(config?.maxEventsPerMinute ?? 30),
    syncIntervalSec: String(config?.syncIntervalSec ?? 30),
  };
}

const positiveInt = (value: string, label: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${label} must be a whole number above 0.`);
  return n;
};

/** Draft → `hub.configure` patch (validated; the raw key is handled separately). */
export function hubPatch(draft: HubDraft): HubConfigPatch {
  return {
    url: normalizeHubUrl(draft.url),
    enabled: draft.enabled,
    proxyLlm: draft.proxyLlm,
    proxyDictation: draft.proxyDictation,
    maxEventsPerBatch: positiveInt(draft.maxEventsPerBatch, "Max events per batch"),
    maxEventsPerMinute: positiveInt(draft.maxEventsPerMinute, "Max events per minute"),
    syncIntervalSec: positiveInt(draft.syncIntervalSec, "Sync interval"),
  };
}

export function hubStatusBadge(status?: HubStatus): { label: string; tone: Tone } {
  if (!status?.configured) return { label: "Not configured", tone: "quiet" };
  if (!status.config.enabled) return { label: "Disabled", tone: "quiet" };
  if (status.connected) return { label: "Connected", tone: "ok" };
  return { label: status.error ? "Connection error" : "Connecting", tone: status.error ? "bad" : "warn" };
}

type TestResult = { ok: boolean; identity: HubIdentity | null; latencyMs?: number; error?: string };

function IdentityLine({ identity }: { identity: HubIdentity }) {
  return <span className="flex min-w-0 flex-wrap items-center gap-1.5">
    <span className="font-medium text-fg">{identity.name}</span>
    <span className="text-fg-3">{identity.email}</span>
    <Pill tone={identity.role === "admin" ? "info" : "quiet"}>{identity.role === "admin" ? "Admin" : "Member"}</Pill>
  </span>;
}

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="flex min-w-0 items-center gap-2 rounded-lg border border-line bg-field py-1 pr-1 pl-3">
    <code className="min-w-0 flex-1 truncate font-mono text-sm text-fg selectable" title={value}>{value}</code>
    <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" aria-label={`Copy ${label}`} onClick={() => {
      void navigator.clipboard.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600); },
        () => useHelmStore.getState().notify("Clipboard is unavailable. Select the URL to copy it."));
    }}>{copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}{copied ? "Copied" : "Copy"}</button>
  </div>;
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-line bg-field px-3 py-2">
    <span className="text-2xs text-fg-3">{label}</span>
    <span className="truncate text-sm text-fg tnum">{children}</span>
  </div>;
}

const issueStatusTone: Record<IssueStatus, Tone> = { open: "warn", acknowledged: "info", resolved: "ok" };

export function IssuesList({ issues, onStatus }: { issues: IssueReport[]; onStatus?: (issue: IssueReport, status: IssueStatus) => void }) {
  if (!issues.length) return <EmptyState compact icon={Flag} title="No reports yet">Flag N+1 queries, slow tools, or script bugs from any run of a scripted app or Automation.</EmptyState>;
  return <ul className="flex flex-col">
    {issues.map((issue) => <li key={issue.id} className="flex items-start gap-3 border-b border-line px-4 py-2.5 last:border-0">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-fg" title={issue.title}>{issue.title}</p>
        <p className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-fg-3">
          <Pill>{issueKindLabel(issue.kind)}</Pill>
          <Pill tone={severityTone(issue.severity)}>{issue.severity}</Pill>
          {issue.macroId && <span className="font-mono">{issue.macroId}</span>}
          <span className="tnum">{formatDate(issue.createdAt)}</span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Pill tone={issue.syncedToHub ? "ok" : "quiet"} title={issue.syncedToHub ? "Delivered to Helm Hub" : "Waiting in this pod's queue"}>
          {issue.syncedToHub ? "On Hub" : "Queued"}</Pill>
        {onStatus ? <select aria-label={`Status of ${issue.title}`} className="field h-6 w-[118px] py-0 text-xs" value={issue.status}
          onChange={(e) => onStatus(issue, e.target.value as IssueStatus)}>
          <option value="open">Open</option><option value="acknowledged">Acknowledged</option><option value="resolved">Resolved</option>
        </select> : <Pill tone={issueStatusTone[issue.status]}>{issue.status}</Pill>}
      </div>
    </li>)}
  </ul>;
}

export type HubTemplateState = DaemonSystemOutput<"hub.template.get">;

const plural = (n: number, one: string, many: string) => `+${formatInt(n)} ${n === 1 ? one : many}`;

/** One-line summary of a template apply (`+3 sites · +12 dictation words · +2 agents`). */
export function templateApplySummary(result: HubTemplateApplyResult): string {
  const parts: [number, string, string][] = [
    [result.addedWebApps, "site", "sites"],
    [result.addedAgents, "agent", "agents"],
    [result.addedRoutingRules, "routing rule", "routing rules"],
    [result.addedMcpServers, "MCP server", "MCP servers"],
    [result.addedMemoryItems, "memory item", "memory items"],
    [result.addedDictionaryWords, "dictation word", "dictation words"],
    [result.addedSnippets, "snippet", "snippets"],
  ];
  return parts.filter(([n]) => n > 0).map(([n, one, many]) => plural(n, one, many)).join(" · ") || "Everything is already in place";
}

/** Headline counts shown for a template. */
export function templateCounts(template: HubMasterTemplate): { label: string; value: number }[] {
  return [
    { label: "Sites", value: template.webApps.length },
    { label: "Agents", value: template.agents.length },
    { label: "MCP servers", value: template.mcpServers.length },
    { label: "Memory items", value: template.memory.facts.length + template.memory.workingBlocks.length },
    { label: "Dictation words", value: template.dictation.dictionaryWords.length },
  ];
}

const checklistKindLabel: Record<string, string> = {
  web_app: "Site", secret: "Secret", harness: "Harness", mcp: "MCP", permission: "Permission", custom: "Step", macro: "Script", error: "Error",
};

/** Template MCP servers each teammate signs in to with OAuth 2.1 (HTTP + `oauth` not disabled). */
export function templateOAuthServerIds(template: HubMasterTemplate | null | undefined): Set<string> {
  return new Set((template?.mcpServers ?? []).filter((s) => s.transport === "http" && s.oauth && s.oauth.enabled !== false).map((s) => s.id));
}

function ChecklistRow({ item, draft, saving, onDraft, onSaveSecret, oauth }: {
  item: HubTemplateChecklistItem; draft: string; saving: boolean; onDraft: (value: string) => void; onSaveSecret: () => void;
  /** Present for a not-yet-done MCP item whose server uses OAuth sign-in. */
  oauth?: { signingIn: boolean; onSignIn: () => void };
}) {
  const isError = item.kind === "error";
  const needsSecret = item.kind === "secret" && !item.done && !!item.refId;
  return <li className="flex items-start gap-3 border-b border-line px-4 py-2.5 last:border-0" data-done={item.done ? "true" : "false"}>
    <span className={cx("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full", item.done ? "bg-ok text-primary-ink" : isError ? "text-bad" : "text-fg-3")}
      aria-label={item.done ? "Done" : isError ? "Failed" : "Pending"}>
      {item.done ? <Check size={10} strokeWidth={3} /> : isError ? <TriangleAlert size={13} /> : <Circle size={13} />}
    </span>
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
        <span className={cx("font-medium", item.done ? "text-fg-2" : "text-fg")}>{item.title}</span>
        <Pill tone={isError ? "bad" : item.done ? "ok" : "quiet"}>{checklistKindLabel[item.kind] ?? item.kind}</Pill>
      </p>
      {item.description && <p className="text-xs text-fg-3">{item.description}</p>}
      {item.detail && (item.kind === "harness" && !item.done
        ? <code className="w-fit max-w-full truncate rounded border border-line bg-field px-1.5 py-0.5 font-mono text-2xs text-fg-2 selectable" title={item.detail}>{item.detail}</code>
        : <p className={cx("text-2xs", isError ? "text-bad" : "text-fg-3")}>{item.detail}</p>)}
      {needsSecret && <form className="mt-0.5 flex max-w-md items-center gap-2" onSubmit={(e) => { e.preventDefault(); onSaveSecret(); }}>
        <input className="field h-7 flex-1 font-mono text-xs" type="password" name={`templateSecret-${item.refId}`} autoComplete="off" spellCheck={false}
          aria-label={`Value for secret:${item.refId}`} placeholder={`secret:${item.refId}`} value={draft} onChange={(e) => onDraft(e.target.value)} />
        <button type="submit" className="btn h-7 shrink-0 px-2.5 text-xs" disabled={saving || !draft.trim()}>
          {saving ? <Spinner size={11} /> : <KeyRound size={11} />} Save secret</button>
      </form>}
      {oauth && <button type="button" className="btn mt-0.5 h-7 w-fit px-2.5 text-xs" disabled={oauth.signingIn} aria-label={`Sign in to ${item.refId}`} onClick={oauth.onSignIn}>
        {oauth.signingIn ? <><Spinner size={11} /> Waiting for browser…</> : <><LogIn size={11} /> Sign in</>}</button>}
    </div>
  </li>;
}

/** Settings → Helm Hub → the org's Master Template with a live onboarding checklist and Apply / Sync. */
export function HubTemplatePanel({ api, initial, initialApply, connected = true }: {
  api: HubMacrosApi; initial?: HubTemplateState; initialApply?: HubTemplateApplyResult; connected?: boolean;
}) {
  const notify = useHelmStore((state) => state.notify);
  const [state, setState] = useState<HubTemplateState | undefined>(initial);
  const [lastApply, setLastApply] = useState<HubTemplateApplyResult | undefined>(initialApply);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingKey, setSavingKey] = useState<string>();
  const [error, setError] = useState("");
  const applying = useAction();
  const previewing = useAction();
  const refreshing = useAction();
  const oauthFlow = useMcpOAuthSignIn(api, {
    onDone: async (serverId, status) => {
      notify(status?.state === "authorized" ? `Signed in to ${serverId}` : status?.state === "error" ? `Sign-in failed: ${status.lastError ?? "unknown error"}` : "Sign-in timed out — try again");
      await load().catch((reason) => setError(errorText(reason)));
    },
    onError: (reason) => notify(errorText(reason)),
  });

  const load = useCallback(async (signal?: AbortSignal) => {
    const next = await api.hubTemplateGet(signal);
    if (signal?.aborted) return;
    setState(next);
    setError("");
  }, [api]);

  const preloaded = !!initial;
  useEffect(() => {
    if (preloaded || !connected) return;
    const controller = new AbortController();
    void load(controller.signal).catch((reason) => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [connected, load, preloaded]);

  async function apply(dryRun: boolean) {
    const { result } = await api.hubTemplateApply(dryRun);
    setLastApply(result);
    setState((prev) => prev && { ...prev, checklist: result.checklist, appliedVersion: result.dryRun ? prev.appliedVersion : result.appliedVersion });
    notify(dryRun ? `Template preview · ${templateApplySummary(result)}` : `Template v${result.appliedVersion} applied · ${templateApplySummary(result)}`);
  }

  async function saveSecret(key: string) {
    const value = drafts[key]?.trim();
    if (!value) return;
    setSavingKey(key);
    try {
      await api.secretsSet(key, value);
      setDrafts((prev) => ({ ...prev, [key]: "" }));
      notify(`Saved secret:${key} · stored write-only in this pod's secret store`);
      await load();
    } catch (reason) {
      notify(errorText(reason));
    } finally {
      setSavingKey(undefined);
    }
  }

  const template = state?.template ?? null;
  const oauthServers = useMemo(() => templateOAuthServerIds(template), [template]);
  const checklist = state?.checklist ?? [];
  const done = checklist.filter((item) => item.done).length;
  const outdated = !!template && state?.appliedVersion !== template.version;

  return <Panel title="Org Master Template & Onboarding Checklist" icon={LayoutTemplate} actions={<>
    <button type="button" className="btn h-7 px-2.5 text-xs" aria-label="Refresh template" disabled={refreshing.busy || !connected}
      onClick={() => void refreshing.run(() => load().catch((reason) => setError(errorText(reason))))}>
      {refreshing.busy ? <Spinner size={12} /> : <RefreshCw size={12} />}</button>
    {template && <button type="button" className="btn h-7 px-2.5 text-xs" disabled={previewing.busy || applying.busy} onClick={() => void previewing.run(() => apply(true))}>
      {previewing.busy ? <Spinner size={12} /> : <Eye size={12} />} Preview</button>}
    {template && <button type="button" className="btn btn-primary h-7 px-2.5 text-xs" disabled={applying.busy || previewing.busy} onClick={() => void applying.run(() => apply(false))}>
      {applying.busy ? <Spinner size={12} className="text-primary-ink" /> : <WandSparkles size={12} />} Apply / Sync Template</button>}
  </>}>
    {error || state?.error ? <p role="alert" className="p-4 text-xs text-bad selectable">{error || state?.error}</p>
      : !state ? <div className="grid h-20 place-items-center"><Spinner /></div>
      : !template ? <EmptyState compact icon={LayoutTemplate} title="No Master Template yet">
          Your Hub admin can publish one from the Hub dashboard → Master Template. It bundles sites, agents, MCP servers, shared memory and dictation words for every teammate.
        </EmptyState>
      : <div className="flex flex-col">
          <div className="flex flex-col gap-3 p-4">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-fg">{template.name}</span>
              <Pill tone="info">v{template.version}</Pill>
              {state.appliedVersion
                ? <Pill tone={outdated ? "warn" : "ok"}>{outdated ? `Applied v${state.appliedVersion} · update available` : "Applied"}</Pill>
                : <Pill tone="warn">Not applied yet</Pill>}
              {template.updatedAt && <span className="ml-auto text-2xs text-fg-3 tnum">Updated {formatDate(template.updatedAt)}</span>}
            </div>
            {template.description && <p className="text-sm text-fg-2">{template.description}</p>}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {templateCounts(template).map((count) => <Stat key={count.label} label={count.label}>{formatInt(count.value)}</Stat>)}
            </div>
            {lastApply && <p role="status" className="flex flex-wrap items-center gap-2 text-xs text-fg-2">
              <Pill tone={lastApply.dryRun ? "info" : "ok"}>{lastApply.dryRun ? "Preview" : `Applied v${lastApply.appliedVersion}`}</Pill>
              <span>{lastApply.dryRun ? "Would add " : ""}{templateApplySummary(lastApply)}</span>
              {lastApply.skippedExisting > 0 && <span className="text-fg-3">· {formatInt(lastApply.skippedExisting)} already present or customized</span>}
            </p>}
            <p className="text-2xs text-fg-3">Applying only adds what is missing. Anything you renamed, edited or removed stays the way you left it.</p>
          </div>
          <div className="flex items-center gap-2 border-t border-line px-4 py-2 text-xs text-fg-2">
            <ClipboardCheck size={13} className="text-fg-3" />
            <span className="font-medium text-fg">Onboarding Checklist</span>
            <span className="ml-auto tnum">{formatInt(done)} of {formatInt(checklist.length)} done</span>
          </div>
          {checklist.length
            ? <ul className="flex flex-col border-t border-line">
                {checklist.map((item) => <ChecklistRow key={item.id} item={item} draft={item.refId ? drafts[item.refId] ?? "" : ""}
                  saving={!!item.refId && savingKey === item.refId}
                  onDraft={(value) => item.refId && setDrafts((prev) => ({ ...prev, [item.refId as string]: value }))}
                  onSaveSecret={() => item.refId && void saveSecret(item.refId)}
                  oauth={item.kind === "mcp" && !item.done && item.refId && oauthServers.has(item.refId)
                    ? { signingIn: oauthFlow.busyId === item.refId, onSignIn: () => void oauthFlow.signIn(item.refId as string) } : undefined} />)}
              </ul>
            : <p className="border-t border-line px-4 py-3 text-xs text-fg-3">Nothing to set up — this template has no onboarding steps.</p>}
        </div>}
  </Panel>;
}

/** Settings → Helm Hub: connection, webhook URL, proxying, sync throttling, and issue reports. */
export function HubSettings({ initial, api: apiOverride }: {
  initial?: { status?: HubStatus; issues?: IssueReport[]; template?: HubTemplateState; templateApply?: HubTemplateApplyResult };
  api?: HubMacrosApi;
}) {
  const { callSystem, session, notify } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, session: state.session, notify: state.notify })));
  const api = useMemo(() => apiOverride ?? hubMacrosApi(callSystem), [apiOverride, callSystem]);
  const [status, setStatus] = useState<HubStatus | undefined>(initial?.status);
  const [issues, setIssues] = useState<IssueReport[] | undefined>(initial?.issues);
  const [draft, setDraft] = useState<HubDraft>(() => hubDraft(initial?.status));
  const [dirty, setDirtyState] = useState(false);
  const dirtyRef = useRef(false);
  const setDirty = (value: boolean) => { dirtyRef.current = value; setDirtyState(value); };
  const [revealKey, setRevealKey] = useState(false);
  const [test, setTest] = useState<TestResult>();
  const [reporting, setReporting] = useState(false);
  const [error, setError] = useState("");
  const save = useAction();
  const testing = useAction();
  const syncing = useAction();

  const load = useCallback(async (signal?: AbortSignal) => {
    const [nextStatus, nextIssues] = await Promise.all([
      api.hubStatus(signal),
      api.issuesList({ limit: 20 }, signal).then((result) => result.items).catch(() => [] as IssueReport[]),
    ]);
    if (signal?.aborted) return;
    setStatus(nextStatus);
    setIssues(nextIssues);
    setDraft((prev) => dirtyRef.current ? prev : hubDraft(nextStatus));
  }, [api]);

  const preloaded = !!initial;
  useEffect(() => {
    if (preloaded) return;
    const controller = new AbortController();
    void load(controller.signal).catch((reason) => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [load, preloaded, session]);

  const update = (patch: Partial<HubDraft>) => { setDraft((prev) => ({ ...prev, ...patch })); setDirty(true); };
  const badge = hubStatusBadge(status);
  const identity = test?.identity ?? status?.identity ?? null;
  const hubUrl = (() => { try { return normalizeHubUrl(draft.url); } catch { return ""; } })();
  const keySaved = !!status?.configured;

  async function saveChanges() {
    setError("");
    try {
      const next = await saveHubSettings(callSystem, hubPatch(draft), draft.apiKey);
      setStatus(next);
      setDraft(hubDraft(next));
      setDirty(false);
      notify(draft.apiKey.trim() ? "Helm Hub settings saved · API key stored in the secret store" : "Helm Hub settings saved");
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  async function testConnection() {
    setError("");
    setTest(undefined);
    try {
      const url = normalizeHubUrl(draft.url);
      if (!url) throw new Error("Enter your Helm Hub URL first.");
      // A newly typed key is stored (write-only) so the pod can test with it; settings stay untouched until Save.
      const apiKeyRef = draft.apiKey.trim() ? await storeHubApiKey(callSystem, draft.apiKey) : undefined;
      setTest(await api.hubTest({ config: { url, enabled: true, ...(apiKeyRef && { apiKeyRef }) } }));
    } catch (reason) {
      setTest({ ok: false, identity: null, error: errorText(reason) });
    }
  }

  async function syncNow() {
    const result = await api.hubSyncNow();
    setStatus(result.status);
    notify(`Synced with Helm Hub · ${formatInt(result.eventsProcessed)} ${result.eventsProcessed === 1 ? "event" : "events"} processed`);
  }

  async function changeIssueStatus(issue: IssueReport, next: IssueStatus) {
    try {
      const { issue: updated } = await api.issuesUpdateStatus(issue.id, next);
      setIssues((prev) => prev?.map((item) => item.id === updated.id ? updated : item));
    } catch (reason) {
      notify(errorText(reason));
    }
  }

  return <>
    <Panel title="Connection" icon={Cloud} actions={<Pill tone={badge.tone}>{badge.label}</Pill>}>
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm text-fg-2">Helm Hub is your team's optional server: shared identity, webhooks that wake your Automations, shared scripted apps and Automations, LLM / dictation proxying, and issue reports.</p>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="label">Hub URL
            <input className="field font-mono text-sm" name="hubUrl" value={draft.url} placeholder="https://hub.example.com" spellCheck={false} autoComplete="off"
              onChange={(e) => update({ url: e.target.value })} />
          </label>
          <label className="label">User API key
            <div className="relative">
              <input className="field pr-9 font-mono text-sm" name="hubApiKey" type={revealKey ? "text" : "password"} value={draft.apiKey} autoComplete="off" spellCheck={false}
                placeholder={keySaved ? "Saved · type to replace" : "hub_…"} onChange={(e) => update({ apiKey: e.target.value })} />
              <button type="button" className="icon-btn absolute top-1/2 right-0.5 size-7 -translate-y-1/2" tabIndex={-1}
                aria-label={revealKey ? "Hide API key" : "Show API key"} onClick={() => setRevealKey((value) => !value)}>
                {revealKey ? <EyeOff size={13} /> : <Eye size={13} />}</button>
            </div>
          </label>
        </div>
        <p className="-mt-2 flex items-center gap-1.5 text-2xs text-fg-3"><KeyRound size={11} />
          Stored in this pod's write-only secret store as <span className="font-mono text-fg-2">{HUB_API_KEY_SECRET}</span>; settings only keep the reference
          {status?.config.apiKeyRef && <span className="font-mono text-fg-2">({status.config.apiKeyRef})</span>}.</p>
        <Toggle name="hubEnabled" checked={draft.enabled} onChange={(enabled) => update({ enabled })} label="Enable Helm Hub"
          description="Sync identity and shared scripts, and poll queued webhook events for your Automations." />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn" disabled={testing.busy || !draft.url.trim()} onClick={() => void testing.run(testConnection)}>
            {testing.busy ? <Spinner size={12} /> : <PlugZap size={12} />} Test Connection</button>
          {test && (test.ok
            ? <span role="status" className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-fg-2">
                <Pill tone="ok"><Check size={10} /> {test.latencyMs !== undefined ? `${formatInt(test.latencyMs)} ms` : "OK"}</Pill>
                {test.identity && <IdentityLine identity={test.identity} />}
              </span>
            : <span role="alert" className="text-xs text-bad">{test.error ?? "Connection failed."}</span>)}
          <button type="button" className="btn btn-primary ml-auto" disabled={save.busy || !dirty} onClick={() => void save.run(saveChanges)}>
            {save.busy ? <Spinner size={12} className="text-primary-ink" /> : null} Save changes</button>
        </div>
        {status?.error && !test && <p className="text-xs text-bad selectable">{status.error}</p>}
        {error && <p role="alert" className="text-xs text-bad">{error}</p>}
        {status?.identity && !test && <p className="flex items-center gap-2 text-xs text-fg-3">Signed in as <IdentityLine identity={status.identity} /></p>}
      </div>
    </Panel>

    {(status?.connected || initial?.template) && <HubTemplatePanel api={api} connected={!!status?.connected}
      {...(initial?.template ? { initial: initial.template } : {})} {...(initial?.templateApply ? { initialApply: initial.templateApply } : {})} />}

    <Panel title="Universal Webhook URL" icon={Webhook}>
      <div className="flex flex-col gap-2.5 p-4">
        {identity?.webhookBaseUrl ? <>
          <CopyField value={identity.webhookBaseUrl} label="webhook URL" />
          <p className="text-xs text-fg-3">Append any path like <span className="font-mono text-fg-2">/noscrubs/scrubber.deactivated</span> to route events to your Automations. The path becomes the event topic (<span className="font-mono">noscrubs.scrubber.deactivated</span>) that webhook triggers match.</p>
        </> : <p className="text-sm text-fg-3">Connect to Helm Hub to get your personal webhook URL. Any service can POST to it to wake your Automations.</p>}
      </div>
    </Panel>

    <Panel title="API Proxy" icon={Route}>
      <div className="flex flex-col gap-4 p-4">
        <Toggle name="proxyLlm" checked={draft.proxyLlm} onChange={(proxyLlm) => update({ proxyLlm })} label="Proxy LLM requests through Hub"
          description="Use the team's central provider keys; usage is accounted per user on the Hub." />
        <Toggle name="proxyDictation" checked={draft.proxyDictation} onChange={(proxyDictation) => update({ proxyDictation })} label="Proxy Dictation requests through Hub"
          description="Send dictation audio to the Hub's transcription proxy instead of a local key." />
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
          <span>Allowed providers:</span>
          {identity?.allowedProviders.length ? identity.allowedProviders.map((provider) => <Pill key={provider} tone="info">{provider}</Pill>)
            : <span className="text-fg-2">{identity ? "None" : "—"}</span>}
          <span className="ml-auto">Monthly token limit: <span className="text-fg-2 tnum">{identity ? identity.monthlyTokenLimit ? formatInt(identity.monthlyTokenLimit) : "Unlimited" : "—"}</span></span>
        </div>
      </div>
    </Panel>

    <Panel title="Wake-Up Throttling & Git Sync" icon={GitBranch} actions={<>
      <button type="button" className="btn h-7 px-2.5 text-xs" disabled={!hubUrl} onClick={() => void openExternal(`${hubUrl}/dashboard`).catch((reason) => notify(errorText(reason)))}>
        <ArrowUpRight size={12} /> Open Hub Dashboard</button>
      <button type="button" className="btn h-7 px-2.5 text-xs" disabled={syncing.busy || !status?.configured} onClick={() => void syncing.run(syncNow)}>
        {syncing.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Sync Now</button>
    </>}>
      <div className="flex flex-col gap-4 p-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="label">Max events per batch
            <input className="field tnum" type="number" min={1} name="maxEventsPerBatch" value={draft.maxEventsPerBatch} onChange={(e) => update({ maxEventsPerBatch: e.target.value })} /></label>
          <label className="label">Max events per minute
            <input className="field tnum" type="number" min={1} name="maxEventsPerMinute" value={draft.maxEventsPerMinute} onChange={(e) => update({ maxEventsPerMinute: e.target.value })} /></label>
          <label className="label">Sync interval (seconds)
            <input className="field tnum" type="number" min={1} name="syncIntervalSec" value={draft.syncIntervalSec} onChange={(e) => update({ syncIntervalSec: e.target.value })} /></label>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Stat label="Last sync">{status?.lastSyncAt ? formatDate(status.lastSyncAt) : "Never"}</Stat>
          <Stat label="Last event poll">{status?.lastEventPollAt ? formatDate(status.lastEventPollAt) : "Never"}</Stat>
          <Stat label="Events processed">{formatInt(status?.queuedEventsProcessed ?? 0)}</Stat>
        </div>
        {identity && <p className="truncate text-2xs text-fg-3">Script repos · personal <span className="font-mono text-fg-2">{identity.gitUserRepoUrl || "—"}</span> · shared <span className="font-mono text-fg-2">{identity.gitOrgRepoUrl || "—"}</span></p>}
      </div>
    </Panel>

    <Panel title="Issues & Feedback" icon={Flag} actions={<button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setReporting(true)}><Plus size={12} /> Report Issue</button>}>
      {issues ? <IssuesList issues={issues} onStatus={(issue, next) => void changeIssueStatus(issue, next)} /> : <div className="grid h-20 place-items-center"><Spinner /></div>}
    </Panel>
    {dirty && <div className={cx("sticky bottom-0 -mx-1 flex items-center gap-2 rounded-lg border border-line-2 bg-raised px-3 py-2 shadow-pop animate-pop-in")}>
      <span className="flex-1 text-xs text-fg-2">Unsaved Helm Hub changes</span>
      <button type="button" className="btn btn-ghost h-7 text-xs" onClick={() => { setDraft(hubDraft(status)); setDirty(false); }}>Discard</button>
      <button type="button" className="btn btn-primary h-7 text-xs" disabled={save.busy} onClick={() => void save.run(saveChanges)}>Save changes</button>
    </div>}
    {reporting && <IssueReportModal api={api} context={{ draft: { kind: "helm_bug", severity: "medium" } }} onClose={() => setReporting(false)}
      onFiled={(issue) => setIssues((prev) => [issue, ...(prev ?? [])])} />}
  </>;
}
