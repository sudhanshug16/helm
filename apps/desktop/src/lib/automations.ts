import type {
  HubNPlusOneWarning, IssueAttachment, IssueKind, IssueReportInput, IssueSeverity, AutomationLogEntry, AutomationRunRecord, AutomationRunTelemetry,
  AutomationSource, AutomationSummary, AutomationTrigger, AutomationUiActionDef, AutomationUiColumnKind, AutomationUiField, AutomationUiTone,
} from "@helm/protocol";
import type { Tone } from "../components/ui";
import { parseDate } from "./presentation";

/* ------------------------------ tones ------------------------------ */

const toneMap: Record<AutomationUiTone, Tone> = { neutral: "quiet", accent: "info", ok: "ok", warn: "warn", danger: "bad" };
/** UI Kit tone → Helm pill tone. */
export const uiTone = (tone?: AutomationUiTone): Tone => toneMap[tone ?? "neutral"];

const textToneMap: Record<AutomationUiTone, string> = { neutral: "text-fg-2", accent: "text-info", ok: "text-ok", warn: "text-warn", danger: "text-bad" };
export const uiToneText = (tone?: AutomationUiTone) => textToneMap[tone ?? "neutral"];

const bgToneMap: Record<AutomationUiTone, string> = { neutral: "bg-fg-3", accent: "bg-info", ok: "bg-ok", warn: "bg-warn", danger: "bg-bad" };
export const uiToneBg = (tone?: AutomationUiTone) => bgToneMap[tone ?? "neutral"];

const softToneMap: Record<AutomationUiTone, string> = {
  neutral: "border-line bg-field", accent: "border-transparent bg-info-soft", ok: "border-transparent bg-ok-soft",
  warn: "border-transparent bg-warn-soft", danger: "border-transparent bg-bad-soft",
};
export const uiToneSoft = (tone?: AutomationUiTone) => softToneMap[tone ?? "neutral"];

/** Button class for an action (danger actions read as destructive). */
export const actionButtonClass = (action: Pick<AutomationUiActionDef, "tone">) =>
  action.tone === "danger" ? "btn btn-danger" : action.tone === "accent" || action.tone === "ok" ? "btn btn-primary" : "btn";

/* ------------------------------ formatting ------------------------------ */

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const integerFormat = new Intl.NumberFormat("en-US");

export const formatInt = (value: number) => integerFormat.format(Math.round(value));

