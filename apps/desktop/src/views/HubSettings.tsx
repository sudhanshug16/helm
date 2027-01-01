import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight, Camera, Check, ChevronDown, Circle, ClipboardCheck, Cloud, Copy, Eye, EyeOff, Flag, FolderOpen, GitBranch, Globe, KeyRound, LayoutTemplate, LogIn, Plus, PlugZap, RefreshCw, Route,
  Server, ShieldCheck, TriangleAlert, Upload, WandSparkles,
} from "lucide-react";
import type {
  DaemonSystemOutput, HubAgentMode, HubCloudFolderStatus, HubCloudPod, HubCloudRegionInfo, HubConfigPatch, HubFleetSyncStatus, HubIdentity, HubMasterTemplate, HubStatus, HubTemplateApplyResult, HubTemplateChecklistItem, HubTemplateExportInclude,
  HubTemplateExportResult, IssueReport, IssueStatus,
} from "@helm/protocol";
import { templateCommands } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { HubAccountPanel, type HubAccount } from "../components/HubAccountPanel";
import { CommandList, companyItems, JoinHubPanel } from "../components/HubJoin";
import { IssueReportModal } from "../components/IssueReportModal";
import { useMcpOAuthSignIn } from "../components/McpOAuth";
import { cx, EmptyState, openInHelm, Panel, Pill, Spinner, Toggle, useAction, useCopy, type Tone } from "../components/ui";
import { openAppCloudFolder } from "../lib/helm-app";
import { hubAutomationsApi, type HubAutomationsApi } from "../lib/helm-client";
import { HUB_API_KEY_SECRET, normalizeHubUrl } from "../lib/hub";
import { formatDate, formatInt, issueKindLabel, severityTone } from "../lib/automations";
import { errorText, useHelmStore } from "../store/useHelmStore";

