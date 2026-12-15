import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Flag, Gauge, Info, RotateCcw, SlidersHorizontal,
} from "lucide-react";
import type { AutomationRunTelemetry, AutomationUiActionDef, AutomationUiBlock, AutomationUiField, AutomationUiSpec, AutomationUiTone } from "@helm/protocol";
import {
  actionButtonClass, badgeTone, coerceFieldValues, dispatchUiAction, fieldDefaults, formatCell, nPlusOneIssueDraft, nPlusOneTone, pageInfo,
  rowActionPayload, sortRows, telemetryParts, uiTone, uiToneBg, uiToneSoft, uiToneText, validateFields,
  type FieldValues, type IssueContext, type PendingAction, type SortDir,
} from "../lib/automations";
import { IssueReportModal } from "./IssueReportModal";
import { cx, EmptyState, Markdown, Modal, Pill, Spinner } from "./ui";

type Payload = Record<string, unknown>;
export type AutomationActionHandler = (action: string, payload?: Payload) => unknown;

interface RenderCtx {
  request: (pending: PendingAction) => void;
  onParamsChange: (params: Payload) => unknown;
  params: Payload;
  busy: boolean;
}

/* ------------------------------ confirm ------------------------------ */

export function ConfirmActionModal({ pending, onConfirm, onCancel }: { pending: PendingAction; onConfirm: () => void; onCancel: () => void }) {
  const confirm = pending.def.confirm;
  return <Modal title={confirm?.title ?? pending.def.label} width={420} onClose={onCancel}>
    <p className="text-sm text-fg-2">{confirm?.message ?? `Run “${pending.def.label}”?`}</p>
    <div className="mt-5 flex justify-end gap-2">
      <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      <button type="button" autoFocus className={cx(actionButtonClass({ tone: pending.def.tone ?? "accent" }))} onClick={onConfirm}>
        {confirm?.confirmLabel ?? pending.def.label}</button>
    </div>
  </Modal>;
}

function ActionButtons({ actions, ctx, payload, size = "md" }: { actions?: AutomationUiActionDef[]; ctx: RenderCtx; payload?: (def: AutomationUiActionDef) => Payload | undefined; size?: "sm" | "md" }) {
  if (!actions?.length) return null;
  return <div className="flex flex-wrap items-center gap-1.5">
    {actions.map((def) => <button key={def.id} type="button" disabled={ctx.busy}
      className={cx(actionButtonClass(def), size === "sm" && "h-6 px-2 text-xs")}
      onClick={(event) => { event.stopPropagation(); ctx.request({ def, payload: payload?.(def) ?? def.payload }); }}>{def.label}</button>)}
  </div>;
}

/* ------------------------------ fields ------------------------------ */

export function FieldInput({ field, value, onChange, error, compact = false }: {
  field: AutomationUiField; value: unknown; onChange: (value: unknown) => void; error?: string; compact?: boolean;
}) {
  const id = `automation-field-${field.name}`;
  const common = { id, name: field.name, "aria-invalid": !!error || undefined, "aria-required": field.required || undefined };
  const text = value === undefined || value === null ? "" : String(value);
  const control = field.type === "boolean"
    ? <label className={cx("flex items-center gap-2 text-sm text-fg", compact ? "h-8" : "")}>
        <input type="checkbox" {...common} checked={!!value} className="size-3.5 accent-[var(--c-fg-2)]" onChange={(e) => onChange(e.target.checked)} />
        {field.label}
      </label>
    : field.type === "select"
    ? <select {...common} className="field" value={text} onChange={(e) => onChange(e.target.value)}>
        <option value="">{field.placeholder ?? (field.required ? "Choose…" : "Any")}</option>
        {field.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    : field.type === "textarea"
    ? <textarea {...common} className="field min-h-[84px]" value={text} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} />
    : <input {...common} className={cx("field", field.type === "number" && "tnum")} type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"}
        value={text} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} />;
  if (field.type === "boolean") return <div className="flex flex-col gap-1">{control}{error && <span className="text-2xs text-bad">{error}</span>}</div>;
  return <label htmlFor={id} className="label min-w-0">
    <span>{field.label}{field.required && <span className="text-bad" aria-hidden> *</span>}</span>
    {control}
    {error && <span className="text-2xs font-normal text-bad">{error}</span>}
  </label>;
}