export function formatDate(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  const date = parseDate(typeof value === "number" ? value : String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

/** Display text for a table cell / detail value. */
export function formatCell(value: unknown, kind: AutomationUiColumnKind = "text"): string {
  if (value === null || value === undefined || value === "") return "—";
  if (kind === "number") {
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) ? numberFormat.format(n) : String(value);
  }
  if (kind === "date") return formatDate(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Badge tone guessed from a status-like cell value. */
export function badgeTone(value: unknown): Tone {
  const text = String(value ?? "").toLowerCase();
  if (/^(ok|active|done|success|succeeded|paid|healthy|enabled|resolved|open|live|yes|true)$/.test(text)) return "ok";
  if (/(error|fail|failed|danger|blocked|cancel|cancelled|deactivated|disabled|overdue|critical|false)/.test(text)) return "bad";
  if (/(warn|pending|waiting|review|paused|degraded|stale|medium|high)/.test(text)) return "warn";
  if (/(info|new|draft|queued|running|acknowledged)/.test(text)) return "info";
  return "quiet";
}

/* ------------------------------ tables ------------------------------ */

export type SortDir = "asc" | "desc";

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined || a === "") return 1;
  if (b === null || b === undefined || b === "") return -1;
  const na = typeof a === "number" ? a : Number(a);
  const nb = typeof b === "number" ? b : Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && String(a).trim() !== "" && String(b).trim() !== "") return na - nb;
  const da = Date.parse(String(a));
  const db = Date.parse(String(b));
  if (!Number.isNaN(da) && !Number.isNaN(db) && /\d{4}-\d{2}-\d{2}/.test(String(a))) return da - db;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

/** Client-side sort of a page of rows (empty values always sink to the bottom). */
export function sortRows<T extends Record<string, unknown>>(rows: readonly T[], key: string | undefined, dir: SortDir): T[] {
  if (!key) return [...rows];
  const sorted = [...rows].sort((a, b) => {
    const empty = (v: unknown) => v === null || v === undefined || v === "";
    if (empty(a[key]) !== empty(b[key])) return empty(a[key]) ? 1 : -1;
    return compareValues(a[key], b[key]);
  });
  if (dir === "desc") {
    const filled = sorted.filter((row) => !(row[key] === null || row[key] === undefined || row[key] === ""));
    const blanks = sorted.slice(filled.length);
    return [...filled.reverse(), ...blanks];
  }
  return sorted;
}

/** Pagination summary for a table block (`page` is zero-based). */
export function pageInfo(pagination: { page: number; pageSize: number; total: number }) {
  const pages = Math.max(1, Math.ceil(pagination.total / pagination.pageSize));
  const page = Math.min(Math.max(0, pagination.page), pages - 1);
  const from = pagination.total === 0 ? 0 : page * pagination.pageSize + 1;
  const to = Math.min(pagination.total, (page + 1) * pagination.pageSize);
  return { page, pages, from, to, hasPrev: page > 0, hasNext: page < pages - 1 };
}

/* ------------------------------ forms ------------------------------ */

export type FieldValues = Record<string, unknown>;

/** Initial form / filter values: explicit values win, then field defaults. */
export function fieldDefaults(fields: readonly AutomationUiField[], values?: FieldValues): FieldValues {
  const out: FieldValues = {};
  for (const field of fields) {
    const value = values?.[field.name] ?? field.defaultValue;
    out[field.name] = value ?? (field.type === "boolean" ? false : "");
  }
  return out;
}

/** Normalize raw input values for the automation (numbers as numbers, blanks dropped). */
export function coerceFieldValues(fields: readonly AutomationUiField[], values: FieldValues): FieldValues {
  const out: FieldValues = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.type === "boolean") { out[field.name] = !!raw; continue; }
    if (raw === undefined || raw === null || raw === "") continue;
    if (field.type === "number") {
      const n = typeof raw === "number" ? raw : Number(raw);
      if (Number.isFinite(n)) out[field.name] = n;
      continue;
    }
    out[field.name] = raw;
  }
  return out;
}

/** Required-field and number validation; returns `{ fieldName: message }`. */
export function validateFields(fields: readonly AutomationUiField[], values: FieldValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const raw = values[field.name];
    const blank = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
    if (field.required && field.type !== "boolean" && blank) errors[field.name] = `${field.label} is required`;
    else if (field.type === "number" && !blank && !Number.isFinite(Number(raw))) errors[field.name] = `${field.label} must be a number`;
  }
  return errors;
}

/* ------------------------------ actions ------------------------------ */

export interface PendingAction { def: Pick<AutomationUiActionDef, "label" | "action" | "tone" | "confirm">; payload?: Record<string, unknown> }

/**
 * Run a UI action, routing through `confirm` first when the action defines one
 * (destructive row actions, form submissions with a confirmation dialog).
 */
export function dispatchUiAction(pending: PendingAction, handlers: {
  confirm: (pending: PendingAction) => void; run: (action: string, payload?: Record<string, unknown>) => unknown;
}): "confirm" | "run" {
  if (pending.def.confirm) { handlers.confirm(pending); return "confirm"; }
  void handlers.run(pending.def.action, pending.payload);
  return "run";
}

/** Payload for a row action: the action's static payload plus the row and its id. */
export function rowActionPayload(def: Pick<AutomationUiActionDef, "payload">, row: Record<string, unknown>, rowIdKey = "id"): Record<string, unknown> {
  return { ...def.payload, rowId: row[rowIdKey], row };
}

/* ------------------------------ telemetry ------------------------------ */