export interface HubDraft {
  url: string;
  apiKey: string;
  enabled: boolean;
  agentMode: HubAgentMode;
  proxyDictation: boolean;
  syncData?: boolean;
  cloudFolderEnabled?: boolean;
  preferredRegion?: string;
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
    agentMode: config?.agentMode ?? "own_first",
    proxyDictation: config?.proxyDictation ?? false,
    syncData: config?.syncData ?? true,
    cloudFolderEnabled: config?.cloudFolderEnabled ?? true,
    preferredRegion: config?.preferredRegion ?? "",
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

const AGENT_MODES: { value: HubAgentMode; label: string; hint: string }[] = [
  { value: "own_first", label: "Its own logins, then the Hub", hint: "The Hub's accounts are used where this computer is not signed in." },
  { value: "hub_first", label: "The Hub, then its own logins", hint: "This computer's logins are used when the Hub cannot help." },
  { value: "never", label: "Only its own logins", hint: "The Hub's accounts are never used here." },
];

/** Draft → `hub.configure` patch (validated; the raw key is handled separately). */
export function hubPatch(draft: HubDraft): HubConfigPatch {
  return {
    url: normalizeHubUrl(draft.url),
    enabled: draft.enabled,
    agentMode: draft.agentMode,
    proxyDictation: draft.proxyDictation,
    ...(draft.syncData !== undefined ? { syncData: draft.syncData } : {}),
    ...(draft.cloudFolderEnabled !== undefined ? { cloudFolderEnabled: draft.cloudFolderEnabled } : {}),
    ...(draft.preferredRegion !== undefined ? { preferredRegion: draft.preferredRegion.trim() ? draft.preferredRegion.trim() : null } : {}),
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
  const { copied, copy } = useCopy();
  return <div className="flex min-w-0 items-center gap-2 rounded-lg border border-line bg-field py-1 pr-1 pl-3">
    <code className="min-w-0 flex-1 truncate font-mono text-sm text-fg selectable" title={value}>{value}</code>
    <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" aria-label={`Copy ${label}`} onClick={() => copy(value)}>
      {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}{copied ? "Copied" : "Copy"}</button>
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
          {issue.automationId && <span className="font-mono">{issue.automationId}</span>}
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

/** One-line summary of a template apply (`+3 sites · +12 dictation words · +2 routing rules`). */
export function templateApplySummary(result: HubTemplateApplyResult): string {
  const parts: [number, string, string][] = [
    [result.addedWebApps, "site", "sites"],
    [result.addedRoutingRules, "routing rule", "routing rules"],
    [result.addedMcpServers, "MCP server", "MCP servers"],
    [result.addedMemoryItems, "memory item", "memory items"],
    [result.addedHabits, "habit", "habits"],
    [result.addedDictionaryWords, "dictation word", "dictation words"],
    [result.addedSnippets, "snippet", "snippets"],
  ];
  return parts.filter(([n]) => n > 0).map(([n, one, many]) => plural(n, one, many)).join(" · ") || "Everything is already in place";
}

/** Headline counts shown for a template. */
export function templateCounts(template: HubMasterTemplate): { label: string; value: number }[] {
  return [
    { label: "Sites", value: template.webApps.length },
    { label: "Routing rules", value: template.routingRules.length },
    { label: "MCP servers", value: template.mcpServers.length },
    { label: "Memory items", value: template.memory.facts.length + template.memory.workingBlocks.length },
    { label: "Dictation words", value: template.dictation.dictionaryWords.length },
  ];
}

const checklistKindLabel: Record<string, string> = {
  web_app: "Site", secret: "Secret", harness: "Harness", mcp: "MCP", permission: "Permission", custom: "Step", automation: "Script", error: "Error",
  agents: "AI", habits: "Habits", container: "Container",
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

/** Settings → Helm Hub → what the company set up, and what is left for the person to do. */
export function HubTemplatePanel({ api, status, initial, initialApply, connected = true }: {
  api: HubAutomationsApi; status?: HubStatus; initial?: HubTemplateState; initialApply?: HubTemplateApplyResult; connected?: boolean;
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
    const { result } = await api.hubTemplateApply({ dryRun, agreed: commands.map(({ command }) => command) }).catch(async (reason) => {
      // It may have changed since it was shown here.
      await load().catch(() => undefined);
      throw reason;
    });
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
  // What is left to do comes first.
  const checklist = [...state ? companyItems({ ...state, status }) : [], ...state?.checklist ?? []].sort((a, b) => Number(a.done) - Number(b.done));
  const done = checklist.filter((item) => item.done).length;
  const commands = templateCommands(template);
  const outdated = !!template && state?.appliedVersion !== template.version;

  return <Panel title="Set up by your company" icon={LayoutTemplate} actions={<>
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
      : !template && !checklist.length ? <EmptyState compact icon={LayoutTemplate} title="Nothing here yet">
          A Hub admin can add sites, connectors, habits and skills for everyone in the Hub dashboard, under Master Template.
        </EmptyState>
      : <div className="flex flex-col">
          {template && <div className="flex flex-col gap-3 p-4">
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
            {commands.length > 0 && <div className="flex flex-col gap-1.5 text-xs text-fg-2"><p>Tools in it run these commands on this computer:</p><CommandList commands={commands} /></div>}
            {lastApply && <p role="status" className="flex flex-wrap items-center gap-2 text-xs text-fg-2">
              <Pill tone={lastApply.dryRun ? "info" : "ok"}>{lastApply.dryRun ? "Preview" : `Applied v${lastApply.appliedVersion}`}</Pill>
              <span>{lastApply.dryRun ? "Would add " : ""}{templateApplySummary(lastApply)}</span>
              {lastApply.skippedExisting > 0 && <span className="text-fg-3">· {formatInt(lastApply.skippedExisting)} already present or customized</span>}
            </p>}
            <p className="text-2xs text-fg-3">Applying only adds what is missing. Anything you renamed, edited or removed stays the way you left it.</p>
          </div>}
          <div className="flex items-center gap-2 border-t border-line px-4 py-2 text-xs text-fg-2">
            <ClipboardCheck size={13} className="text-fg-3" />
            <span className="font-medium text-fg">Your list</span>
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
            : <p className="border-t border-line px-4 py-3 text-xs text-fg-3">Nothing left for you to do.</p>}
        </div>}
  </Panel>;
}

/* ------------------------------------------------------------------------ */
/* Populate the Master Template from this pod                                */
/* ------------------------------------------------------------------------ */

export type SnapshotSection = "webApps" | "routingRules" | "mcpServers" | "memory" | "dictation" | "proxy";
export type SnapshotSelection = Record<SnapshotSection, boolean>;

/** The checkboxes of "Populate from this pod", with how each one counts items in an export. */
export const SNAPSHOT_SECTIONS: { key: SnapshotSection; label: string; count: (c: Record<string, number>, t: HubMasterTemplate) => string }[] = [
  { key: "webApps", label: "Web apps", count: (c) => formatInt(c.webApps ?? 0) },
  { key: "routingRules", label: "Routing rules", count: (c) => formatInt(c.routingRules ?? 0) },
  { key: "mcpServers", label: "MCP servers", count: (c) => formatInt(c.mcpServers ?? 0) },
  { key: "memory", label: "Memory", count: (c) => formatInt((c.memoryFacts ?? 0) + (c.workingBlocks ?? 0)) },
  { key: "dictation", label: "Dictation & dictionary", count: (c) => formatInt((c.dictionaryWords ?? 0) + (c.snippets ?? 0)) },
  {
    key: "proxy", label: "Dictation via Hub",
    count: (_c, t) => t.dictation.proxyViaHub ? "On" : "Off",
  },
];

export const ALL_SNAPSHOT_SECTIONS: SnapshotSelection = { webApps: true, routingRules: true, mcpServers: true, memory: true, dictation: true, proxy: true };

/** Checkbox selection → `hub.template.export` include flags (onboarding steps follow what is exported). */
export function snapshotInclude(selection: SnapshotSelection): HubTemplateExportInclude {
  return {
    webApps: selection.webApps, routingRules: selection.routingRules, mcpServers: selection.mcpServers,
    memory: selection.memory, dictation: selection.dictation, proxyDictation: selection.proxy, onboardingSteps: true,
  };
}

/** `1.2.3` → `1.2.4` (anything else is returned unchanged). */
export function bumpTemplateVersion(version: string | undefined): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version?.trim() ?? "");
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : version?.trim() || "1.0.0";
}

/**
 * What "Publish to Hub" sends when the Hub already has a template: the selected sections come from
 * this pod's snapshot; everything else (unselected sections, recommended harnesses, pinned shared
 * scripts, hand-written onboarding steps) is kept from the Hub's current template.
 */
export function mergeSnapshotIntoTemplate(existing: HubMasterTemplate | null | undefined, snapshot: HubMasterTemplate, selection: SnapshotSelection): HubMasterTemplate {
  if (!existing) return snapshot;
  const { updatedAt: _stamped, ...base } = existing;
  const out: HubMasterTemplate = { ...base, name: snapshot.name, version: snapshot.version, ...(snapshot.description ? { description: snapshot.description } : {}) };
  if (selection.webApps) out.webApps = snapshot.webApps;
  if (selection.routingRules) out.routingRules = snapshot.routingRules;
  if (selection.mcpServers) out.mcpServers = snapshot.mcpServers;
  if (selection.memory) out.memory = snapshot.memory;
  if (selection.dictation || selection.proxy) {
    const { proxyViaHub: existingProxy, ...existingDictation } = existing.dictation;
    const { proxyViaHub: snapshotProxy, ...snapshotDictation } = snapshot.dictation;
    const proxyViaHub = selection.proxy ? snapshotProxy : existingProxy;
    out.dictation = { ...(selection.dictation ? snapshotDictation : existingDictation), ...(proxyViaHub !== undefined ? { proxyViaHub } : {}) };
  }
  const generated = new Set(snapshot.onboardingSteps.map((step) => step.id));
  out.onboardingSteps = [...existing.onboardingSteps.filter((step) => !generated.has(step.id)), ...snapshot.onboardingSteps];
  return out;
}

export interface SnapshotPanelInitial {
  open?: boolean;
  full?: HubTemplateExportResult;
  existing?: HubMasterTemplate | null;
  selection?: SnapshotSelection;
  confirming?: boolean;
}

/**
 * Settings → Helm Hub → "Populate from this pod": snapshot this pod's apps, routing rules, MCP
 * servers (credentials stripped), memory and dictation into a Master Template, then copy it or (Hub
 * admins) publish it and fine-tune it in the Hub's schema-driven form.
 */
export function HubTemplateSnapshotPanel({ api, hubUrl, isAdmin, connected, initial, onPublished }: {
  api: HubAutomationsApi; hubUrl: string; isAdmin: boolean; connected: boolean; initial?: SnapshotPanelInitial; onPublished?: (template: HubMasterTemplate) => void;
}) {
  const notify = useHelmStore((state) => state.notify);
  const [open, setOpen] = useState(!!initial?.open);
  const [full, setFull] = useState<HubTemplateExportResult | undefined>(initial?.full);
  const [existing, setExisting] = useState<HubMasterTemplate | null | undefined>(initial?.existing);
  const [selection, setSelection] = useState<SnapshotSelection>(initial?.selection ?? ALL_SNAPSHOT_SECTIONS);
  const [name, setName] = useState(() => initial?.existing?.name ?? initial?.full?.template.name ?? "Workspace Template");
  const [version, setVersion] = useState(() => initial?.existing ? bumpTemplateVersion(initial.existing.version) : initial?.full?.template.version ?? "1.0.0");
  const [confirming, setConfirming] = useState(!!initial?.confirming);
  const [error, setError] = useState("");
  const loading = useAction();
  const copying = useAction();
  const publishing = useAction();

  const load = useCallback(async () => {
    setError("");
    const [snapshot, hub] = await Promise.all([
      api.hubTemplateExport({}),
      connected ? api.hubTemplateGet().then((state) => state.template).catch(() => null) : Promise.resolve(null),
    ]);
    setFull(snapshot);
    setExisting(hub);
    setName(hub?.name ?? snapshot.template.name);
    setVersion(hub ? bumpTemplateVersion(hub.version) : snapshot.template.version);
  }, [api, connected]);

  function toggleOpen() {
    const next = !open;
    setOpen(next);
    if (next && !full) void loading.run(() => load().catch((reason) => setError(errorText(reason))));
  }

  const exportInput = () => ({ include: snapshotInclude(selection), name: name.trim() || "Workspace Template", version: version.trim() || "1.0.0" });
  const nothingSelected = !Object.values(selection).some(Boolean);

  async function copyJson() {
    try {
      const { template } = await api.hubTemplateExport(exportInput());
      await navigator.clipboard.writeText(JSON.stringify(template, null, 2));
      notify("Template JSON copied · paste it into Hub → Master Template → Raw JSON");
    } catch (reason) {
      notify(errorText(reason));
    }
  }

  async function publish(confirmed: boolean) {
    setError("");
    try {
      const current = confirmed ? existing : connected ? await api.hubTemplateGet().then((state) => state.template) : null;
      if (!confirmed && current) {
        setExisting(current);
        setConfirming(true);
        return;
      }
      const { template } = await api.hubTemplateExport(exportInput());
      const { template: saved } = await api.hubTemplatePublish(mergeSnapshotIntoTemplate(current, template, selection));
      setConfirming(false);
      setExisting(saved);
      setVersion(bumpTemplateVersion(saved.version));
      notify(`Published ${saved.name} v${saved.version} to Helm Hub`);
      onPublished?.(saved);
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  const counts = full?.counts ?? {};
  const redacted = full?.redactedSecrets ?? 0;
  const secretPrompts = counts.requiredSecrets ?? 0;

  return <Panel title="Populate Template from this Pod" icon={Camera} actions={
    <button type="button" className="btn h-7 px-2.5 text-xs" aria-expanded={open} onClick={toggleOpen}>
      {loading.busy ? <Spinner size={12} /> : <ChevronDown size={12} className={cx("transition-transform", open && "rotate-180")} />} {open ? "Hide" : "Snapshot this pod"}</button>}>
    {!open ? <p className="p-4 text-xs text-fg-3">
      Already set this pod up the way the team should work? Snapshot its sites, routing rules, MCP servers, memory and dictation into a Master Template — credentials are never copied.
    </p>
    : !full ? (error ? <p role="alert" className="p-4 text-xs text-bad selectable">{error}</p> : <div className="grid h-20 place-items-center"><Spinner /></div>)
    : <div className="flex flex-col gap-4 p-4">
        <fieldset className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          <legend className="mb-1.5 text-xs font-medium text-fg-2">Include</legend>
          {SNAPSHOT_SECTIONS.map((section) => <label key={section.key}
            className="flex min-w-0 cursor-default items-center gap-2 rounded-lg border border-line bg-field px-3 py-2 text-sm">
            <input type="checkbox" name={`snapshot-${section.key}`} className="size-3.5 accent-[var(--c-fg-2)]" checked={selection[section.key]}
              onChange={(e) => { const checked = e.target.checked; setSelection((prev) => ({ ...prev, [section.key]: checked })); }} />
            <span className="min-w-0 flex-1 truncate text-fg">{section.label}</span>
            <span className="text-2xs text-fg-3 tnum">{section.count(counts, full.template)}</span>
          </label>)}
        </fieldset>
        {(secretPrompts > 0 || redacted > 0) && <p className="flex items-start gap-2 rounded-lg border border-line bg-field px-3 py-2 text-xs text-fg-2">
          <ShieldCheck size={13} className="mt-0.5 shrink-0 text-ok" />
          <span>{redacted > 0 ? `${formatInt(redacted)} ${redacted === 1 ? "credential" : "credentials"} stripped → per-user prompts. ` : ""}
            MCP credentials are exported only as {formatInt(secretPrompts)} per-teammate {secretPrompts === 1 ? "secret prompt" : "secret prompts"} (requiredSecrets) — no values leave this pod.</span>
        </p>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_140px]">
          <label className="label">Template name
            <input className="field text-sm" name="snapshotName" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>
          <label className="label">Version
            <input className="field font-mono text-sm" name="snapshotVersion" value={version} maxLength={40} onChange={(e) => setVersion(e.target.value)} /></label>
        </div>
        {confirming && existing && <div role="alertdialog" aria-label="Replace Hub template" className="flex flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-fg-2">
          <TriangleAlert size={13} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1">The Hub already has <span className="font-medium text-fg">{existing.name} v{existing.version}</span>. Publishing replaces the selected sections; harnesses, pinned scripts, other sections and hand-written onboarding steps are kept.</span>
          <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" onClick={() => setConfirming(false)}>Cancel</button>
          <button type="button" className="btn btn-primary h-7 px-2.5 text-xs" disabled={publishing.busy} onClick={() => void publishing.run(() => publish(true))}>
            {publishing.busy ? <Spinner size={12} className="text-primary-ink" /> : <Upload size={12} />} Replace on Hub</button>
        </div>}
        {error && <p role="alert" className="text-xs text-bad selectable">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn" disabled={copying.busy || nothingSelected} onClick={() => void copying.run(copyJson)}>
            {copying.busy ? <Spinner size={12} /> : <Copy size={12} />} Copy Template JSON</button>
          {isAdmin && <button type="button" className="btn btn-primary" disabled={publishing.busy || nothingSelected || !connected || confirming}
            onClick={() => void publishing.run(() => publish(false))}>
            {publishing.busy && !confirming ? <Spinner size={12} className="text-primary-ink" /> : <Upload size={12} />} Publish to Hub</button>}
          <button type="button" className="btn ml-auto" disabled={!hubUrl}
            onClick={() => void openInHelm(`${hubUrl}/dashboard#template`).catch((reason) => notify(errorText(reason)))}>
            <ArrowUpRight size={12} /> Edit in Hub Form</button>
        </div>
        {!isAdmin && <p className="text-2xs text-fg-3">Only Hub admins can publish. Copy the JSON and send it to an admin, or paste it into the Hub dashboard if you are one.</p>}
      </div>}
  </Panel>;
}

/** What keeps the Cloud folder from syncing, and what the owner can answer. */
export function CloudFolderProblems({ status, busy, onAnswer }: {
  status: HubCloudFolderStatus;
  busy: boolean;
  onAnswer: (answer: { confirmDeletes?: number; restoreMissing?: boolean }) => void;
}) {
  const { decision, problems, problemCount } = status;
  return <>
    {status.lastError && <p className="text-xs text-bad selectable">{status.lastError}</p>}
    {decision && <div className="flex flex-wrap gap-2">
      <button type="button" className="btn h-7 px-2.5 text-xs" disabled={busy} onClick={() => onAnswer({ restoreMissing: true })}>
        {decision.kind === "folder" ? "Set up the folder again" : "Bring them back"}
      </button>
      {decision.kind === "deletes" && <button type="button" className="btn btn-danger h-7 px-2.5 text-xs" disabled={busy} onClick={() => onAnswer({ confirmDeletes: decision.count })}>
        Delete {formatInt(decision.count)} files everywhere
      </button>}
    </div>}
    {problemCount > 0 && <details className="text-xs text-fg-2">
      <summary className="cursor-pointer">{formatInt(problemCount)} {problemCount === 1 ? "file is" : "files are"} not synced</summary>
      <ul className="mt-1 flex max-h-48 flex-col gap-1 overflow-y-auto">
        {problems.map(({ path, message }) => <li key={path} className="selectable"><span className="font-mono text-fg">{path}</span> <span className="text-fg-3">{message}</span></li>)}
        {problemCount > problems.length && <li className="text-fg-3">and {formatInt(problemCount - problems.length)} more</li>}
      </ul>
    </details>}
  </>;
}

/** Settings → Helm Hub: connection, proxying, sync throttling, and issue reports. */
export function HubSettings({ initial, api: apiOverride }: {
  initial?: { status?: HubStatus; issues?: IssueReport[]; template?: HubTemplateState; templateApply?: HubTemplateApplyResult; snapshot?: SnapshotPanelInitial; account?: HubAccount };
  api?: HubAutomationsApi;
}) {
  const { callSystem, session, notify } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, session: state.session, notify: state.notify })));
  const api = useMemo(() => apiOverride ?? hubAutomationsApi(callSystem), [apiOverride, callSystem]);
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
  const [cloudPod, setCloudPod] = useState<HubCloudPod | null>(null);
  const [cloudRegions, setCloudRegions] = useState<HubCloudRegionInfo[]>([]);
  const [filesStatus, setFilesStatus] = useState<HubCloudFolderStatus | null>(null);
  const [fleetSync, setFleetSync] = useState<HubFleetSyncStatus | null>(null);
  const save = useAction();
  const testing = useAction();
  const syncing = useAction();
  const cloudAct = useAction();
  const filesSyncAct = useAction();
  /** Bumped after "Publish to Hub" so the template panel reloads. */
  const [templateRev, setTemplateRev] = useState(0);

  const loadCloudAndFiles = useCallback(async () => {
    const [cloudRes, fStatus, fFleet] = await Promise.all([
      callSystem("hub.cloud.status", {}).catch(() => null),
      callSystem("hub.files.status", {}).catch(() => null),
      callSystem("hub.sync.fleetStatus", {}).catch(() => null),
    ]);
    if (cloudRes) {
      setCloudPod(cloudRes.pod);
      setCloudRegions(cloudRes.regions);
    }
    if (fStatus) setFilesStatus(fStatus);
    if (fFleet) setFleetSync(fFleet);
  }, [callSystem]);

  const load = useCallback(async (signal?: AbortSignal) => {
    const [nextStatus, nextIssues] = await Promise.all([
      api.hubStatus(signal),
      api.issuesList({ limit: 20 }, signal).then((result) => result.items).catch((reason): IssueReport[] => {
        if (!signal?.aborted) setError(errorText(reason));
        return [];
      }),
    ]);
    if (signal?.aborted) return;
    setStatus(nextStatus);
    setIssues(nextIssues);
    setDraft((prev) => dirtyRef.current ? prev : hubDraft(nextStatus));
    void loadCloudAndFiles();
  }, [api, loadCloudAndFiles]);

  const preloaded = !!initial;
  useEffect(() => {
    if (preloaded) {
      void loadCloudAndFiles();
      return;
    }
    const controller = new AbortController();
    void load(controller.signal).catch((reason) => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [load, loadCloudAndFiles, preloaded, session]);

  const update = (patch: Partial<HubDraft>) => { setDraft((prev) => ({ ...prev, ...patch })); setDirty(true); };
  const badge = hubStatusBadge(status);
  const identity = test?.identity ?? status?.identity ?? null;
  const hubUrl = (() => { try { return normalizeHubUrl(draft.url); } catch { return ""; } })();
  // The saved key belongs to the saved address. Another one needs its own.
  const keySaved = !!status?.configured && hubUrl === status.url;

  async function saveChanges() {
    setError("");
    try {
      const next = await api.hubConfigure(hubPatch(draft), draft.apiKey.trim());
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
      const apiKey = draft.apiKey.trim();
      setTest(await api.hubTest({ config: { url, enabled: true }, ...(apiKey && { apiKey }) }));
    } catch (reason) {
      setTest({ ok: false, identity: null, error: errorText(reason) });
    }
  }

  async function syncNow() {
    const result = await api.hubSyncNow();
    setStatus(result.status);
    notify(`Synced with Helm Hub · ${formatInt(result.eventsProcessed)} ${result.eventsProcessed === 1 ? "event" : "events"} processed`);
    void loadCloudAndFiles();
  }

  async function ensureCloudPod() {
    try {
      const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } })();
      const res = await callSystem("hub.cloud.ensure", {
        ...(draft.preferredRegion?.trim() ? { region: draft.preferredRegion.trim() } : {}),
        ...(tz ? { timezone: tz } : {}),
      });
      setCloudPod(res.pod);
      notify(res.provisioned ? `Cloud Pod provisioned in ${res.pod.region}` : `Cloud Pod running in ${res.pod.region}`);
    } catch (reason) {
      notify(errorText(reason));
    }
  }

