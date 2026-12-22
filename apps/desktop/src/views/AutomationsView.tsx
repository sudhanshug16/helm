import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  Activity, AlertTriangle, Blocks, Clock, Code2, Flag, Hand, LayoutDashboard, Play, Plus, RefreshCw, Save, Search, Server, Share2, Trash2, Webhook, X, Zap,
} from "lucide-react";
import {
  AutomationManifestSchema, type AutomationBudget, type AutomationKind, type AutomationManifestInput, type AutomationRunRecord, type AutomationSource, type AutomationSummary,
  type AutomationTrigger, type AutomationUiMode, type AutomationUiRenderResult,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { IssueReportModal } from "../components/IssueReportModal";
import { AppSandboxFrame } from "../components/AppSandboxFrame";
import { AlertBlock, AppUiRenderer, TelemetryStrip } from "../components/AppUiRenderer";
import { cx, Dot, EmptyState, Modal, Pill, Segmented, Spinner, Toggle, useAction, ViewHeader } from "../components/ui";
import { useDraft, useFormDraft } from "../lib/drafts";
import { hubAutomationsApi, type HubAutomationsApi } from "../lib/helm-client";
import {
  callsByToolRows, filterAutomations, formatDate, formatDuration, formatInt, formatLogs, lintAutomationCode, AUTOMATION_TEMPLATES, nPlusOneIssueDraft, nPlusOneTone,
  runIssueContext, runStatusLabel, runStatusTone, slugifyAutomationId, telemetrySummary, triggerLabel,
  type IssueContext, type LintWarning, type AutomationFilter,
} from "../lib/automations";
import { errorText, useHelmStore } from "../store/useHelmStore";

type Payload = Record<string, unknown>;
export type AutomationTab = "app" | "overview" | "runs" | "code";

export const automationTabs = (kind: AutomationKind): { value: AutomationTab; label: string }[] => kind === "ui"
  ? [{ value: "app", label: "App" }, { value: "runs", label: "Runs" }, { value: "code", label: "Code" }]
  : [{ value: "overview", label: "Overview" }, { value: "runs", label: "Runs" }, { value: "code", label: "Code" }];

/**
 * User-facing words for an automation kind. `kind: "ui"` automations are "scripted apps" (to keep them apart from the
 * Apps people build in Studio) and `kind: "headless"` automations are "Automations". `undefined` is the
 * legacy combined list. Identifiers, RPCs and manifests keep the `automation` name.
 */
export function automationNoun(kind?: AutomationKind) {
  if (kind === "ui") return { one: "scripted app", many: "scripted apps", title: "Scripted apps", create: "New scripted app" } as const;
  if (kind === "headless") return { one: "Automation", many: "Automations", title: "Automations", create: "New Automation" } as const;
  return { one: "script", many: "scripted apps and Automations", title: "Scripted apps & Automations", create: "New" } as const;
}

const kindLabel = (manifest: Pick<AutomationSummary["manifest"], "kind" | "uiMode">) =>
  manifest.kind === "ui" ? manifest.uiMode === "sandbox" ? "Scripted app · Sandbox" : "Scripted app" : "Automation";

export const defaultAutomationTab = (kind: AutomationKind): AutomationTab => kind === "ui" ? "app" : "overview";

/** "Run Now" for automations, "Refresh" (re-render) for UI apps. */
export async function runAutomationNow(api: Pick<HubAutomationsApi, "automationsRun" | "automationsRenderUi">, automation: Pick<AutomationSummary, "manifest">, params: Payload = {}):
  Promise<{ kind: "render"; result: AutomationUiRenderResult } | { kind: "run"; run: AutomationRunRecord }> {
  if (automation.manifest.kind === "ui") return { kind: "render", result: await api.automationsRenderUi({ id: automation.manifest.id, params }) };
  const { run } = await api.automationsRun({ id: automation.manifest.id, ...(Object.keys(params).length ? { input: params } : {}) });
  return { kind: "run", run };
}

export interface AutomationsViewInitial {
  automations?: AutomationSummary[];
  selectedId?: string;
  detail?: { source: AutomationSource; summary: AutomationSummary };
  tab?: AutomationTab;
  render?: AutomationUiRenderResult;
  runs?: AutomationRunRecord[];
  flag?: IssueContext;
  creating?: boolean;
}

/* ------------------------------ list ------------------------------ */

const KindIcon = ({ kind, size = 14 }: { kind: AutomationKind; size?: number }) =>
  kind === "ui" ? <LayoutDashboard size={size} strokeWidth={1.8} /> : <Zap size={size} strokeWidth={1.8} />;

/** Template ids name their kind (`structured-ui`, `sandbox-ui`, `webhook-alert`, `scheduled-report`). */
const templateKind = (templateId: string): AutomationKind => templateId.includes("ui") ? "ui" : "headless";

export function AutomationListItem({ automation, active, onSelect }: { automation: AutomationSummary; active: boolean; onSelect: () => void }) {
  const { manifest } = automation;
  return <button type="button" onClick={onSelect} aria-current={active ? "true" : undefined} data-automation-id={manifest.id}
    className={cx("group flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors", active ? "bg-active" : "hover:bg-hover")}>
    <span className={cx("mt-0.5 grid size-7 shrink-0 place-items-center rounded-md border border-line bg-surface", active ? "text-fg" : "text-fg-3")}>
      <KindIcon kind={manifest.kind} size={13} /></span>
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-1.5">
        <Dot tone={manifest.enabled ? "ok" : "quiet"} />
        <span className={cx("truncate text-sm font-medium", active ? "text-fg" : "text-fg-2 group-hover:text-fg")}>{manifest.name}</span>
      </span>
      <span className="mt-1 flex flex-wrap items-center gap-1">
        <Pill className="h-[18px]" tone={manifest.scope === "shared" ? "info" : "quiet"}>{manifest.scope === "shared" ? "Shared" : "Personal"}</Pill>
        <Pill className="h-[18px]" tone={runStatusTone(automation.lastRunStatus)}>{runStatusLabel(automation.lastRunStatus)}</Pill>
        {automation.recentNPlusOneCount > 0 && <Pill className="h-[18px]" tone="warn" title={`${automation.recentNPlusOneCount} recent runs with N+1 warnings`}>
          <AlertTriangle size={9} /> N+1 · {automation.recentNPlusOneCount}</Pill>}
      </span>
    </span>
  </button>;
}

function AutomationList({ automations, kind, filter, setFilter, search, setSearch, selectedId, onSelect, onCreate }: {
  automations?: AutomationSummary[]; kind?: AutomationKind; filter: AutomationFilter; setFilter: (value: AutomationFilter) => void; search: string; setSearch: (value: string) => void;
  selectedId?: string; onSelect: (id: string) => void; onCreate: () => void;
}) {
  const noun = automationNoun(kind);
  const visible = filterAutomations(automations ?? [], kind ?? filter, search);
  const count = (only?: AutomationKind) => (automations ?? []).filter((item) => !only || item.manifest.kind === only).length;
  const emptyHint = kind === "ui" ? "Code-backed screens over your MCP servers, drawn by Helm or in a sandboxed frame."
    : kind === "headless" ? "Background jobs that run on webhooks, on a schedule, or when you start them."
    : "Code-backed screens, and background jobs that run on webhooks and schedules.";
  return <aside aria-label={noun.title} className="flex min-h-0 flex-col border-b border-line md:border-r md:border-b-0">
    <div className="flex flex-col gap-2 border-b border-line p-3">
      {!kind && <div className="flex items-center gap-2">
        <Segmented label="Kind" size="sm" value={filter} onChange={setFilter} options={[
          { value: "all", label: "All", count: count() },
          { value: "ui", label: "Scripted apps", count: count("ui") },
          { value: "headless", label: "Automations", count: count("headless") },
        ]} />
      </div>}
      <div className="flex items-center gap-1.5">
        <label className="relative min-w-0 flex-1">
          <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-3" />
          <input className="field h-7 pl-7 text-sm" type="search" aria-label={`Search ${noun.many}`} placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <button type="button" className="btn btn-primary h-7 px-2 text-xs" aria-label={noun.create} title={noun.create} onClick={onCreate}>
          <Plus size={12} strokeWidth={2.2} /> New</button>
      </div>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
      {!automations ? <div className="grid h-24 place-items-center"><Spinner /></div>
        : visible.length ? <div className="flex flex-col gap-0.5">{visible.map((automation) => <AutomationListItem key={automation.manifest.id} automation={automation}
            active={automation.manifest.id === selectedId} onSelect={() => onSelect(automation.manifest.id)} />)}</div>
        : <EmptyState compact icon={kind ? undefined : Blocks} title={count(kind) ? "No matches" : `No ${noun.many} yet`}>
            {count(kind) ? "Try another filter or search." : emptyHint}
          </EmptyState>}
    </div>
  </aside>;
}

/* ------------------------------ overview ------------------------------ */

export function TriggerBadges({ triggers }: { triggers: AutomationTrigger[] }) {
  if (!triggers.length) return <span className="text-sm text-fg-3">No triggers</span>;
  return <ul className="flex flex-col gap-1.5">{triggers.map((trigger, index) => <li key={index} title={triggerLabel(trigger)} className="flex flex-wrap items-center gap-2 text-sm">
    {trigger.kind === "manual" && <><Pill><Hand size={10} /> Manual</Pill><span className="text-fg-3">Run from Helm</span></>}
    {trigger.kind === "webhook" && <><Pill tone="info"><Webhook size={10} /> Webhook</Pill>
      <code className="font-mono text-xs text-fg">{trigger.topicPattern}</code>
      <Pill tone={trigger.dedupe === "once_globally" ? "warn" : "quiet"} title={trigger.dedupe === "once_globally" ? "Exactly one device in the org handles each event" : "Each user's pod handles the event"}>
        {trigger.dedupe === "once_globally" ? "Once globally" : "Per user"}</Pill></>}
    {trigger.kind === "cron" && <><Pill tone="ok"><Clock size={10} /> Cron</Pill>
      <code className="font-mono text-xs text-fg">{trigger.expression}</code>
      {trigger.timezone && <span className="text-xs text-fg-3">{trigger.timezone}</span>}</>}
  </li>)}</ul>;
}

function BudgetGrid({ budget }: { budget: AutomationBudget }) {
  const items: [string, ReactNode][] = [
    ["Max MCP calls", formatInt(budget.maxMcpCalls)], ["Max calls per tool", formatInt(budget.maxCallsPerTool)],
    ["Max duration", formatDuration(budget.maxDurationMs)], ["Max rows returned", formatInt(budget.maxRowsReturned)],
    ["On N+1", budget.blockOnNPlusOne ? <Pill tone="bad">Block run</Pill> : <Pill tone="warn">Warn only</Pill>],
  ];
  return <dl className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
    {items.map(([label, value]) => <div key={label} className="rounded-lg border border-line bg-field px-3 py-2">
      <dt className="text-2xs text-fg-3">{label}</dt><dd className="mt-0.5 text-sm text-fg tnum">{value}</dd></div>)}
  </dl>;
}

function Section({ title, icon: Icon, children, actions }: { title: string; icon?: typeof Activity; children: ReactNode; actions?: ReactNode }) {
  return <section className="card flex min-w-0 flex-col">
    <header className="flex h-10 items-center gap-2 border-b border-line px-4">
      {Icon && <Icon size={13} className="text-fg-3" />}<h3 className="text-sm font-semibold text-fg">{title}</h3>
      <div className="ml-auto flex items-center gap-1.5">{actions}</div>
    </header>
    <div className="p-4">{children}</div>
  </section>;
}

function RunResult({ run, onFlag }: { run: AutomationRunRecord; onFlag: (context: IssueContext) => void }) {
  return <div className="flex flex-col gap-2.5">
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <Pill tone={runStatusTone(run.status)}>{runStatusLabel(run.status)}</Pill>
      <span className="text-fg-3 tnum">{formatDuration(run.durationMs)}</span>
      <span className="font-mono text-2xs text-fg-3">{run.runId}</span>
    </div>
    {run.error && <AlertBlock tone="danger" title="Run failed" message={run.error} />}
    <TelemetryStrip telemetry={run.telemetry} durationMs={run.durationMs} onFlagIssue={() => onFlag(runIssueContext(run))} />
    {run.resultJson !== undefined && <pre className="max-h-[240px] overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-xs text-fg-2 selectable">
      {JSON.stringify(run.resultJson, null, 2)}</pre>}
    {run.logs.length > 0 && <pre aria-label="Run logs" className="max-h-[200px] overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-2xs leading-4 text-fg-3 selectable">
      {formatLogs(run.logs)}</pre>}
  </div>;
}

function OverviewTab({ source, api, onRun, onFlag }: {
  source: AutomationSource; api: HubAutomationsApi; onRun: (run: AutomationRunRecord) => void; onFlag: (context: IssueContext) => void;
}) {
  const { manifest } = source;
  const [payload, setPayload] = useDraft(`apps.payload.${manifest.id}`, "{\n  \n}");
  const [error, setError] = useState("");
  const [result, setResult] = useState<AutomationRunRecord>();
  const action = useAction();
  async function testRun() {
    setError("");
    let input: Payload;
    try {
      const parsed: unknown = payload.trim() ? JSON.parse(payload) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Payload must be a JSON object.");
      input = parsed as Payload;
    } catch (reason) {
      setError(reason instanceof SyntaxError ? `Invalid JSON: ${reason.message}` : errorText(reason));
      return;
    }
    const { run } = await api.automationsRun({ id: manifest.id, input });
    setResult(run);
    onRun(run);
  }
  return <div className="flex flex-col gap-4">
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <Section title="Triggers" icon={Zap}><TriggerBadges triggers={manifest.triggers} /></Section>
      <Section title="Required MCP servers" icon={Server}>
        {manifest.requiredMcps.length ? <div className="flex flex-wrap gap-1.5">{manifest.requiredMcps.map((id) => <Pill key={id}><span className="font-mono">{id}</span></Pill>)}</div>
          : <span className="text-sm text-fg-3">None</span>}
      </Section>
    </div>
    <details className="card group/limits">
      <summary className="flex h-10 cursor-default list-none items-center gap-2 px-4 text-sm font-semibold text-fg [&::-webkit-details-marker]:hidden">
        <Activity size={13} className="text-fg-3" />Limits<span className="ml-auto text-xs font-normal text-fg-3 group-open/limits:hidden">Calls, time and rows per run</span>
      </summary>
      <div className="border-t border-line p-4"><BudgetGrid budget={manifest.budget} /></div>
    </details>
    <Section title="Test run" icon={Play} actions={<button type="button" className="btn btn-primary h-7 px-2.5 text-xs" disabled={action.busy}
      onClick={() => void action.run(testRun)}>{action.busy ? <Spinner size={12} className="text-primary-ink" /> : <Play size={11} />} Run test</button>}>
      <div className="flex flex-col gap-3">
        <label className="label"><span>Input (JSON, passed as <span className="font-mono">ctx.input</span> and, for webhook triggers, as the event payload)</span>
          <textarea className="field min-h-[110px] font-mono text-xs" spellCheck={false} value={payload} onChange={(e) => setPayload(e.target.value)} />
        </label>
        {error && <p role="alert" className="text-xs text-bad">{error}</p>}
        {result && <RunResult run={result} onFlag={onFlag} />}
      </div>
    </Section>
  </div>;
}

/* ------------------------------ runs ------------------------------ */

export function RunRow({ run, onFlag, defaultOpen = false }: { run: AutomationRunRecord; onFlag: (context: IssueContext) => void; defaultOpen?: boolean }) {
  const tone = nPlusOneTone(run.telemetry.nPlusOneWarnings);
  const tools = callsByToolRows(run.telemetry);
  return <details className="group border-b border-line last:border-0" open={defaultOpen}>
    <summary className="flex cursor-default items-center gap-3 px-4 py-2.5 text-sm select-none hover:bg-hover">
      <Pill tone={runStatusTone(run.status)}>{runStatusLabel(run.status)}</Pill>
      <span className="text-xs text-fg-3">{run.triggerKind.replace("_", " ")}</span>
      <span className="min-w-0 flex-1 truncate text-xs text-fg-2 tnum">{telemetrySummary(run.telemetry, run.durationMs)}</span>
      {tone && <Pill tone={tone}><AlertTriangle size={9} /> N+1 · {run.telemetry.nPlusOneWarnings.length}</Pill>}
      <span className="shrink-0 text-2xs text-fg-3 tnum">{formatDate(run.startedAt)}</span>
    </summary>
    <div className="flex flex-col gap-3 bg-canvas/40 px-4 pt-1 pb-4">
      {run.error && <AlertBlock tone="danger" title="Error" message={run.error} />}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <p className="section-title">Calls by tool</p>
          {tools.length ? tools.map((item) => <div key={item.tool} className="flex items-center gap-2 text-xs">
            <span className="w-[45%] truncate font-mono text-fg-2" title={item.tool}>{item.tool}</span>
            <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-field"><span className={cx("block h-full rounded-full",
              item.count > 5 ? "bg-warn" : "bg-fg-3")} style={{ width: `${Math.max(4, item.share * 100)}%` }} /></span>
            <span className="w-8 text-right text-fg tnum">{item.count}</span>
          </div>) : <p className="text-xs text-fg-3">No MCP calls</p>}
        </div>
        <div className="grid grid-cols-3 gap-2 self-start">
          {([["MCP calls", run.telemetry.mcpCalls], ["SQL queries", run.telemetry.sqlCount], ["Rows", run.telemetry.rowsReturned]] as const).map(([label, value]) =>
            <div key={label} className="rounded-lg border border-line bg-field px-2.5 py-1.5"><p className="text-2xs text-fg-3">{label}</p><p className="text-sm text-fg tnum">{formatInt(value)}</p></div>)}
        </div>
      </div>
      {run.telemetry.nPlusOneWarnings.length > 0 && <ul className="flex flex-col gap-1 rounded-lg border border-[color-mix(in_srgb,var(--c-warn)_30%,transparent)] bg-warn-soft px-3 py-2 text-xs">
        {run.telemetry.nPlusOneWarnings.map((warning, index) => <li key={index}><span className="font-mono text-fg">{warning.serverId}/{warning.tool}</span>
          <span className="mx-1.5 font-medium text-warn tnum">{warning.count}×</span><span className="text-fg-2">{warning.message}</span></li>)}
      </ul>}
      {run.logs.length > 0 && <pre aria-label="Run logs" className="max-h-[220px] overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-2xs leading-4 text-fg-3 selectable">{formatLogs(run.logs)}</pre>}
      <div className="flex items-center gap-2">
        <span className="font-mono text-2xs text-fg-3 selectable">{run.runId}</span>
        <button type="button" className="btn ml-auto h-7 px-2.5 text-xs" onClick={() => onFlag(runIssueContext(run))}><Flag size={11} /> Flag Issue</button>
      </div>
    </div>
  </details>;
}