export function telemetryParts(telemetry: AutomationRunTelemetry, durationMs?: number): string[] {
  return [
    `${formatInt(telemetry.mcpCalls)} MCP ${telemetry.mcpCalls === 1 ? "call" : "calls"}`,
    `${formatInt(telemetry.sqlCount)} SQL ${telemetry.sqlCount === 1 ? "query" : "queries"}`,
    `${formatInt(telemetry.rowsReturned)} ${telemetry.rowsReturned === 1 ? "row" : "rows"}`,
    ...(durationMs !== undefined ? [formatDuration(durationMs)] : []),
  ];
}

export const telemetrySummary = (telemetry: AutomationRunTelemetry, durationMs?: number) => telemetryParts(telemetry, durationMs).join(" · ");

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** Amber for a handful of repeated calls / queries, red once it is clearly a hot loop. */
export function nPlusOneTone(warnings: readonly HubNPlusOneWarning[]): "warn" | "bad" | undefined {
  if (!warnings.length) return undefined;
  return warnings.some((warning) => warning.count >= 25) ? "bad" : "warn";
}

/** Tool call counts, busiest first. */
export function callsByToolRows(telemetry: AutomationRunTelemetry): { tool: string; count: number; share: number }[] {
  const total = Math.max(1, telemetry.mcpCalls, ...Object.values(telemetry.callsByTool));
  return Object.entries(telemetry.callsByTool)
    .map(([tool, count]) => ({ tool, count, share: count / total }))
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));
}

export const runStatusTone = (status?: string | null): Tone =>
  status === "ok" ? "ok" : status === "error" ? "bad" : status === "budget_exceeded" ? "warn" : "quiet";

export const runStatusLabel = (status?: string | null) =>
  status === "budget_exceeded" ? "Over budget" : status ? status.charAt(0).toUpperCase() + status.slice(1) : "Never run";

/* ------------------------------ issues ------------------------------ */

export const ISSUE_KINDS: { value: IssueKind; label: string }[] = [
  { value: "backend_n_plus_one", label: "Backend N+1 queries" },
  { value: "slow_tool", label: "Slow MCP tool" },
  { value: "missing_capability", label: "Missing capability" },
  { value: "automation_bug", label: "Automation bug" },
  { value: "helm_bug", label: "Helm bug" },
  { value: "feature_request", label: "Feature request" },
];
export const ISSUE_SEVERITIES: IssueSeverity[] = ["low", "medium", "high", "critical"];
export const issueKindLabel = (kind: IssueKind) => ISSUE_KINDS.find((item) => item.value === kind)?.label ?? kind;
export const severityTone = (severity: IssueSeverity): Tone =>
  severity === "critical" ? "bad" : severity === "high" ? "warn" : severity === "medium" ? "info" : "quiet";

/** Prefilled fields for the issue modal (everything optional; the modal fills the gaps). */
export type IssueDraft = Partial<Omit<IssueReportInput, "attachments">>;

/** What the modal may offer to attach; the user picks (and can edit) each one. */
export interface IssueContext {
  draft: IssueDraft;
  run?: Pick<AutomationRunRecord, "runId" | "automationId" | "automationName" | "status" | "durationMs" | "triggerKind" | "error"> & { logs?: AutomationLogEntry[]; telemetry?: AutomationRunTelemetry };
  telemetry?: AutomationRunTelemetry;
  logs?: AutomationLogEntry[];
  /** Redacted Diagnostics bundle text (`formatDiagnosticsBundle`), for non-automation Helm bugs. */
  diagnostics?: string;
  /** Which attachments start checked. */
  attach?: { telemetry?: boolean; logs?: boolean; diagnostics?: boolean };
}

export interface AttachmentCandidate { key: "telemetry" | "logs" | "diagnostics"; label: string; attachment: IssueAttachment }

export const formatLogs = (logs: readonly AutomationLogEntry[]) =>
  logs.map((entry) => `${entry.ts} ${entry.level.toUpperCase().padEnd(5)} ${entry.message}`).join("\n");