  async function restartCloudPod() {
    try {
      const res = await callSystem("hub.cloud.restart", {});
      setCloudPod(res.pod);
      notify(`Cloud Pod restarted (${res.pod.region})`);
    } catch (reason) {
      notify(errorText(reason));
    }
  }

  async function syncFilesNow(answer: { confirmDeletes?: number; restoreMissing?: boolean } = {}) {
    try {
      const res = await callSystem("hub.files.syncNow", answer);
      setFilesStatus(res.status);
      notify(res.status.lastError ?? `Synced · ↑${res.files.uploaded} ↓${res.files.downloaded} files · ↑${res.opLog.pushed} ↓${res.opLog.pulled} ops`);
    } catch (reason) {
      notify(errorText(reason));
      void loadCloudAndFiles();
    }
  }

  async function openLocalCloudFolder() {
    try { await openAppCloudFolder(); } catch (reason) { notify(errorText(reason)); }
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
    <JoinHubPanel api={api} status={status} onJoined={(next) => { setStatus(next); setDraft(hubDraft(next)); setDirty(false); setTest(undefined); setTemplateRev((n) => n + 1); void loadCloudAndFiles(); }} />
    {(status?.connected || initial?.template) && <HubTemplatePanel key={templateRev} api={api} status={status} connected={!!status?.connected}
      {...(initial?.template && templateRev === 0 ? { initial: initial.template } : {})} {...(initial?.templateApply && templateRev === 0 ? { initialApply: initial.templateApply } : {})} />}
    {status?.connected && <HubAccountPanel key={status.identity?.userId} api={api} {...(initial?.account && { initial: initial.account })} />}

    <Panel title="Connection" icon={Cloud} actions={<Pill tone={badge.tone}>{badge.label}</Pill>}>
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm text-fg-2">Helm Hub is your team's optional server: shared identity, webhooks that wake your Automations, shared scripted apps and Automations, LLM / dictation proxying, and issue reports.</p>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="label">Hub URL
            <input className="field font-mono text-sm" name="hubUrl" value={draft.url} placeholder="https://hub.example.com" spellCheck={false} autoComplete="off"
              onChange={(e) => update({ url: e.target.value })} />
          </label>
          <label className="label">API key of this device
            <div className="relative">
              <input className="field pr-9 font-mono text-sm" name="hubApiKey" type={revealKey ? "text" : "password"} value={draft.apiKey} autoComplete="off" spellCheck={false}
                placeholder={keySaved ? "Saved · type to replace" : "hk_…"} onChange={(e) => update({ apiKey: e.target.value })} />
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

    {(status?.configured || initial?.snapshot) && <HubTemplateSnapshotPanel api={api} hubUrl={hubUrl} isAdmin={identity?.role === "admin"} connected={!!status?.connected}
      {...(initial?.snapshot ? { initial: initial.snapshot } : {})} onPublished={() => setTemplateRev((n) => n + 1)} />}

    <Panel title="Cloud Pod & Synced Folder" icon={Server} actions={cloudPod
      ? <Pill tone={cloudPod.status === "running" ? "ok" : cloudPod.status === "error" ? "bad" : "warn"}>{cloudPod.status} · {cloudPod.region}</Pill>
      : <Pill tone="quiet">Not provisioned</Pill>}>
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm text-fg-2">
          Your always-on AWS Cloud Pod keeps chats, tasks, encrypted secrets, attachments, and your local <span className="font-mono text-fg">~/Helm/Cloud</span> folder in sync through Helm Hub — so Helm works from your phone even when your laptop is closed.
        </p>

        <div className="flex flex-col gap-3 rounded-lg border border-line bg-field/40 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Globe size={13} className="text-fg-3" />
            <span className="text-xs font-medium text-fg">AWS Cloud Pod Region</span>
            <select
              aria-label="Preferred AWS region"
              className="field ml-auto h-7 w-52 py-0 text-xs"
              value={draft.preferredRegion ?? ""}
              onChange={(e) => update({ preferredRegion: e.target.value })}
            >
              <option value="">Auto (nearest to me)</option>
              {cloudRegions.map((r) => (
                <option key={r.region} value={r.region}>{r.label} ({r.region} · {r.availableSlots} free)</option>
              ))}
            </select>
          </div>

          {cloudPod ? <>
            <CopyField value={cloudPod.proxyUrl} label="Cloud Pod URL for Mobile" />
            <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
              <span>Container <span className="font-mono text-fg-2">{cloudPod.containerName}</span></span>
              <button type="button" className="btn ml-auto h-7 px-2.5 text-xs" disabled={cloudAct.busy} onClick={() => void cloudAct.run(restartCloudPod)}>
                {cloudAct.busy ? <Spinner size={11} /> : <RefreshCw size={11} />} Restart Cloud Pod
              </button>
            </div>
            {cloudPod.lastError && <p className="text-xs text-bad selectable">{cloudPod.lastError}</p>}
          </> : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-fg-3">
                {cloudRegions.length > 0
                  ? `${cloudRegions.length} regional host${cloudRegions.length === 1 ? "" : "s"} available — auto-selects nearest region.`
                  : "Register a regional AWS EC2 host in Hub Dashboard → Cloud Pods to enable auto-provisioning."}
              </span>
              <button type="button" className="btn btn-primary h-7 px-2.5 text-xs" disabled={cloudAct.busy || !status?.configured} onClick={() => void cloudAct.run(ensureCloudPod)}>
                {cloudAct.busy ? <Spinner size={11} className="text-primary-ink" /> : <Server size={11} />} Provision Cloud Pod
              </button>
            </div>
          )}
        </div>