/* ------------------------------ blocks ------------------------------ */

function HeaderBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "header" }>; ctx: RenderCtx }) {
  return <header className="flex flex-wrap items-start gap-3">
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold tracking-[-0.01em] text-fg">{block.title}</h2>
        {block.badges?.map((badge) => <Pill key={badge.label} tone={uiTone(badge.tone)}>{badge.label}</Pill>)}
      </div>
      {block.subtitle && <p className="mt-0.5 text-sm text-fg-3">{block.subtitle}</p>}
    </div>
    <ActionButtons actions={block.actions} ctx={ctx} />
  </header>;
}

export function MetricCard({ label, value, delta, tone }: { label: string; value: string | number; delta?: string; tone?: AutomationUiTone }) {
  return <div className="card relative flex min-w-0 flex-col gap-1 overflow-hidden px-4 py-3.5">
    <span aria-hidden className={cx("absolute inset-y-0 left-0 w-[3px]", tone ? uiToneBg(tone) : "bg-transparent")} />
    <span className="truncate text-xs text-fg-3">{label}</span>
    <span className="truncate text-[24px] leading-8 font-semibold tracking-[-0.02em] text-fg tnum" title={String(value)}>
      {typeof value === "number" ? formatCell(value, "number") : value}</span>
    {delta && <span className={cx("truncate text-2xs tnum", tone ? uiToneText(tone) : "text-fg-3")}>{delta}</span>}
  </div>;
}

function MetricsBlock({ block }: { block: Extract<AutomationUiBlock, { type: "metrics" }> }) {
  return <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
    {block.items.map((item) => <MetricCard key={item.label} {...item} />)}
  </div>;
}

function FiltersBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "filters" }>; ctx: RenderCtx }) {
  const defaults = useMemo(() => fieldDefaults(block.fields), [block.fields]);
  const [values, setValues] = useState<FieldValues>(() => fieldDefaults(block.fields, { ...block.values, ...pick(ctx.params, block.fields) }));
  const apply = (next: FieldValues) => ctx.onParamsChange({ ...ctx.params, ...emptyFilters(block.fields), ...coerceFieldValues(block.fields, next), page: 0 });
  return <form role="search" aria-label="Filters" className="card flex flex-wrap items-end gap-3 px-4 py-3"
    onSubmit={(event) => { event.preventDefault(); void apply(values); }}>
    <SlidersHorizontal size={14} className="mb-2 shrink-0 text-fg-3" aria-hidden />
    {block.fields.map((field) => <div key={field.name} className={cx("min-w-[140px] flex-1", field.type === "boolean" && "flex-none")}>
      <FieldInput compact field={field} value={values[field.name]} onChange={(value) => setValues((prev) => ({ ...prev, [field.name]: value }))} />
    </div>)}
    <div className="flex items-center gap-1.5">
      <button type="button" className="btn btn-ghost" disabled={ctx.busy} onClick={() => { setValues(defaults); void apply(defaults); }}>
        <RotateCcw size={12} /> Reset</button>
      <button type="submit" className="btn btn-primary" disabled={ctx.busy}>{block.submitLabel ?? "Apply"}</button>
    </div>
  </form>;
}

const pick = (params: Payload, fields: readonly AutomationUiField[]) =>
  Object.fromEntries(fields.filter((field) => params[field.name] !== undefined).map((field) => [field.name, params[field.name]]));
const emptyFilters = (fields: readonly AutomationUiField[]) => Object.fromEntries(fields.map((field) => [field.name, undefined]));