/** Attachments the user can choose to share for this issue (nothing is attached unless selected). */
export function attachmentCandidates(context: Pick<IssueContext, "run" | "telemetry" | "logs" | "diagnostics">): AttachmentCandidate[] {
  const telemetry = context.telemetry ?? context.run?.telemetry;
  const logs = context.logs ?? context.run?.logs;
  const out: AttachmentCandidate[] = [];
  if (telemetry) {
    const body = context.run
      ? { runId: context.run.runId, automationId: context.run.automationId, status: context.run.status, triggerKind: context.run.triggerKind, durationMs: context.run.durationMs, telemetry }
      : { telemetry };
    out.push({ key: "telemetry", label: "Attach run telemetry JSON", attachment: { name: "telemetry.json", contentType: "application/json", content: JSON.stringify(body, null, 2) } });
  }
  if (logs?.length) {
    out.push({ key: "logs", label: "Attach run logs", attachment: { name: "run-logs.txt", contentType: "text/plain", content: formatLogs(logs) } });
  }
  if (context.diagnostics?.trim()) {
    out.push({ key: "diagnostics", label: "Attach redacted diagnostics", attachment: { name: "helm-diagnostics.txt", contentType: "text/plain", content: context.diagnostics } });
  }
  return out;
}

/** Build the `issues.create` input from the form and the user's attachment choices / edits. */
export function buildIssueInput(form: IssueDraft & Pick<IssueReportInput, "kind" | "severity" | "title">, candidates: readonly AttachmentCandidate[],
  selected: Partial<Record<AttachmentCandidate["key"], boolean>>, edits: Partial<Record<AttachmentCandidate["key"], string>> = {}): IssueReportInput {
  const clean = (value?: string) => value?.trim() ? value.trim() : undefined;
  const optional = Object.fromEntries(Object.entries({
    automationId: clean(form.automationId), runId: clean(form.runId), mcpServerId: clean(form.mcpServerId), mcpTool: clean(form.mcpTool),
  }).filter(([, value]) => value !== undefined));
  return {
    kind: form.kind,
    severity: form.severity,
    title: form.title.trim(),
    description: form.description ?? "",
    ...optional,
    attachments: candidates.filter((candidate) => selected[candidate.key])
      .map((candidate) => ({ ...candidate.attachment, content: edits[candidate.key] ?? candidate.attachment.content })),
  };
}

/** Prefilled N+1 report for the worst warning of a run. */
export function nPlusOneIssueDraft(input: { warnings: readonly HubNPlusOneWarning[]; automationId?: string; automationName?: string; runId?: string }): IssueDraft {
  const worst = [...input.warnings].sort((a, b) => b.count - a.count)[0];
  const lines = input.warnings.map((warning) => `- ${warning.serverId}/${warning.tool}: ${warning.count}× (${warning.source === "server_meta" ? "reported by server" : "client loop"}) — ${warning.message}`);
  return {
    kind: "backend_n_plus_one",
    severity: worst && worst.count >= 25 ? "high" : "medium",
    title: worst ? `N+1 in ${worst.serverId}/${worst.tool}${input.automationName ? ` (${input.automationName})` : ""}` : `Issue in ${input.automationName ?? "automation"}`,
    description: lines.length ? `Helm detected N+1 patterns during this automation run:\n\n${lines.join("\n")}` : "",
    ...(input.automationId && { automationId: input.automationId }),
    ...(input.runId && { runId: input.runId }),
    ...(worst && { mcpServerId: worst.serverId, mcpTool: worst.tool }),
  };
}

/** Prefilled report for a specific run (N+1 when the run saw one, otherwise an automation bug). */
export function runIssueContext(run: AutomationRunRecord): IssueContext {
  const base = run.telemetry.nPlusOneWarnings.length
    ? nPlusOneIssueDraft({ warnings: run.telemetry.nPlusOneWarnings, automationId: run.automationId, automationName: run.automationName, runId: run.runId })
    : {
        kind: (run.status === "ok" ? "automation_bug" : run.status === "budget_exceeded" ? "slow_tool" : "automation_bug") as IssueKind,
        severity: (run.status === "error" ? "high" : "medium") as IssueSeverity,
        title: `${run.automationName}: ${run.status === "ok" ? "unexpected result" : runStatusLabel(run.status).toLowerCase()}`,
        description: run.error ? `Run failed with:\n\n${run.error}` : "",
        automationId: run.automationId, runId: run.runId,
      };
  return { draft: base, run, attach: { telemetry: true, logs: true } };
}