        <Toggle name="syncData" checked={draft.syncData ?? true} onChange={(syncData) => update({ syncData })} label="Sync data & secrets via Hub"
          description="Replicates chats, tasks, secrets, and chat attachments through Hub so devices stay in sync without Tailscale. Whoever runs the Hub's server can read them." />
        <Toggle name="cloudFolderEnabled" checked={draft.cloudFolderEnabled ?? true} onChange={(cloudFolderEnabled) => update({ cloudFolderEnabled })} label="Auto-sync local Cloud folder"
          description="Mirrors your Cloud Pod /workspace into your local synced folder (Finder / Windows Explorer / Linux file manager)." />

        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-field px-3 py-2">
          <FolderOpen size={14} className="shrink-0 text-fg-3" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-xs text-fg selectable" title={filesStatus?.folderPath ?? "~/Helm/Cloud"}>{filesStatus?.folderPath ?? "~/Helm/Cloud"}</p>
            <p className="text-2xs text-fg-3">
              {filesStatus ? `${formatInt(filesStatus.fileCount)} files · ${formatInt(filesStatus.attachmentCount)} attachments · ${filesStatus.lastSyncedAt ? `synced ${formatDate(filesStatus.lastSyncedAt)}` : "not synced yet"}` : "Ready to sync"}
            </p>
          </div>
          <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => void openLocalCloudFolder()}>
            <FolderOpen size={12} /> Open folder
          </button>
          <button type="button" className="btn h-7 px-2.5 text-xs" disabled={filesSyncAct.busy || !status?.configured} onClick={() => void filesSyncAct.run(() => syncFilesNow())}>
            {filesSyncAct.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Sync now
          </button>
        </div>
        {fleetSync && (
          <div className="flex flex-col gap-2 rounded-lg border border-line bg-field/40 px-3 py-2 text-xs">
            <div className="flex items-center justify-between gap-2 text-fg-2">
              <span>Cloud storage ({fleetSync.storageBackend === "s3" ? "S3" : "Hub"})</span>
              <span className="font-mono tnum">
                {fleetSync.usedBytes >= 1024 ** 3
                  ? `${(fleetSync.usedBytes / 1024 ** 3).toFixed(2)} GB`
                  : `${(fleetSync.usedBytes / 1024 ** 2).toFixed(1)} MB`}
                {" / "}
                {(fleetSync.quotaBytes / 1024 ** 3).toFixed(0)} GB
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
              <div
                className="h-full rounded-full bg-info transition-all"
                style={{ width: `${Math.min(100, Math.max(0, (fleetSync.usedBytes / Math.max(1, fleetSync.quotaBytes)) * 100))}%` }}
              />
            </div>
            {fleetSync.activeTransfers.length > 0 && (
              <div className="flex flex-col gap-1 pt-1 text-2xs text-fg-3">
                {fleetSync.activeTransfers.map((t) => {
                  const pct = t.totalBytes > 0 ? Math.min(100, Math.round((t.bytesDone / t.totalBytes) * 100)) : 0;
                  return <div key={t.transferId} className="flex items-center gap-1.5">
                    <Spinner size={10} />
                    <span className="truncate">
                      <span className="font-medium text-fg-2">{t.podName}</span> {t.direction === "upload" ? "uploading" : "downloading"}{" "}
                      <span className="font-mono text-fg-2">{t.path}</span>{t.totalBytes > 0 ? ` (${pct}%)` : ""}
                    </span>
                  </div>;
                })}
              </div>
            )}
          </div>
        )}
        {filesStatus && <CloudFolderProblems status={filesStatus} busy={filesSyncAct.busy} onAnswer={(answer) => void filesSyncAct.run(() => syncFilesNow(answer))} />}
      </div>
    </Panel>

    <Panel title="AI accounts" icon={Route}>
      <div className="flex flex-col gap-4 p-4">
        <label className="label">Agents on this computer use
          <select className="field" name="agentMode" value={draft.agentMode} onChange={(e) => update({ agentMode: e.target.value as HubAgentMode })}>
            {AGENT_MODES.map((mode) => <option key={mode.value} value={mode.value}>{mode.label}</option>)}
          </select>
          <span className="text-xs font-normal text-fg-3">{AGENT_MODES.find((mode) => mode.value === draft.agentMode)?.hint} Only for this computer.</span>
        </label>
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
      <button type="button" className="btn h-7 px-2.5 text-xs" disabled={!hubUrl} onClick={() => void openInHelm(`${hubUrl}/dashboard`).catch((reason) => notify(errorText(reason)))}>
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