function RunsTab({ runs, loading, onReload, onFlag }: { runs?: AutomationRunRecord[]; loading: boolean; onReload: () => void; onFlag: (context: IssueContext) => void }) {
  return <section className="card flex min-w-0 flex-col overflow-hidden">
    <header className="flex h-10 items-center gap-2 border-b border-line px-4">
      <Activity size={13} className="text-fg-3" /><h3 className="text-sm font-semibold text-fg">Recent runs</h3>
      {runs && <span className="text-2xs text-fg-3 tnum">{runs.length}</span>}
      <button type="button" className="icon-btn ml-auto size-7" aria-label="Reload runs" disabled={loading} onClick={onReload}>
        {loading ? <Spinner size={12} /> : <RefreshCw size={13} />}</button>
    </header>
    {!runs ? <div className="grid h-24 place-items-center"><Spinner /></div>
      : runs.length ? <div>{runs.map((run, index) => <RunRow key={run.runId} run={run} onFlag={onFlag} defaultOpen={index === 0 && run.status !== "ok"} />)}</div>
      : <EmptyState compact icon={Activity} title="No runs yet">Runs show their MCP calls, SQL counts, rows, N+1 warnings and logs here.</EmptyState>}
  </section>;
}

/* ------------------------------ code & manifest ------------------------------ */