/* ------------------------------ automations list ------------------------------ */

export type AutomationFilter = "all" | "ui" | "headless";

export function filterAutomations(items: readonly AutomationSummary[], filter: AutomationFilter, search: string): AutomationSummary[] {
  const term = search.trim().toLowerCase();
  return items
    .filter((item) => filter === "all" || item.manifest.kind === filter)
    .filter((item) => !term || [item.manifest.name, item.manifest.id, item.manifest.description, ...item.manifest.tags]
      .some((text) => text.toLowerCase().includes(term)))
    .sort((a, b) => Number(b.manifest.enabled) - Number(a.manifest.enabled) || a.manifest.name.localeCompare(b.manifest.name));
}

export function triggerLabel(trigger: AutomationTrigger): string {
  if (trigger.kind === "manual") return "Manual";
  if (trigger.kind === "webhook") return `Webhook · ${trigger.topicPattern}`;
  return `Cron · ${trigger.expression}${trigger.timezone ? ` (${trigger.timezone})` : ""}`;
}

/** Lowercase slug usable as an automation id (2–64 chars). */
export function slugifyAutomationId(name: string): string {
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return slug.length >= 2 ? slug : `automation-${slug || "new"}`.slice(0, 64);
}

/* ------------------------------ lint ------------------------------ */

export interface LintWarning { severity: "error" | "warn"; line?: number; message: string }

/** Strip comments and string / template literal contents, keeping line breaks so line numbers survive. */
function stripCode(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === "/" && next === "/") { while (i < code.length && code[i] !== "\n") i++; continue; }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) { if (code[i] === "\n") out += "\n"; i++; }
      i += 2;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      const quote = ch;
      out += quote;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "\n") { if (quote !== "`") break; out += "\n"; }
        i++;
      }
      out += quote;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/**
 * Lightweight pre-save checks: unbalanced brackets, a missing default export,
 * and MCP calls inside loops (the classic client-side N+1).
 */