function TableCell({ value, kind }: { value: unknown; kind?: string }) {
  if (kind === "badge") return value === null || value === undefined || value === "" ? <span className="text-fg-3">—</span>
    : <Pill tone={badgeTone(value)}>{formatCell(value)}</Pill>;
  if (kind === "mono") return <span className="font-mono text-xs text-fg-2">{formatCell(value)}</span>;
  if (kind === "number") return <span className="tnum">{formatCell(value, "number")}</span>;
  if (kind === "date") return <span className="text-fg-2 tnum">{formatCell(value, "date")}</span>;
  return <>{formatCell(value)}</>;
}

export function TableBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "table" }>; ctx: RenderCtx }) {
  const [sort, setSort] = useState<{ key?: string; dir: SortDir }>({ dir: "asc" });
  const rows = useMemo(() => sortRows(block.rows, sort.key, sort.dir), [block.rows, sort]);
  const rowIdKey = block.rowIdKey ?? "id";
  const paging = block.pagination && pageInfo(block.pagination);
  const openRow = (row: Payload) => block.detailAction && ctx.request({ def: { label: "Open", action: block.detailAction }, payload: row });
  return <section className="card flex min-w-0 flex-col overflow-hidden" aria-label={block.title ?? "Table"}>
    {block.title && <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
      <h3 className="text-sm font-semibold text-fg">{block.title}</h3>
      {block.pagination && <span className="text-2xs text-fg-3 tnum">{formatCell(block.pagination.total, "number")} total</span>}
    </header>}
    {rows.length ? <div className="overflow-x-auto"><table className="w-full text-sm">
      <thead><tr className="border-b border-line text-left text-2xs tracking-wide text-fg-3 uppercase">
        {block.columns.map((column) => {
          const active = sort.key === column.key;
          return <th key={column.key} scope="col" aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
            className={cx("px-4 py-2 font-medium", column.kind === "number" && "text-right")}>
            <button type="button" className={cx("inline-flex items-center gap-1 uppercase hover:text-fg-2", active && "text-fg-2")}
              onClick={() => setSort((prev) => ({ key: column.key, dir: prev.key === column.key && prev.dir === "asc" ? "desc" : "asc" }))}>
              {column.label}{active ? sort.dir === "asc" ? <ArrowUp size={10} /> : <ArrowDown size={10} /> : <ArrowUpDown size={10} className="opacity-40" />}
            </button>
          </th>;
        })}
        {block.rowActions?.length ? <th className="px-4 py-2"><span className="sr-only">Actions</span></th> : null}
      </tr></thead>
      <tbody>{rows.map((row, index) => <tr key={String(row[rowIdKey] ?? index)}
        className={cx("group border-b border-line last:border-0 hover:bg-hover", block.detailAction && "cursor-pointer")}
        tabIndex={block.detailAction ? 0 : undefined} data-row-id={String(row[rowIdKey] ?? index)}
        onClick={() => openRow(row)} onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) openRow(row); }}>
        {block.columns.map((column) => <td key={column.key} className={cx("max-w-[320px] truncate px-4 py-2.5", column.kind === "number" && "text-right")}>
          <TableCell value={row[column.key]} kind={column.kind} /></td>)}
        {block.rowActions?.length ? <td className="px-4 py-1.5 text-right">
          <div className="flex justify-end"><ActionButtons size="sm" actions={block.rowActions} ctx={ctx} payload={(def) => rowActionPayload(def, row, rowIdKey)} /></div>
        </td> : null}
      </tr>)}</tbody>
    </table></div> : <EmptyState compact title={block.emptyMessage ?? "No rows"} />}
    {block.pagination && paging && <footer className="flex items-center gap-2 border-t border-line px-4 py-2 text-xs text-fg-3">
      <span className="tnum">{paging.from}–{paging.to} of {formatCell(block.pagination.total, "number")}</span>
      <span className="ml-auto tnum">Page {paging.page + 1} of {paging.pages}</span>
      <button type="button" className="icon-btn size-6" aria-label="Previous page" disabled={!paging.hasPrev || ctx.busy}
        onClick={() => void ctx.onParamsChange({ ...ctx.params, page: paging.page - 1, pageSize: block.pagination!.pageSize })}><ChevronLeft size={13} /></button>
      <button type="button" className="icon-btn size-6" aria-label="Next page" disabled={!paging.hasNext || ctx.busy}
        onClick={() => void ctx.onParamsChange({ ...ctx.params, page: paging.page + 1, pageSize: block.pagination!.pageSize })}><ChevronRight size={13} /></button>
    </footer>}
  </section>;
}

function DetailBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "detail" }>; ctx: RenderCtx }) {
  return <section className="card flex min-w-0 flex-col overflow-hidden" aria-label={block.title}>
    <header className="flex flex-wrap items-start gap-3 border-b border-line px-4 py-3">
      <div className="min-w-0 flex-1"><h3 className="text-sm font-semibold text-fg">{block.title}</h3>
        {block.subtitle && <p className="text-xs text-fg-3">{block.subtitle}</p>}</div>
      <ActionButtons size="sm" actions={block.actions} ctx={ctx} />
    </header>
    <dl className="grid grid-cols-1 gap-x-6 gap-y-2.5 px-4 py-3 md:grid-cols-2">
      {block.fields.map((field) => <div key={field.label} className="grid min-w-0 grid-cols-[120px_minmax(0,1fr)] items-baseline gap-2">
        <dt className="truncate text-xs text-fg-3">{field.label}</dt>
        <dd className={cx("min-w-0 text-sm break-words text-fg selectable", field.mono && "font-mono text-xs")}>{formatCell(field.value)}</dd>
      </div>)}
    </dl>
  </section>;
}

function FormBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "form" }>; ctx: RenderCtx }) {
  const [values, setValues] = useState<FieldValues>(() => fieldDefaults(block.fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = validateFields(block.fields, values);
    setErrors(found);
    if (Object.keys(found).length) return;
    ctx.request({ def: { label: block.submitLabel ?? "Submit", action: block.action, confirm: block.confirm, tone: "accent" }, payload: coerceFieldValues(block.fields, values) });
  };
  return <form className="card flex flex-col gap-3 px-4 py-4" aria-label={block.title ?? "Form"} noValidate onSubmit={submit}>
    {(block.title || block.description) && <div>
      {block.title && <h3 className="text-sm font-semibold text-fg">{block.title}</h3>}
      {block.description && <p className="text-xs text-fg-3">{block.description}</p>}
    </div>}
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      {block.fields.map((field) => <div key={field.name} className={cx(field.type === "textarea" && "md:col-span-2")}>
        <FieldInput field={field} value={values[field.name]} error={errors[field.name]}
          onChange={(value) => { setValues((prev) => ({ ...prev, [field.name]: value })); setErrors((prev) => { const { [field.name]: _, ...rest } = prev; return rest; }); }} />
      </div>)}
    </div>
    <div className="flex justify-end"><button type="submit" className="btn btn-primary" disabled={ctx.busy}>{block.submitLabel ?? "Submit"}</button></div>
  </form>;
}

/* ------------------------------ charts ------------------------------ */

const CHART_W = 600;
const CHART_H = 200;
const PAD = { top: 12, right: 12, bottom: 26, left: 44 };

const shortNumber = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

/** Chart points with numeric y; non-numeric rows are dropped. */
export function chartPoints(data: readonly Payload[], xKey: string, yKey: string) {
  return data.flatMap((row) => {
    const y = typeof row[yKey] === "number" ? row[yKey] as number : Number(row[yKey]);
    return Number.isFinite(y) ? [{ x: String(row[xKey] ?? ""), y }] : [];
  });
}

export function AutomationChart({ block }: { block: Extract<AutomationUiBlock, { type: "chart" }> }) {
  const [hover, setHover] = useState<number>();
  const points = useMemo(() => chartPoints(block.data, block.xKey, block.yKey), [block.data, block.xKey, block.yKey]);
  const suffix = block.valueSuffix ?? "";
  if (!points.length) return <section className="card"><EmptyState compact title={block.title ?? "No chart data"} /></section>;
  const sparkline = block.chartType === "sparkline";
  const width = sparkline ? 240 : CHART_W;
  const height = sparkline ? 48 : CHART_H;
  const pad = sparkline ? { top: 4, right: 4, bottom: 4, left: 4 } : PAD;
  const max = Math.max(0, ...points.map((p) => p.y));
  const min = Math.min(0, ...points.map((p) => p.y));
  const range = max - min || 1;
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const yPos = (y: number) => pad.top + plotH - ((y - min) / range) * plotH;
  const step = plotW / points.length;
  const xPos = (index: number) => block.chartType === "bar" ? pad.left + step * index + step / 2
    : pad.left + (points.length === 1 ? plotW / 2 : (plotW * index) / (points.length - 1));
  const path = points.map((p, i) => `${i ? "L" : "M"}${xPos(i).toFixed(1)},${yPos(p.y).toFixed(1)}`).join(" ");
  const labelEvery = Math.max(1, Math.ceil(points.length / 6));
  const active = hover !== undefined ? points[hover] : undefined;
  const ticks = [max, (max + min) / 2, min];
  const svg = <svg viewBox={`0 0 ${width} ${height}`} role="img" className={cx("block w-full", sparkline ? "h-12" : "h-auto")}
    aria-label={`${block.title ?? "Chart"}: ${points.length} points, max ${shortNumber.format(max)}${suffix}`} onMouseLeave={() => setHover(undefined)}>
    {!sparkline && ticks.map((tick, i) => <g key={i}>
      <line x1={pad.left} x2={width - pad.right} y1={yPos(tick)} y2={yPos(tick)} stroke="var(--c-line)" strokeDasharray={i === 2 ? undefined : "3 3"} />
      <text x={pad.left - 6} y={yPos(tick) + 3.5} textAnchor="end" fontSize="10" fill="var(--c-fg-3)">{shortNumber.format(tick)}{suffix}</text>
    </g>)}
    {block.chartType === "bar"
      ? points.map((p, i) => {
          const barW = Math.max(2, step * 0.62);
          const y0 = yPos(Math.max(0, min));
          const y1 = yPos(p.y);
          return <rect key={i} x={xPos(i) - barW / 2} y={Math.min(y0, y1)} width={barW} height={Math.max(1, Math.abs(y0 - y1))} rx={2}
            fill={hover === i ? "var(--c-fg)" : "var(--c-info)"} opacity={hover === undefined || hover === i ? 0.9 : 0.45}
            onMouseEnter={() => setHover(i)}><title>{`${p.x}: ${p.y}${suffix}`}</title></rect>;
        })
      : <>
          <path d={`${path} L${xPos(points.length - 1).toFixed(1)},${yPos(Math.max(0, min)).toFixed(1)} L${xPos(0).toFixed(1)},${yPos(Math.max(0, min)).toFixed(1)} Z`}
            fill="var(--c-info-soft)" stroke="none" />
          <path d={path} fill="none" stroke="var(--c-info)" strokeWidth={sparkline ? 1.5 : 2} strokeLinejoin="round" strokeLinecap="round" />
          {points.map((p, i) => <circle key={i} cx={xPos(i)} cy={yPos(p.y)} r={hover === i ? 4 : sparkline ? 0 : 2.5} fill="var(--c-info)" stroke="var(--c-surface)" strokeWidth={1.5} />)}
          {/* Invisible hit areas so hover works anywhere along the x axis. */}
          {points.map((p, i) => <rect key={`hit-${i}`} x={xPos(i) - plotW / Math.max(1, points.length - 1) / 2} y={pad.top} width={plotW / Math.max(1, points.length - 1)} height={plotH}
            fill="transparent" onMouseEnter={() => setHover(i)}><title>{`${p.x}: ${p.y}${suffix}`}</title></rect>)}
        </>}
    {!sparkline && points.map((p, i) => i % labelEvery === 0 && <text key={`x-${i}`} x={xPos(i)} y={height - 8} textAnchor="middle" fontSize="10" fill="var(--c-fg-3)">
      {p.x.length > 12 ? `${p.x.slice(0, 11)}…` : p.x}</text>)}
  </svg>;
  return <section className="card flex min-w-0 flex-col gap-2 px-4 py-3" aria-label={block.title ?? "Chart"}>
    <header className="flex min-h-5 items-center gap-2">
      {block.title && <h3 className="text-sm font-semibold text-fg">{block.title}</h3>}
      <span className="ml-auto text-xs text-fg-2 tnum" aria-live="polite">
        {active ? <><span className="text-fg-3">{active.x}</span> · <span className="font-medium text-fg">{formatCell(active.y, "number")}{suffix}</span></>
          : sparkline ? <span className="font-medium text-fg">{formatCell(points.at(-1)!.y, "number")}{suffix}</span> : null}
      </span>
    </header>
    {svg}
  </section>;
}

/* ------------------------------ alert ------------------------------ */

const alertIcon: Record<AutomationUiTone, ReactNode> = {
  neutral: <Info size={14} />, accent: <Info size={14} />, ok: <CircleCheck size={14} />, warn: <AlertTriangle size={14} />, danger: <CircleAlert size={14} />,
};

export function AlertBlock({ tone, title, message }: { tone: AutomationUiTone; title?: string; message: string }) {
  return <div role={tone === "danger" || tone === "warn" ? "alert" : "note"} className={cx("flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5", uiToneSoft(tone))}>
    <span className={cx("mt-0.5 shrink-0", uiToneText(tone))}>{alertIcon[tone]}</span>
    <div className="min-w-0 text-sm">
      {title && <p className="font-medium text-fg">{title}</p>}
      <p className="text-fg-2 selectable">{message}</p>
    </div>
  </div>;
}

/* ------------------------------ telemetry strip ------------------------------ */

/** Compact `MCP calls · SQL queries · rows · duration` footer with N+1 warnings and a one-click Flag Issue. */
export function TelemetryStrip({ telemetry, durationMs, onFlagIssue }: {
  telemetry: AutomationRunTelemetry; durationMs?: number; onFlagIssue?: () => void;
}) {
  const warnings = telemetry.nPlusOneWarnings;
  const tone = nPlusOneTone(warnings);
  return <footer aria-label="Run telemetry" className={cx("rounded-lg border text-xs",
    tone === "bad" ? "border-[color-mix(in_srgb,var(--c-bad)_35%,transparent)] bg-bad-soft" : tone === "warn" ? "border-[color-mix(in_srgb,var(--c-warn)_35%,transparent)] bg-warn-soft" : "border-line bg-field")}>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
      <Gauge size={13} className="shrink-0 text-fg-3" aria-hidden />
      <span className="text-fg-2 tnum">{telemetryParts(telemetry, durationMs).join(" · ")}</span>
      {tone && <span className={cx("flex items-center gap-1 font-medium", tone === "bad" ? "text-bad" : "text-warn")}>
        <AlertTriangle size={12} /> {warnings.length} N+1 {warnings.length === 1 ? "warning" : "warnings"}</span>}
      {onFlagIssue && <button type="button" className="btn btn-ghost ml-auto h-6 px-2 text-xs" onClick={onFlagIssue}><Flag size={11} /> Flag Issue</button>}
    </div>
    {warnings.length > 0 && <details className="border-t border-line px-3 py-2">
      <summary className="cursor-default text-fg-2 select-none">N+1 details</summary>
      <ul className="mt-1.5 flex flex-col gap-1">
        {warnings.map((warning, index) => <li key={index} className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-mono text-fg">{warning.serverId}/{warning.tool}</span>
          <span className={cx("tnum font-medium", warning.count >= 25 ? "text-bad" : "text-warn")}>{warning.count}×</span>
          <span className="text-fg-3">{warning.source === "server_meta" ? "reported by server" : "client loop"}</span>
          <span className="basis-full text-fg-2 selectable">{warning.message}</span>
        </li>)}
      </ul>
    </details>}
  </footer>;
}

/* ------------------------------ renderer ------------------------------ */

function Block({ block, ctx }: { block: AutomationUiBlock; ctx: RenderCtx }) {
  switch (block.type) {
    case "header": return <HeaderBlock block={block} ctx={ctx} />;
    case "metrics": return <MetricsBlock block={block} />;
    case "filters": return <FiltersBlock block={block} ctx={ctx} />;
    case "table": return <TableBlock block={block} ctx={ctx} />;
    case "detail": return <DetailBlock block={block} ctx={ctx} />;
    case "form": return <FormBlock block={block} ctx={ctx} />;
    case "chart": return <AutomationChart block={block} />;
    case "markdown": return <div className="card px-4 py-3"><Markdown content={block.content} /></div>;
    case "alert": return <AlertBlock tone={block.tone} title={block.title} message={block.message} />;
  }
}

/** Renders a structured `AutomationUiSpec` with Helm's UI Kit. */
export function AppUiRenderer({ spec, telemetry, durationMs, runId, automationId, automationName, params = {}, busy = false, error, onAction, onParamsChange, onFlagIssue }: {
  spec: AutomationUiSpec; telemetry?: AutomationRunTelemetry; durationMs?: number; runId?: string; automationId?: string; automationName?: string;
  params?: Payload; busy?: boolean; error?: string | null;
  onAction: AutomationActionHandler; onParamsChange: (params: Payload) => unknown;
  /** Flag Issue from the telemetry strip; when omitted the renderer opens its own IssueReportModal. */
  onFlagIssue?: (context: IssueContext) => void;
}) {
  const [pending, setPending] = useState<PendingAction>();
  const [flag, setFlag] = useState<IssueContext>();
  const ctx: RenderCtx = {
    busy, params, onParamsChange,
    request: (next) => dispatchUiAction(next, { confirm: setPending, run: onAction }),
  };
  const flagIssue = telemetry && (() => {
    const context: IssueContext = {
      draft: telemetry.nPlusOneWarnings.length
        ? nPlusOneIssueDraft({ warnings: telemetry.nPlusOneWarnings, automationId, automationName, runId })
        : { kind: "automation_bug", severity: "medium", title: `${automationName ?? spec.title}: `, ...(automationId && { automationId }), ...(runId && { runId }) },
      telemetry, attach: { telemetry: true },
    };
    if (onFlagIssue) onFlagIssue(context); else setFlag(context);
  });
  const hasHeader = spec.blocks[0]?.type === "header";
  return <div className={cx("flex min-w-0 flex-col gap-4", busy && "opacity-70 transition-opacity")} aria-busy={busy || undefined}>
    {!hasHeader && <header className="flex items-center gap-2">
      <div className="min-w-0 flex-1"><h2 className="text-lg font-semibold tracking-[-0.01em] text-fg">{spec.title}</h2>
        {spec.subtitle && <p className="text-sm text-fg-3">{spec.subtitle}</p>}</div>
      {busy && <Spinner />}
    </header>}
    {error && <AlertBlock tone="danger" title="App error" message={error} />}
    {spec.blocks.map((block, index) => <Block key={`${block.type}-${index}`} block={block} ctx={ctx} />)}
    {telemetry && <TelemetryStrip telemetry={telemetry} durationMs={durationMs} onFlagIssue={flagIssue} />}
    {pending && <ConfirmActionModal pending={pending} onCancel={() => setPending(undefined)}
      onConfirm={() => { const next = pending; setPending(undefined); void onAction(next.def.action, next.payload); }} />}
    {flag && <IssueReportModal context={flag} onClose={() => setFlag(undefined)} />}
  </div>;
}