interface ManifestDraft {
  name: string; description: string; kind: AutomationKind; uiMode: AutomationUiMode; triggers: AutomationTrigger[]; requiredMcps: string;
  maxMcpCalls: string; maxCallsPerTool: string; maxDurationMs: string; maxRowsReturned: string; blockOnNPlusOne: boolean;
  code: string; uiCode: string;
}

const draftFrom = (source: AutomationSource): ManifestDraft => ({
  name: source.manifest.name, description: source.manifest.description, kind: source.manifest.kind, uiMode: source.manifest.uiMode ?? "structured",
  triggers: source.manifest.triggers, requiredMcps: source.manifest.requiredMcps.join(", "),
  maxMcpCalls: String(source.manifest.budget.maxMcpCalls), maxCallsPerTool: String(source.manifest.budget.maxCallsPerTool),
  maxDurationMs: String(source.manifest.budget.maxDurationMs), maxRowsReturned: String(source.manifest.budget.maxRowsReturned),
  blockOnNPlusOne: source.manifest.budget.blockOnNPlusOne, code: source.code, uiCode: source.uiCode ?? "",
});

/** Draft → validated `automations.save` input (throws with a readable message). */
export function sourceFromDraft(source: AutomationSource, draft: ManifestDraft): Omit<AutomationSource, "repoPath"> {
  const manifest: AutomationManifestInput = {
    ...source.manifest,
    name: draft.name, description: draft.description, kind: draft.kind,
    uiMode: draft.kind === "ui" ? draft.uiMode : undefined,
    ...(draft.kind === "ui" && draft.uiMode === "sandbox" ? { uiEntryFile: source.manifest.uiEntryFile ?? "ui.html" } : {}),
    triggers: draft.triggers,
    requiredMcps: draft.requiredMcps.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean),
    budget: {
      maxMcpCalls: Number(draft.maxMcpCalls), maxCallsPerTool: Number(draft.maxCallsPerTool),
      maxDurationMs: Number(draft.maxDurationMs), maxRowsReturned: Number(draft.maxRowsReturned), blockOnNPlusOne: draft.blockOnNPlusOne,
    },
  };
  const parsed = AutomationManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`).join("; "));
  }
  const sandbox = draft.kind === "ui" && draft.uiMode === "sandbox";
  return { manifest: parsed.data, code: draft.code, ...(sandbox ? { uiCode: draft.uiCode } : {}) };
}

function CodeArea({ label, value, onChange, readOnly }: { label: string; value: string; onChange: (value: string) => void; readOnly?: boolean }) {
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Tab" || event.shiftKey || readOnly) return;
    event.preventDefault();
    const node = event.currentTarget;
    const { selectionStart, selectionEnd } = node;
    const next = `${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`;
    onChange(next);
    requestAnimationFrame(() => { node.selectionStart = node.selectionEnd = selectionStart + 2; });
  };
  const lines = value.split("\n").length;
  return <div className="flex flex-col gap-1.5">
    <div className="flex items-center gap-2"><span className="text-xs font-medium text-fg-2">{label}</span><span className="text-2xs text-fg-3 tnum">{lines} lines</span></div>
    <textarea aria-label={label} className="field min-h-[360px] resize-y font-mono text-xs leading-5 whitespace-pre" spellCheck={false} wrap="off"
      readOnly={readOnly} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} />
  </div>;
}

function TriggerEditor({ triggers, onChange, disabled }: { triggers: AutomationTrigger[]; onChange: (value: AutomationTrigger[]) => void; disabled?: boolean }) {
  const set = (index: number, trigger: AutomationTrigger) => onChange(triggers.map((item, i) => i === index ? trigger : item));
  return <div className="flex flex-col gap-2">
    {triggers.map((trigger, index) => <div key={index} className="flex flex-wrap items-center gap-2">
      <select className="field h-7 w-[120px] text-sm" aria-label="Trigger kind" disabled={disabled} value={trigger.kind} onChange={(e) => {
        const kind = e.target.value as AutomationTrigger["kind"];
        set(index, kind === "webhook" ? { kind, topicPattern: "service.event.*", dedupe: "per_user" } : kind === "cron" ? { kind, expression: "0 9 * * 1-5" } : { kind: "manual" });
      }}>
        <option value="manual">Manual</option><option value="webhook">Webhook</option><option value="cron">Cron</option>
      </select>
      {trigger.kind === "webhook" && <>
        <input className="field h-7 min-w-[160px] flex-1 font-mono text-xs" aria-label="Topic pattern" disabled={disabled} value={trigger.topicPattern}
          placeholder="noscrubs.scrubber.*" onChange={(e) => set(index, { ...trigger, topicPattern: e.target.value })} />
        <select className="field h-7 w-[140px] text-sm" aria-label="Dedupe" disabled={disabled} value={trigger.dedupe}
          onChange={(e) => set(index, { ...trigger, dedupe: e.target.value as "per_user" | "once_globally" })}>
          <option value="per_user">Per user</option><option value="once_globally">Once globally</option>
        </select>
      </>}
      {trigger.kind === "cron" && <>
        <input className="field h-7 min-w-[140px] flex-1 font-mono text-xs" aria-label="Cron expression" disabled={disabled} value={trigger.expression}
          onChange={(e) => set(index, { ...trigger, expression: e.target.value })} />
        <input className="field h-7 w-[150px] text-xs" aria-label="Timezone" disabled={disabled} value={trigger.timezone ?? ""} placeholder="Local timezone"
          onChange={(e) => set(index, { ...trigger, timezone: e.target.value.trim() || undefined })} />
      </>}
      <button type="button" className="icon-btn size-7" aria-label="Remove trigger" disabled={disabled} onClick={() => onChange(triggers.filter((_, i) => i !== index))}><X size={13} /></button>
    </div>)}
    <button type="button" className="btn btn-ghost h-7 self-start px-2 text-xs" disabled={disabled} onClick={() => onChange([...triggers, { kind: "manual" }])}>
      <Plus size={12} /> Add trigger</button>
  </div>;
}

export function LintList({ warnings }: { warnings: LintWarning[] }) {
  if (!warnings.length) return <p className="flex items-center gap-1.5 text-xs text-ok">No lint warnings</p>;
  return <ul aria-label="Lint warnings" className="flex flex-col gap-1">
    {warnings.map((warning, index) => <li key={index} className={cx("flex items-start gap-1.5 text-xs", warning.severity === "error" ? "text-bad" : "text-warn")}>
      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
      <span>{warning.line !== undefined && <span className="font-mono">L{warning.line}: </span>}{warning.message}</span>
    </li>)}
  </ul>;
}

function CodeTab({ source, api, onSaved }: { source: AutomationSource; api: HubAutomationsApi; onSaved: (source: AutomationSource) => void }) {
  // Unsaved code and manifest edits, dropped once the source changes underneath (saved here, by an agent, by sync).
  const [draft, setDraft, clearDraft] = useFormDraft(`apps.code.${source.manifest.id}`, draftFrom(source));
  const [error, setError] = useState("");
  const action = useAction();
  useEffect(() => { setError(""); }, [source]);
  const update = (patch: Partial<ManifestDraft>) => setDraft((prev) => ({ ...prev, ...patch }));
  const readOnly = source.manifest.scope === "shared";
  const sandbox = draft.kind === "ui" && draft.uiMode === "sandbox";
  const lint = useMemo(() => lintAutomationCode(draft.code, draft.kind), [draft.code, draft.kind]);
  async function save() {
    setError("");
    let input: Omit<AutomationSource, "repoPath">;
    try { input = sourceFromDraft(source, draft); } catch (reason) { setError(errorText(reason)); return; }
    const { source: saved } = await api.automationsSave(input);
    clearDraft();
    onSaved(saved);
    const warnCount = lint.length;
    useHelmStore.getState().notify(warnCount ? `Saved ${saved.manifest.name} · ${warnCount} lint ${warnCount === 1 ? "warning" : "warnings"}` : `Saved ${saved.manifest.name}`);
  }
  const numberField = (key: "maxMcpCalls" | "maxCallsPerTool" | "maxDurationMs" | "maxRowsReturned", label: string) =>
    <label className="label">{label}<input className="field h-7 text-sm tnum" type="number" min={1} disabled={readOnly} value={draft[key]} onChange={(e) => update({ [key]: e.target.value })} /></label>;
  return <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
    <div className="flex min-w-0 flex-col gap-4">
      {readOnly && <AlertBlock tone="accent" title="Shared" message="This comes from your org's shared repo and is read-only here." />}
      <CodeArea label={draft.kind === "ui" ? "Code (render / onAction)" : "Code (run)"} value={draft.code} readOnly={readOnly} onChange={(code) => update({ code })} />
      {sandbox && <CodeArea label="Sandbox UI (HTML)" value={draft.uiCode} readOnly={readOnly} onChange={(uiCode) => update({ uiCode })} />}
      <div className="rounded-lg border border-line bg-field px-3 py-2.5"><p className="section-title mb-1.5">Lint</p><LintList warnings={lint} /></div>
    </div>
    <aside className="flex min-w-0 flex-col gap-3">
      <div className="card flex flex-col gap-3 p-4">
        <p className="section-title">Manifest</p>
        <label className="label">ID<input className="field h-7 font-mono text-xs" value={source.manifest.id} readOnly disabled /></label>
        <label className="label">Name<input className="field h-7 text-sm" disabled={readOnly} value={draft.name} onChange={(e) => update({ name: e.target.value })} /></label>
        <label className="label">Description<textarea className="field min-h-[60px] text-sm" disabled={readOnly} value={draft.description} onChange={(e) => update({ description: e.target.value })} /></label>
        <div className="grid grid-cols-2 gap-2">
          <label className="label">Kind<select className="field h-7 text-sm" disabled={readOnly} value={draft.kind} onChange={(e) => update({ kind: e.target.value as AutomationKind })}>
            <option value="ui">Scripted app</option><option value="headless">Automation</option></select></label>
          <label className="label">UI mode<select className="field h-7 text-sm" disabled={readOnly || draft.kind !== "ui"} value={draft.uiMode} onChange={(e) => update({ uiMode: e.target.value as AutomationUiMode })}>
            <option value="structured">Structured</option><option value="sandbox">Sandbox</option></select></label>
        </div>
        <div className="flex flex-col gap-1.5"><span className="text-xs font-medium text-fg-2">Triggers</span>
          <TriggerEditor triggers={draft.triggers} disabled={readOnly} onChange={(triggers) => update({ triggers })} /></div>
        <label className="label">Required MCP servers<input className="field h-7 font-mono text-xs" disabled={readOnly} value={draft.requiredMcps} placeholder="backend, slack"
          onChange={(e) => update({ requiredMcps: e.target.value })} /></label>
        <p className="section-title mt-1">Budget</p>
        <div className="grid grid-cols-2 gap-2">
          {numberField("maxMcpCalls", "Max MCP calls")}{numberField("maxCallsPerTool", "Max calls / tool")}
          {numberField("maxDurationMs", "Max duration (ms)")}{numberField("maxRowsReturned", "Max rows")}
        </div>
        <Toggle checked={draft.blockOnNPlusOne} onChange={(blockOnNPlusOne) => !readOnly && update({ blockOnNPlusOne })} label="Block on N+1" description="Abort the run instead of warning." />
        {error && <p role="alert" className="text-xs text-bad selectable">{error}</p>}
        <button type="button" className="btn btn-primary" disabled={readOnly || action.busy} onClick={() => void action.run(save)}>
          {action.busy ? <Spinner size={12} className="text-primary-ink" /> : <Save size={12} />} Save</button>
      </div>
    </aside>
  </div>;
}

/* ------------------------------ new automation ------------------------------ */

export function NewAutomationModal({ api, kind, onClose, onCreated, existingIds = [] }: {
  api: HubAutomationsApi; kind?: AutomationKind; onClose: () => void; onCreated: (source: AutomationSource) => void; existingIds?: string[];
}) {
  const noun = automationNoun(kind);
  const templates = useMemo(() => kind ? AUTOMATION_TEMPLATES.filter((item) => templateKind(item.id) === kind) : AUTOMATION_TEMPLATES, [kind]);
  // Scripted apps and Automations keep separate drafts. Cancel discards one, closing the dialog another way doesn't.
  const scope = kind ? `apps.new.${kind}` : "apps.new";
  const [name, setName, clearName] = useDraft(`${scope}.name`);
  const [id, setId, clearId] = useDraft(`${scope}.id`);
  const discard = () => { clearName(); clearId(); };
  const [template, setTemplate] = useState(templates[0]!.id);
  const [error, setError] = useState("");
  const action = useAction();
  const automationId = id.trim() || slugifyAutomationId(name || "new-automation");
  async function create() {
    setError("");
    if (!name.trim()) { setError("Add a name."); return; }
    if (existingIds.includes(automationId)) { setError(`The id “${automationId}” is already taken.`); return; }
    const chosen = templates.find((item) => item.id === template) ?? templates[0]!;
    const source = chosen.build(automationId, name.trim());
    const parsed = AutomationManifestSchema.safeParse(source.manifest);
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Invalid manifest."); return; }
    const { source: saved } = await api.automationsSave({ ...source, manifest: parsed.data });
    discard();
    onCreated(saved);
  }
  return <Modal title={kind ? noun.create : "New scripted app or Automation"} description="Start from a template. Everything stays editable under Code." width={640} onClose={onClose}>
    <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void action.run(create); }}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="label">Name<input className="field" value={name} autoFocus placeholder="Scrubber admin" onChange={(e) => setName(e.target.value)} /></label>
        <label className="label">ID<input className="field font-mono text-sm" value={id} placeholder={slugifyAutomationId(name || "new-automation")}
          onChange={(e) => setId(e.target.value.toLowerCase())} /></label>
      </div>
      <fieldset className="grid grid-cols-1 gap-2 sm:grid-cols-2" aria-label="Template">
        {templates.map((item) => {
          const itemKind = templateKind(item.id);
          const active = template === item.id;
          return <label key={item.id} className={cx("flex cursor-default flex-col gap-1 rounded-lg border p-3 transition-colors",
            active ? "border-line-2 bg-active" : "border-line hover:bg-hover")}>
            <span className="flex items-center gap-2">
              <input type="radio" name="template" value={item.id} checked={active} onChange={() => setTemplate(item.id)} className="sr-only" />
              <span className={cx("grid size-6 place-items-center rounded-md border border-line bg-surface", active ? "text-fg" : "text-fg-3")}><KindIcon kind={itemKind} size={12} /></span>
              <span className="text-sm font-medium text-fg">{item.name}</span>
            </span>
            <span className="text-xs text-fg-3">{item.description}</span>
          </label>;
        })}
      </fieldset>
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={() => { discard(); onClose(); }}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={action.busy}>{action.busy ? <Spinner size={12} className="text-primary-ink" /> : <Plus size={12} />} Create</button>
      </div>
    </form>
  </Modal>;
}

/* ------------------------------ live view ------------------------------ */

function LiveView({ source, render, params, rendering, api, onRender, onAction, onResult, onFlag }: {
  source: AutomationSource; render?: AutomationUiRenderResult; params: Payload; rendering: boolean; api: HubAutomationsApi;
  onRender: (params: Payload) => unknown; onAction: (action: string, payload?: Payload) => unknown;
  onResult: (result: AutomationUiRenderResult) => void; onFlag: (context: IssueContext) => void;
}) {
  const { manifest } = source;
  const notify = useHelmStore((state) => state.notify);
  if (!render) return <div className="grid h-48 place-items-center">{rendering ? <Spinner /> :
    <button type="button" className="btn" onClick={() => void onRender(params)}><Play size={12} /> Render</button>}</div>;
  const telemetryFlag = () => onFlag({
    draft: render.telemetry.nPlusOneWarnings.length
      ? nPlusOneIssueDraft({ warnings: render.telemetry.nPlusOneWarnings, automationId: manifest.id, automationName: manifest.name, runId: render.runId })
      : { kind: "automation_bug", severity: "medium", title: `${manifest.name}: `, automationId: manifest.id, runId: render.runId },
    telemetry: render.telemetry, attach: { telemetry: true },
  });
  if (render.mode === "sandbox") {
    return <div className="flex flex-col gap-3">
      {render.error && <AlertBlock tone="danger" title="Script error" message={render.error} />}
      {render.html ? <AppSandboxFrame automationId={manifest.id} automationName={manifest.name} html={render.html} initialData={render.initialData} api={api} params={params}
        onResult={(result) => onResult(result)} onToast={(message) => notify(message)}
        onFlagIssue={(draft) => onFlag({ draft: { kind: "automation_bug", severity: "medium", ...draft, runId: draft.runId ?? render.runId }, telemetry: render.telemetry })} />
        : <EmptyState compact title="The script returned no HTML" />}
      <TelemetryStrip telemetry={render.telemetry} durationMs={render.durationMs} onFlagIssue={telemetryFlag} />
    </div>;
  }
  if (!render.spec) return <AlertBlock tone="danger" title="Script error" message={render.error ?? "The script returned no UI spec."} />;
  return <AppUiRenderer spec={render.spec} telemetry={render.telemetry} durationMs={render.durationMs} runId={render.runId} automationId={manifest.id} automationName={manifest.name}
    params={params} busy={rendering} error={render.error} onAction={onAction} onParamsChange={onRender} onFlagIssue={onFlag} />;
}

/* ------------------------------ workspace ------------------------------ */

/**
 * List + detail workspace for existing automations. `kind` scopes it to scripted apps (`"ui"`) or Automations
 * (`"headless"`), as the Apps section does; without it the list shows both with a kind filter.
 */
export function AutomationsWorkspace({ initial, api: apiOverride, kind }: { initial?: AutomationsViewInitial; api?: HubAutomationsApi; kind?: AutomationKind }) {
  const { callSystem, session, notify } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, session: state.session, notify: state.notify })));
  const api = useMemo(() => apiOverride ?? hubAutomationsApi(callSystem), [apiOverride, callSystem]);
  const noun = automationNoun(kind);
  const inScope = useCallback((item: AutomationSummary) => !kind || item.manifest.kind === kind, [kind]);
  const [automations, setAutomations] = useState<AutomationSummary[] | undefined>(initial?.automations);
  const [filter, setFilter] = useState<AutomationFilter>("all");
  const [search, setSearch] = useDraft(kind ? `apps.search.${kind}` : "apps.search");
  const [selectedId, setSelectedId] = useState<string | undefined>(initial?.selectedId ?? initial?.detail?.source.manifest.id ?? initial?.automations?.find(inScope)?.manifest.id);
  const [detail, setDetail] = useState(initial?.detail);
  const [tab, setTab] = useState<AutomationTab | undefined>(initial?.tab);
  const [render, setRender] = useState<AutomationUiRenderResult | undefined>(initial?.render);
  const [params, setParams] = useState<Payload>({});
  const [rendering, setRendering] = useState(false);
  const [runs, setRuns] = useState<AutomationRunRecord[] | undefined>(initial?.runs);
  const [runsLoading, setRunsLoading] = useState(false);
  const [flag, setFlag] = useState<IssueContext | undefined>(initial?.flag);
  const [creating, setCreating] = useState(initial?.creating ?? false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [loadError, setLoadError] = useState("");
  const header = useAction();
  const renderSeq = useRef(0);
  /** Automation id whose live view already auto-rendered (so a failing render is not retried in a loop). */
  const autoRendered = useRef<string | undefined>(initial?.render ? initial.selectedId ?? initial.detail?.source.manifest.id : undefined);

  const summary = automations?.find((item) => item.manifest.id === selectedId) ?? (detail?.source.manifest.id === selectedId ? detail?.summary : undefined);
  const source = detail?.source.manifest.id === selectedId ? detail?.source : undefined;
  const manifest = source?.manifest ?? summary?.manifest;
  const activeTab: AutomationTab | undefined = manifest && (tab && automationTabs(manifest.kind).some((item) => item.value === tab) ? tab : defaultAutomationTab(manifest.kind));

  const loadList = useCallback(async (signal?: AbortSignal) => {
    const { items } = await api.automationsList({}, signal);
    if (signal?.aborted) return;
    setAutomations(items);
    const scoped = items.filter(inScope);
    setSelectedId((current) => current && scoped.some((item) => item.manifest.id === current) ? current : scoped[0]?.manifest.id);
  }, [api, inScope]);

  // Activity context: the selected automation is what "this automation" means to Talk to Agent / helm_user_activity.
  const selectedName = manifest?.name;
  useEffect(() => {
    useHelmStore.getState().setViewDetail(selectedId ? { section: "apps", entityId: selectedId, ...(selectedName && { title: selectedName }) } : undefined);
  }, [selectedId, selectedName]);
  // Leaving this workspace for another part of the Apps section must not keep reporting its selection.
  useEffect(() => () => {
    const { viewDetail, setViewDetail } = useHelmStore.getState();
    if (viewDetail?.section === "apps") setViewDetail(undefined);
  }, []);

  const preloadedList = !!initial?.automations;
  useEffect(() => {
    if (preloadedList) return;
    const controller = new AbortController();
    void loadList(controller.signal).catch((reason) => { if (!controller.signal.aborted) { setAutomations([]); setLoadError(errorText(reason)); } });
    return () => controller.abort();
  }, [loadList, preloadedList, session]);

  // Selected automation: source + summary.
  useEffect(() => {
    if (!selectedId || detail?.source.manifest.id === selectedId) return;
    const controller = new AbortController();
    void api.automationsGet(selectedId, controller.signal).then((next) => { if (!controller.signal.aborted) setDetail(next); },
      (reason) => { if (!controller.signal.aborted) notify(errorText(reason)); });
    return () => controller.abort();
  }, [api, detail, notify, selectedId]);

  const doRender = useCallback(async (nextParams: Payload) => {
    if (!manifest || manifest.kind !== "ui") return;
    const seq = ++renderSeq.current;
    setRendering(true);
    try {
      const result = await api.automationsRenderUi({ id: manifest.id, params: nextParams });
      if (seq !== renderSeq.current) return;
      setRender(result);
      setParams(nextParams);
      if (result.spec?.toast) notify(result.spec.toast.message);
    } catch (reason) {
      if (seq === renderSeq.current) notify(errorText(reason));
    } finally {
      if (seq === renderSeq.current) setRendering(false);
    }
  }, [api, manifest, notify]);

  const doAction = useCallback(async (action: string, payload?: Payload) => {
    if (!manifest) return;
    const seq = ++renderSeq.current;
    setRendering(true);
    try {
      const result = await api.automationsRunUiAction({ id: manifest.id, action, ...(payload ? { payload } : {}), params });
      if (seq !== renderSeq.current) return;
      setRender((prev) => result.spec || result.html ? result : prev && { ...prev, telemetry: result.telemetry, durationMs: result.durationMs, error: result.error, runId: result.runId });
      if (result.error) notify(result.error);
      else if (result.spec?.toast) notify(result.spec.toast.message);
    } catch (reason) {
      if (seq === renderSeq.current) notify(errorText(reason));
    } finally {
      if (seq === renderSeq.current) setRendering(false);
    }
  }, [api, manifest, notify, params]);

  // First render of a UI automation's live view.
  useEffect(() => {
    if (activeTab !== "app" || manifest?.kind !== "ui" || render || rendering || autoRendered.current === manifest.id) return;
    autoRendered.current = manifest.id;
    void doRender({});
  }, [activeTab, doRender, manifest?.kind, manifest?.id, render, rendering]);

  // Auto refresh for structured specs that ask for it.
  const refreshSec = render?.spec?.refreshIntervalSec;
  useEffect(() => {
    if (activeTab !== "app" || !refreshSec) return;
    const timer = setInterval(() => void doRender(params), refreshSec * 1000);
    return () => clearInterval(timer);
  }, [activeTab, doRender, params, refreshSec]);

  const loadRuns = useCallback(async () => {
    if (!selectedId) return;
    setRunsLoading(true);
    try { setRuns((await api.automationsRuns({ automationId: selectedId, limit: 25 })).items); }
    catch (reason) { notify(errorText(reason)); setRuns((prev) => prev ?? []); }
    finally { setRunsLoading(false); }
  }, [api, notify, selectedId]);

  useEffect(() => {
    if (activeTab === "runs" && !runs && !runsLoading) void loadRuns();
  }, [activeTab, loadRuns, runs, runsLoading]);

  // ⌘P (or another surface) asked for a specific automation: select it once this workspace shows.
  const entityLink = useHelmStore((state) => state.entityLink);
  useEffect(() => {
    if (entityLink?.kind !== "automation") return;
    useHelmStore.getState().clearEntityLink(entityLink.nonce);
    select(entityLink.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entityLink]);

  function select(id: string) {
    if (id === selectedId) return;
    renderSeq.current++;
    setSelectedId(id);
    setTab(undefined);
    setRender(undefined);
    setParams({});
    setRendering(false);
    setRuns(undefined);
  }

  const patchManifest = (next: AutomationSummary["manifest"]) => {
    setAutomations((prev) => prev?.map((item) => item.manifest.id === next.id ? { ...item, manifest: next } : item));
    setDetail((prev) => prev && prev.source.manifest.id === next.id ? { source: { ...prev.source, manifest: next }, summary: { ...prev.summary, manifest: next } } : prev);
  };

  async function runNow() {
    if (!manifest) return;
    if (manifest.kind === "ui") { setTab("app"); await doRender(params); return; }
    const outcome = await runAutomationNow(api, { manifest }, {});
    if (outcome.kind !== "run") return;
    const { run } = outcome;
    setRuns((prev) => prev ? [run, ...prev.filter((item) => item.runId !== run.runId)] : prev);
    notify(`${manifest.name}: ${runStatusLabel(run.status)} · ${telemetrySummary(run.telemetry, run.durationMs)}`);
    void loadList().catch(() => {});
  }

  async function toggle(enabled: boolean) {
    if (!manifest) return;
    const { manifest: next } = await api.automationsToggle(manifest.id, enabled);
    patchManifest(next);
  }

  async function publish() {
    if (!manifest) return;
    const { manifest: next, commitSha } = await api.automationsPublish(manifest.id);
    patchManifest(next);
    notify(`Published ${next.name} to Shared${commitSha ? ` · ${commitSha.slice(0, 7)}` : ""}`);
  }

  async function remove() {
    if (!manifest) return;
    setConfirmDelete(false);
    await api.automationsDelete(manifest.id);
    notify(`Deleted ${manifest.name}`);
    setAutomations((prev) => prev?.filter((item) => item.manifest.id !== manifest.id));
    const next = automations?.find((item) => item.manifest.id !== manifest.id && inScope(item))?.manifest.id;
    setDetail(undefined);
    if (next) select(next); else setSelectedId(undefined);
  }

  const headerFlag = () => manifest && setFlag({
    draft: { kind: "automation_bug", severity: "medium", title: `${manifest.name}: `, automationId: manifest.id, ...(render && { runId: render.runId }) },
    ...(render && { telemetry: render.telemetry, attach: { telemetry: true } }),
  });

  return <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,220px)_minmax(0,1fr)] md:grid-cols-[288px_minmax(0,1fr)] md:grid-rows-1">
    <AutomationList automations={automations} kind={kind} filter={filter} setFilter={setFilter} search={search} setSearch={setSearch} selectedId={selectedId}
      onSelect={select} onCreate={() => setCreating(true)} />
    <section className="min-h-0 min-w-0 overflow-y-auto" aria-label={manifest ? manifest.name : noun.title}>
      {loadError && <div className="p-5"><AlertBlock tone="danger" title={`Couldn't load ${noun.many}`} message={loadError} /></div>}
      {!manifest ? !automations ? null : <EmptyState icon={kind === "headless" ? Zap : kind === "ui" ? LayoutDashboard : Blocks}
          title={automations.some(inScope) ? `Select ${kind === "headless" ? "an Automation" : kind === "ui" ? "a scripted app" : "an item"}` : `No ${noun.many} yet`}
          action={<button type="button" className="btn btn-primary" onClick={() => setCreating(true)}><Plus size={12} /> {noun.create}</button>}>
          {kind === "headless" ? "Automations run in the background on webhooks, on a schedule, or when you start them."
            : kind === "ui" ? "Scripted apps are code-backed screens over your MCP servers."
            : "Scripted apps are code-backed screens. Automations run in the background on webhooks and schedules."}
        </EmptyState>
        : <div className="mx-auto flex max-w-[1180px] flex-col gap-4 px-5 py-5">
          <header className="flex flex-wrap items-start gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-surface text-fg-2 shadow-card"><KindIcon kind={manifest.kind} size={16} /></span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-lg font-semibold tracking-[-0.01em] text-fg">{manifest.name}</h2>
                <Pill tone={manifest.scope === "shared" ? "info" : "quiet"}>{manifest.scope === "shared" ? "Shared" : "Personal"}</Pill>
                {kind ? manifest.kind === "ui" && manifest.uiMode === "sandbox" && <Pill>Sandbox</Pill> : <Pill>{kindLabel(manifest)}</Pill>}
                <span className="font-mono text-2xs text-fg-3">{manifest.id} · v{manifest.version}</span>
              </div>
              {manifest.description && <p className="mt-0.5 text-sm text-fg-3">{manifest.description}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Toggle name="automationEnabled" checked={manifest.enabled} label={manifest.enabled ? "Enabled" : "Disabled"} onChange={(value) => void header.run(() => toggle(value))} />
              <button type="button" className="btn btn-primary" disabled={header.busy || rendering} onClick={() => void header.run(runNow)}>
                {header.busy || rendering ? <Spinner size={12} className="text-primary-ink" /> : manifest.kind === "ui" ? <RefreshCw size={12} /> : <Play size={11} />}
                {manifest.kind === "ui" ? "Refresh" : "Run Now"}</button>
              {manifest.scope === "personal" && <button type="button" className="btn" disabled={header.busy} onClick={() => void header.run(publish)}><Share2 size={12} /> Publish to Shared</button>}
              <button type="button" className="btn" onClick={headerFlag}><Flag size={12} /> Flag Issue</button>
              {manifest.scope === "personal" && <button type="button" className="icon-btn" aria-label={`Delete ${manifest.name}`} title="Delete" disabled={header.busy}
                onClick={() => setConfirmDelete(true)}><Trash2 size={14} /></button>}
            </div>
          </header>
          {activeTab && <nav role="tablist" aria-label={`${manifest.name} sections`} className="flex items-center gap-1 border-b border-line">
            {automationTabs(manifest.kind).map((item) => <button key={item.value} type="button" role="tab" aria-selected={activeTab === item.value} onClick={() => setTab(item.value)}
              className={cx("-mb-px flex h-8 items-center gap-1.5 border-b-2 px-2.5 text-sm font-medium transition-colors",
                activeTab === item.value ? "border-fg text-fg" : "border-transparent text-fg-3 hover:text-fg-2")}>
              {item.value === "app" ? <LayoutDashboard size={13} /> : item.value === "overview" ? <Zap size={13} /> : item.value === "runs" ? <Activity size={13} /> : <Code2 size={13} />}
              {item.label}
              {item.value === "runs" && (summary?.recentNPlusOneCount ?? 0) > 0 && <span className="size-1.5 rounded-full bg-warn" role="img" aria-label="Recent N+1 warnings" />}
            </button>)}
          </nav>}
          {!source && activeTab !== "runs" ? <div className="grid h-40 place-items-center"><Spinner /></div>
            : activeTab === "app" && source ? <LiveView source={source} render={render} params={params} rendering={rendering} api={api}
                onRender={doRender} onAction={doAction} onFlag={setFlag}
                onResult={(result) => setRender((prev) => ({ ...result, html: result.html ?? prev?.html, spec: result.spec ?? prev?.spec }))} />
            : activeTab === "overview" && source ? <OverviewTab source={source} api={api} onFlag={setFlag}
                onRun={(run) => setRuns((prev) => prev ? [run, ...prev] : prev)} />
            : activeTab === "runs" ? <RunsTab runs={runs} loading={runsLoading} onReload={() => void loadRuns()} onFlag={setFlag} />
            : activeTab === "code" && source ? <CodeTab source={source} api={api} onSaved={(saved) => {
                setDetail((prev) => prev ? { source: saved, summary: { ...prev.summary, manifest: saved.manifest } } : prev);
                patchManifest(saved.manifest);
                autoRendered.current = undefined;
                setRender(undefined);
              }} />
            : null}
        </div>}
    </section>
    {creating && <NewAutomationModal api={api} kind={kind} existingIds={(automations ?? []).map((item) => item.manifest.id)} onClose={() => setCreating(false)} onCreated={(saved) => {
      setCreating(false);
      const created: AutomationSummary = { manifest: saved.manifest, lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0 };
      setAutomations((prev) => [...(prev ?? []).filter((item) => item.manifest.id !== saved.manifest.id), created]);
      setDetail({ source: saved, summary: created });
      renderSeq.current++;
      setSelectedId(saved.manifest.id);
      setRender(undefined);
      setRuns(undefined);
      setTab("code");
      notify(`Created ${saved.manifest.name}`);
    }} />}
    {confirmDelete && manifest && <Modal title={`Delete ${manifest.name}?`} width={420} onClose={() => setConfirmDelete(false)}>
      <p className="text-sm text-fg-2">This removes it and its triggers from your personal repo.</p>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>Cancel</button>
        <button type="button" className="btn btn-danger" autoFocus onClick={() => void header.run(remove)}><Trash2 size={12} /> Delete</button>
      </div>
    </Modal>}
    {flag && <IssueReportModal api={api} context={flag} onClose={() => setFlag(undefined)} />}
  </div>;
}

/**
 * Legacy combined view of scripted apps and Automations. The Apps section (`AppsView`) is what the shell
 * routes to now; it mounts `AutomationsWorkspace` per kind. Kept for embedding and tests.
 */
export function AutomationsView({ initial, api }: { initial?: AutomationsViewInitial; api?: HubAutomationsApi }) {
  return <div className="flex min-h-0 flex-1 flex-col">
    <ViewHeader title={automationNoun().title} icon={Blocks} />
    <AutomationsWorkspace initial={initial} api={api} />
  </div>;
}