export function lintAutomationCode(code: string, kind: "headless" | "ui" = "headless"): LintWarning[] {
  const warnings: LintWarning[] = [];
  if (!code.trim()) return [{ severity: "error", message: "Automation code is empty." }];
  const stripped = stripCode(code);
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const stack: { ch: string; index: number }[] = [];
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (ch === "(" || ch === "[" || ch === "{") stack.push({ ch, index: i });
    else if (ch in pairs) {
      const open = stack.pop();
      if (!open || open.ch !== pairs[ch]) {
        warnings.push({ severity: "error", line: lineAt(stripped, i), message: `Syntax: unexpected "${ch}".` });
        break;
      }
    }
  }
  if (!warnings.length && stack.length) {
    const open = stack.at(-1)!;
    warnings.push({ severity: "error", line: lineAt(stripped, open.index), message: `Syntax: "${open.ch}" is never closed.` });
  }
  if (!/export\s+default\b/.test(stripped)) warnings.push({ severity: "warn", message: "No `export default` found; the runner expects `export default defineAutomation({ … })`." });
  if (kind === "ui" && !/\brender\b/.test(stripped)) warnings.push({ severity: "warn", message: "UI automations should define `render(ctx, params)`." });

  const loop = /\b(for\s*\(|while\s*\(|\.(?:map|forEach|flatMap|filter|reduce)\s*\()/g;
  const reported = new Set<number>();
  for (const match of stripped.matchAll(loop)) {
    const start = match.index ?? 0;
    const open = stripped.indexOf("{", start);
    if (open < 0) continue;
    let depth = 0;
    let end = open;
    for (; end < stripped.length; end++) {
      if (stripped[end] === "{") depth++;
      else if (stripped[end] === "}" && --depth === 0) break;
    }
    const body = stripped.slice(open, end);
    const call = body.search(/\b(?:ctx\.)?mcp\.(?:call|tool|callTool)\s*\(/);
    if (call >= 0) {
      const line = lineAt(stripped, open + call);
      if (!reported.has(line)) {
        reported.add(line);
        warnings.push({ severity: "warn", line, message: "Possible N+1: MCP call inside a loop. Prefer one batched tool call (e.g. pass all ids at once)." });
      }
    }
  }
  return warnings;
}

/* ------------------------------ starter templates ------------------------------ */

export interface AutomationTemplate { id: string; name: string; description: string; build: (id: string, name: string) => AutomationSource }

const manifestBase = (id: string, name: string) => ({
  id, name, version: "1.0.0", enabled: true, scope: "personal" as const, entryFile: "index.ts", tags: [] as string[], requiredMcps: [] as string[],
  budget: { maxMcpCalls: 20, maxCallsPerTool: 5, maxDurationMs: 30_000, maxRowsReturned: 5_000, blockOnNPlusOne: false },
});

const STRUCTURED_UI_CODE = `// Structured UI App: an ActiveAdmin-style list + detail screen drawn by Helm's UI Kit.
export async function render(ctx) {
  const params = ctx.params ?? {};
  const page = Number(params.page ?? 0);
  const pageSize = 25;
  // One batched call: never call a tool per row (N+1).
  const result = await ctx.mcp.call("backend", "list_records", {
    search: params.q ?? "", status: params.status ?? undefined, offset: page * pageSize, limit: pageSize,
  });
  return {
    title: "Records",
    blocks: [
      { type: "header", title: "Records", subtitle: "Live from the backend MCP", badges: [{ label: "Admin", tone: "accent" }] },
      { type: "metrics", items: [
        { label: "Total", value: result.total },
        { label: "Active", value: result.active, tone: "ok" },
        { label: "Flagged", value: result.flagged, tone: "warn" },
      ] },
      { type: "filters", fields: [
        { name: "q", label: "Search", type: "text", placeholder: "Name or email" },
        { name: "status", label: "Status", type: "select", options: [
          { label: "Active", value: "active" }, { label: "Deactivated", value: "deactivated" },
        ] },
      ], values: params },
      { type: "table", title: "Results", rowIdKey: "id", detailAction: "open",
        columns: [
          { key: "id", label: "ID", kind: "mono" },
          { key: "name", label: "Name" },
          { key: "status", label: "Status", kind: "badge" },
          { key: "updated_at", label: "Updated", kind: "date" },
        ],
        rows: result.items,
        pagination: { page, pageSize, total: result.total },
        rowActions: [{ id: "deactivate", label: "Deactivate", action: "deactivate", tone: "danger",
          confirm: { title: "Deactivate record?", message: "This takes effect immediately.", confirmLabel: "Deactivate" } }],
      },
    ],
  };
}

export async function onAction(action, payload, ctx) {
  if (action === "deactivate") {
    await ctx.mcp.call("backend", "deactivate_record", { id: payload.rowId });
    return { toast: { tone: "ok", message: "Record deactivated" } };
  }
}
`;

const WEBHOOK_CODE = `// Runs when Helm Hub receives a matching webhook (e.g. POST <webhook URL>/noscrubs/scrubber.deactivated).
export async function run(ctx) {
  const event = ctx.event; // { topic, payload, headers }
  ctx.log.info(\`Received \${event?.topic}\`);
  const id = event?.payload?.id;
  if (!id) return { skipped: true };
  const record = await ctx.mcp.call("backend", "get_record", { id });
  await ctx.mcp.call("slack", "post_message", {
    channel: "#alerts",
    text: \`⚠️ \${record.name} was deactivated by \${event.payload.actor ?? "someone"}\`,
  });
  return { notified: true };
}
`;

const SCHEDULED_CODE = `// Scheduled report: one aggregate query, one message.
export async function run(ctx) {
  const stats = await ctx.mcp.call("backend", "daily_stats", { days: 1 });
  const lines = stats.rows.map((row) => \`• \${row.label}: \${row.value}\`).join("\\n");
  await ctx.mcp.call("slack", "post_message", { channel: "#daily-report", text: \`Daily report\\n\${lines}\` });
  return { rows: stats.rows.length };
}
`;

const SANDBOX_CODE = `// Data for the custom sandboxed UI (ui.html). Read it there as window.helmApp.initialData.
export async function render(ctx) {
  const params = ctx.params ?? {};
  const result = await ctx.mcp.call("backend", "list_records", { limit: 50, search: params.q ?? "" });
  return { initialData: { items: result.items, total: result.total } };
}

export async function onAction(action, payload, ctx) {
  if (action === "archive") {
    await ctx.mcp.call("backend", "archive_record", { id: payload.id });
    return { data: { archived: payload.id } };
  }
}
`;

const SANDBOX_UI = `<!-- Runs in a locked-down iframe: no network, no Helm APIs except window.helmApp. -->
<style>
  body { font: 13px/1.5 system-ui, sans-serif; margin: 16px; color: #e5e7eb; background: transparent; }
  li { display: flex; gap: 8px; align-items: center; padding: 6px 0; border-bottom: 1px solid #ffffff14; }
  button { font: inherit; padding: 2px 10px; border-radius: 6px; border: 1px solid #ffffff26; background: #ffffff0d; color: inherit; }
</style>
<h2 id="title">Records</h2>
<ul id="list"></ul>
<script>
  const { initialData, callAction, refresh, toast } = window.helmApp;
  function draw(data) {
    document.getElementById("title").textContent = \`Records (\${data.total})\`;
    const list = document.getElementById("list");
    list.replaceChildren(...data.items.map((item) => {
      const li = document.createElement("li");
      li.textContent = item.name;
      const btn = document.createElement("button");
      btn.textContent = "Archive";
      btn.onclick = async () => { await callAction("archive", { id: item.id }); toast("Archived", "ok"); draw((await refresh({})).data); };
      li.append(btn);
      return li;
    }));
  }
  draw(initialData);
</script>
`;

export const AUTOMATION_TEMPLATES: AutomationTemplate[] = [
  {
    id: "structured-ui", name: "Structured screen",
    description: "Metrics, filters, a paginated table with row actions and a detail view, drawn by Helm's UI Kit.",
    build: (id, name) => ({
      manifest: { ...manifestBase(id, name), description: "Admin list + detail screen backed by an MCP server.", kind: "ui", uiMode: "structured",
        triggers: [{ kind: "manual" }], requiredMcps: ["backend"] },
      code: STRUCTURED_UI_CODE,
    }),
  },
  {
    id: "webhook-alert", name: "Webhook alert",
    description: "Runs headless when a Hub webhook topic matches, enriches the event, and posts an alert.",
    build: (id, name) => ({
      manifest: { ...manifestBase(id, name), description: "Alert on matching webhook events.", kind: "headless",
        triggers: [{ kind: "webhook", topicPattern: "noscrubs.scrubber.*", dedupe: "once_globally" }], requiredMcps: ["backend", "slack"] },
      code: WEBHOOK_CODE,
    }),
  },
  {
    id: "scheduled-report", name: "Scheduled report",
    description: "Runs on a cron schedule, aggregates one query, and posts a summary.",
    build: (id, name) => ({
      manifest: { ...manifestBase(id, name), description: "Daily summary report.", kind: "headless",
        triggers: [{ kind: "cron", expression: "0 9 * * 1-5" }, { kind: "manual" }], requiredMcps: ["backend", "slack"] },
      code: SCHEDULED_CODE,
    }),
  },
  {
    id: "sandbox-ui", name: "Sandboxed custom UI",
    description: "Your own HTML and JS in a locked-down frame that talks to its script via window.helmApp.",
    build: (id, name) => ({
      manifest: { ...manifestBase(id, name), description: "Custom UI in a sandboxed frame.", kind: "ui", uiMode: "sandbox",
        uiEntryFile: "ui.html", triggers: [{ kind: "manual" }], requiredMcps: ["backend"] },
      code: SANDBOX_CODE,
      uiCode: SANDBOX_UI,
    }),
  },
];
