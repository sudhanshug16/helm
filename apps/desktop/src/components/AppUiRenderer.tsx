import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Flag, Gauge, Info, RotateCcw, Search, SlidersHorizontal,
} from "lucide-react";
import type { AutomationRunTelemetry, AutomationUiActionDef, AutomationUiBlock, AutomationUiField, AutomationUiSpec, AutomationUiTone } from "@helm/protocol";
import {
  actionButtonClass, badgeTone, coerceFieldValues, dispatchUiAction, fieldDefaults, formatCell, nPlusOneTone, pageInfo,
  rowActionPayload, sortRows, telemetryParts, uiTone, uiToneBg, uiToneSoft, uiToneText, validateFields,
  type FieldValues, type PendingAction, type SortDir,
} from "../lib/automations";
import { formatRemoteFieldValue, useFieldFormDraft, type DraftOwner } from "../lib/drafts";
import { cx, EmptyState, Markdown, Modal, Pill, Spinner } from "./ui";

type Payload = Record<string, unknown>;
export type AutomationActionHandler = (action: string, payload?: Payload) => unknown;

interface RenderCtx {
  request: (pending: PendingAction) => void;
  onParamsChange: (params: Payload) => unknown;
  params: Payload;
  busy: boolean;
  draftKeyPrefix?: string;
  draftOwner?: DraftOwner;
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
        <span className="break-words">{field.label}</span>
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
    <span className="truncate">{field.label}{field.required && <span className="text-bad" aria-hidden> *</span>}</span>
    {control}
    {error && <span className="text-2xs font-normal text-bad">{error}</span>}
  </label>;
}

/* ------------------------------ blocks ------------------------------ */

function HeaderBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "header" }>; ctx: RenderCtx }) {
  return <header className="flex flex-wrap items-start gap-2.5">
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base @min-[480px]:text-lg font-semibold tracking-[-0.01em] text-fg [overflow-wrap:anywhere]">{block.title}</h2>
        {block.badges?.map((badge) => <Pill key={badge.label} tone={uiTone(badge.tone)}>{badge.label}</Pill>)}
      </div>
      {block.subtitle && <p className="mt-0.5 text-sm text-fg-3 [overflow-wrap:anywhere]">{block.subtitle}</p>}
    </div>
    <ActionButtons actions={block.actions} ctx={ctx} />
  </header>;
}

export function MetricCard({ label, value, delta, tone }: { label: string; value: string | number; delta?: string; tone?: AutomationUiTone }) {
  const formatted = typeof value === "number" ? formatCell(value, "number") : value;
  const isNegative = (typeof value === "number" && value < 0) || (typeof value === "string" && /^\s*-\s*\d/.test(value));
  return <div className="card relative flex min-w-0 flex-col gap-1 overflow-hidden px-3.5 py-3 @min-[480px]:px-4 @min-[480px]:py-3.5">
    <span aria-hidden className={cx("absolute inset-y-0 left-0 w-[3px]", tone ? uiToneBg(tone) : "bg-transparent")} />
    <span className="truncate text-xs text-fg-3" title={label}>{label}</span>
    <span
      className={cx(
        "truncate text-[20px] @min-[480px]:text-[24px] leading-7 @min-[480px]:leading-8 font-semibold tracking-[-0.02em] tnum",
        isNegative && !tone ? "text-warn" : "text-fg",
      )}
      title={String(formatted)}
    >
      {formatted}
    </span>
    {delta && <span className={cx("truncate text-2xs tnum", tone ? uiToneText(tone) : "text-fg-3")} title={delta}>{delta}</span>}
  </div>;
}

function MetricsBlock({ block }: { block: Extract<AutomationUiBlock, { type: "metrics" }> }) {
  if (!block.items.length) return <section className="card"><EmptyState compact title="No metrics" /></section>;
  const count = block.items.length;
  const cols = count === 1
    ? "grid-cols-1"
    : count === 2
      ? "grid-cols-1 @min-[380px]:grid-cols-2"
      : count === 3
        ? "grid-cols-1 @min-[380px]:grid-cols-2 @min-[540px]:grid-cols-3"
        : "grid-cols-1 @min-[380px]:grid-cols-2 @min-[600px]:grid-cols-4";
  return <div className={cx("grid gap-2.5 @min-[480px]:gap-3", cols)}>
    {block.items.map((item, idx) => <MetricCard key={`${item.label}-${idx}`} {...item} />)}
  </div>;
}

function FiltersBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "filters" }>; ctx: RenderCtx }) {
  const defaults = useMemo(() => fieldDefaults(block.fields), [block.fields]);
  const [values, setValues] = useState<FieldValues>(() => fieldDefaults(block.fields, { ...block.values, ...pick(ctx.params, block.fields) }));
  const apply = (next: FieldValues) => ctx.onParamsChange({ ...ctx.params, ...emptyFilters(block.fields), ...coerceFieldValues(block.fields, next), page: 0 });
  if (!block.fields.length) return null;
  return <form role="search" aria-label="Filters" className="card flex flex-wrap items-end gap-2.5 px-3.5 py-3 @min-[480px]:gap-3 @min-[480px]:px-4"
    onSubmit={(event) => { event.preventDefault(); void apply(values); }}>
    <SlidersHorizontal size={14} className="mb-2 hidden shrink-0 text-fg-3 @min-[420px]:block" aria-hidden />
    {block.fields.map((field) => <div key={field.name} className={cx("min-w-[130px] flex-1", field.type === "boolean" && "flex-none")}>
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

function humanizeBadgeLabel(value: unknown): string {
  const raw = formatCell(value).trim();
  if (!raw || raw === "—") return raw;
  const words = raw.replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (words === words.toLowerCase() || (words === words.toUpperCase() && /[A-Z]/.test(words))) {
    const low = words.toLowerCase();
    return low.charAt(0).toUpperCase() + low.slice(1);
  }
  return words;
}

function TableCell({ value, kind }: { value: unknown; kind?: string }) {
  if (kind === "badge") return value === null || value === undefined || value === "" ? <span className="text-fg-3">—</span>
    : <Pill tone={badgeTone(value)}>{humanizeBadgeLabel(value)}</Pill>;
  if (kind === "mono") return <span className="font-mono text-xs text-fg-2">{formatCell(value)}</span>;
  if (kind === "number") {
    const n = typeof value === "number" ? value : Number(value);
    const neg = Number.isFinite(n) && n < 0;
    return <span className={cx("whitespace-nowrap tnum", neg && "text-warn")}>{formatCell(value, "number")}</span>;
  }
  if (kind === "date") return <span className="whitespace-nowrap text-fg-2 tnum">{formatCell(value, "date")}</span>;
  return <>{formatCell(value)}</>;
}

const CLIENT_PAGE_SIZE = 20;

export function TableBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "table" }>; ctx: RenderCtx }) {
  const [sort, setSort] = useState<{ key?: string; dir: SortDir }>({ dir: "asc" });
  const [clientPage, setClientPage] = useState(0);
  const [query, setQuery] = useState("");
  const rowIdKey = block.rowIdKey ?? "id";

  // Client-side search + pagination kicks in for large unpaginated tables (e.g. 500 rows in chat).
  const clientPaged = !block.pagination && block.rows.length > CLIENT_PAGE_SIZE;
  const filteredRows = useMemo(() => {
    if (!clientPaged || !query.trim()) return block.rows;
    const needle = query.trim().toLowerCase();
    return block.rows.filter((row) =>
      block.columns.some((col) => formatCell(row[col.key], col.kind).toLowerCase().includes(needle)),
    );
  }, [block.rows, block.columns, clientPaged, query]);

  const sortedRows = useMemo(() => sortRows(filteredRows, sort.key, sort.dir), [filteredRows, sort]);

  const serverPaging = block.pagination && pageInfo(block.pagination);
  const localPaging = clientPaged ? pageInfo({ page: clientPage, pageSize: CLIENT_PAGE_SIZE, total: sortedRows.length }) : undefined;
  const visibleRows = localPaging
    ? sortedRows.slice(localPaging.page * CLIENT_PAGE_SIZE, (localPaging.page + 1) * CLIENT_PAGE_SIZE)
    : sortedRows;

  const openRow = (row: Payload) => block.detailAction && ctx.request({ def: { label: "Open", action: block.detailAction }, payload: row });

  if (!block.columns.length) {
    return <section className="card flex min-w-0 flex-col overflow-hidden" aria-label={block.title ?? "Table"}>
      {block.title && <header className="flex h-10 shrink-0 items-center border-b border-line px-3.5 @min-[480px]:px-4">
        <h3 className="truncate text-sm font-semibold text-fg">{block.title}</h3>
      </header>}
      <EmptyState compact title={block.emptyMessage ?? "No columns"} />
    </section>;
  }

  const showHeader = Boolean(block.title || clientPaged);
  return <section className="card flex min-w-0 flex-col overflow-hidden" aria-label={block.title ?? "Table"}>
    {showHeader && <header className="flex flex-wrap items-center gap-2 border-b border-line px-3.5 py-2.5 @min-[480px]:px-4">
      {block.title && <h3 className="min-w-0 truncate text-sm font-semibold text-fg">{block.title}</h3>}
      {block.pagination
        ? <span className="text-2xs text-fg-3 tnum">{formatCell(block.pagination.total, "number")} total</span>
        : block.rows.length > 0 && <span className="text-2xs text-fg-3 tnum">
            {formatCell(block.rows.length, "number")} {block.rows.length === 1 ? "row" : "rows"}
          </span>}
      {clientPaged && <label className="relative ml-auto flex min-w-[130px] max-w-[220px] flex-1 items-center">
        <Search size={12} className="pointer-events-none absolute left-2.5 text-fg-3" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setClientPage(0); }}
          placeholder="Filter rows…"
          aria-label="Filter table rows"
          className="field h-7 w-full pl-7 pr-2 text-xs"
        />
      </label>}
    </header>}
    {visibleRows.length ? <div className="relative overflow-x-auto"><table className="w-full border-collapse text-xs @min-[480px]:text-sm">
      <thead><tr className="border-b border-line text-left text-2xs tracking-wide text-fg-3 uppercase">
        {block.columns.map((column) => {
          const active = sort.key === column.key;
          return <th key={column.key} scope="col" aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
            className={cx("whitespace-nowrap px-2 py-1.5 font-medium @min-[480px]:px-4 @min-[480px]:py-2", column.kind === "number" && "text-right")}>
            <button type="button" className={cx("inline-flex items-center gap-1 uppercase hover:text-fg-2", active && "text-fg-2")}
              onClick={() => setSort((prev) => ({ key: column.key, dir: prev.key === column.key && prev.dir === "asc" ? "desc" : "asc" }))}>
              {column.label}{active ? sort.dir === "asc" ? <ArrowUp size={10} /> : <ArrowDown size={10} /> : <ArrowUpDown size={10} className="opacity-40" />}
            </button>
          </th>;
        })}
        {block.rowActions?.length ? <th className="px-2.5 py-1.5 @min-[480px]:px-4 @min-[480px]:py-2"><span className="sr-only">Actions</span></th> : null}
      </tr></thead>
      <tbody>{visibleRows.map((row, index) => <tr key={`${String(row[rowIdKey] ?? "")}-${index}`}
        className={cx("group border-b border-line last:border-0 hover:bg-hover", block.detailAction && "cursor-pointer")}
        tabIndex={block.detailAction ? 0 : undefined} data-row-id={String(row[rowIdKey] ?? index)}
        onClick={() => openRow(row)} onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) openRow(row); }}>
        {block.columns.map((column) => {
          const full = formatCell(row[column.key], column.kind);
          const nowrap = column.kind === "number" || column.kind === "date" || column.kind === "badge";
          return <td key={column.key} title={full !== "—" ? full : undefined}
            className={cx(
              "px-2 py-1.5 @min-[480px]:px-4 @min-[480px]:py-2.5",
              nowrap ? "whitespace-nowrap" : "max-w-[110px] @min-[420px]:max-w-[200px] @min-[620px]:max-w-[300px] truncate",
              column.kind === "number" && "text-right",
            )}>
            <TableCell value={row[column.key]} kind={column.kind} /></td>;
        })}
        {block.rowActions?.length ? <td className="whitespace-nowrap px-3 py-1.5 text-right @min-[480px]:px-4">
          <div className="flex justify-end"><ActionButtons size="sm" actions={block.rowActions} ctx={ctx} payload={(def) => rowActionPayload(def, row, rowIdKey)} /></div>
        </td> : null}
      </tr>)}</tbody>
    </table></div> : <EmptyState compact title={query.trim() ? "No matching rows" : (block.emptyMessage ?? "No rows")} />}
    {block.pagination && serverPaging && <footer className="flex flex-wrap items-center gap-2 border-t border-line px-3.5 py-2 text-xs text-fg-3 @min-[480px]:px-4">
      <span className="tnum">{serverPaging.from}–{serverPaging.to} of {formatCell(block.pagination.total, "number")}</span>
      <span className="ml-auto tnum">Page {serverPaging.page + 1} of {serverPaging.pages}</span>
      <button type="button" className="icon-btn size-6" aria-label="Previous page" disabled={!serverPaging.hasPrev || ctx.busy}
        onClick={() => void ctx.onParamsChange({ ...ctx.params, page: serverPaging.page - 1, pageSize: block.pagination!.pageSize })}><ChevronLeft size={13} /></button>
      <button type="button" className="icon-btn size-6" aria-label="Next page" disabled={!serverPaging.hasNext || ctx.busy}
        onClick={() => void ctx.onParamsChange({ ...ctx.params, page: serverPaging.page + 1, pageSize: block.pagination!.pageSize })}><ChevronRight size={13} /></button>
    </footer>}
    {localPaging && <footer className="flex flex-wrap items-center gap-2 border-t border-line px-3.5 py-2 text-xs text-fg-3 @min-[480px]:px-4">
      <span className="tnum">{localPaging.from}–{localPaging.to} of {formatCell(sortedRows.length, "number")}</span>
      <span className="ml-auto tnum">Page {localPaging.page + 1} of {localPaging.pages}</span>
      <button type="button" className="icon-btn size-6" aria-label="Previous page" disabled={!localPaging.hasPrev}
        onClick={() => setClientPage((p) => Math.max(0, p - 1))}><ChevronLeft size={13} /></button>
      <button type="button" className="icon-btn size-6" aria-label="Next page" disabled={!localPaging.hasNext}
        onClick={() => setClientPage((p) => Math.min(localPaging.pages - 1, p + 1))}><ChevronRight size={13} /></button>
    </footer>}
  </section>;
}

function DetailBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "detail" }>; ctx: RenderCtx }) {
  return <section className="card flex min-w-0 flex-col overflow-hidden" aria-label={block.title}>
    <header className="flex flex-wrap items-start gap-2.5 border-b border-line px-3.5 py-3 @min-[480px]:px-4">
      <div className="min-w-0 flex-1"><h3 className="text-sm font-semibold text-fg [overflow-wrap:anywhere]">{block.title}</h3>
        {block.subtitle && <p className="text-xs text-fg-3 [overflow-wrap:anywhere]">{block.subtitle}</p>}</div>
      <ActionButtons size="sm" actions={block.actions} ctx={ctx} />
    </header>
    {block.fields.length ? <dl className="grid grid-cols-1 gap-x-6 gap-y-2.5 px-3.5 py-3 @min-[480px]:px-4 @min-[620px]:grid-cols-2">
      {block.fields.map((field, idx) => <div key={`${field.label}-${idx}`} className="flex min-w-0 flex-col gap-0.5 @min-[400px]:grid @min-[400px]:grid-cols-[116px_minmax(0,1fr)] @min-[400px]:items-baseline @min-[400px]:gap-2">
        <dt className="truncate text-xs text-fg-3" title={field.label}>{field.label}</dt>
        <dd className={cx("min-w-0 text-sm text-fg [overflow-wrap:anywhere] selectable", field.mono && "font-mono text-xs")}>{formatCell(field.value)}</dd>
      </div>)}
    </dl> : <EmptyState compact title="No details" />}
  </section>;
}

function FormBlock({ block, ctx, blockIndex }: { block: Extract<AutomationUiBlock, { type: "form" }>; ctx: RenderCtx; blockIndex: number }) {
  const savedDefaults = useMemo(() => fieldDefaults(block.fields), [block.fields]);
  const draftKey = ctx.draftKeyPrefix ? `${ctx.draftKeyPrefix}.form.${blockIndex}.${block.action}` : undefined;
  const { values, remoteChanges, setField, useRemoteValue, clearSubmitted } = useFieldFormDraft(
    draftKey,
    savedDefaults,
    { ...(ctx.draftOwner ? { owner: ctx.draftOwner } : {}) },
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = validateFields(block.fields, values);
    setErrors(found);
    if (Object.keys(found).length) return;
    const submitted = { ...values };
    ctx.request({ def: { label: block.submitLabel ?? "Submit", action: block.action, confirm: block.confirm, tone: "accent" }, payload: coerceFieldValues(block.fields, values) });
    clearSubmitted(submitted);
  };
  return <form className="card flex flex-col gap-3 px-3.5 py-3.5 @min-[480px]:px-4 @min-[480px]:py-4" aria-label={block.title ?? "Form"} noValidate onSubmit={submit}>
    {(block.title || block.description) && <div>
      {block.title && <h3 className="text-sm font-semibold text-fg [overflow-wrap:anywhere]">{block.title}</h3>}
      {block.description && <p className="text-xs text-fg-3 [overflow-wrap:anywhere]">{block.description}</p>}
    </div>}
    {block.fields.length ? <>
      <div className="grid grid-cols-1 gap-3 @min-[520px]:grid-cols-2">
        {block.fields.map((field) => {
          const hasRemoteChange = Object.prototype.hasOwnProperty.call(remoteChanges, field.name);
          const remoteValue = hasRemoteChange ? remoteChanges[field.name] : undefined;
          return <div key={field.name} className={cx("flex min-w-0 flex-col gap-1", field.type === "textarea" && "@min-[520px]:col-span-2")}>
            <FieldInput field={field} value={values[field.name]} error={errors[field.name]}
              onChange={(value) => { setField(field.name, value); setErrors((prev) => { const { [field.name]: _, ...rest } = prev; return rest; }); }} />
            {hasRemoteChange && (
              <p data-field-remote-change={field.name} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-fg-3">
                <span className="min-w-0 truncate">
                  Updated elsewhere: <span className="font-medium text-fg-2">{formatRemoteFieldValue(remoteValue)}</span>
                </span>
                <button
                  type="button"
                  data-use-remote-value={field.name}
                  className="shrink-0 font-medium text-fg underline-offset-2 hover:underline"
                  onClick={() => useRemoteValue(field.name)}
                >
                  Use it
                </button>
              </p>
            )}
          </div>;
        })}
      </div>
      <div className="flex justify-end"><button type="submit" className="btn btn-primary" disabled={ctx.busy}>{block.submitLabel ?? "Submit"}</button></div>
    </> : <EmptyState compact title="No form fields" />}
  </form>;
}

/* ------------------------------ charts ------------------------------ */

/**
 * Charts follow Tufte + Okabe-Ito colorblind-safe practices:
 * - Positive / primary series: `var(--c-info)` (high-contrast blue in dark & light)
 * - Negative series: `var(--c-warn)` (warm amber/vermilion — Okabe-Ito's canonical colorblind-safe pair with blue, never red vs green)
 * - Direct value labels on bars and key line points (first, last, min, max), no needless gridlines
 * - Automatic horizontal bar chart when > 10 categories or long category labels (keeps 30 categories crisp at 360px!)
 * - Clean single-point callout instead of a degenerate 0-length line
 */
const CHART_W = 600;
const CHART_H = 216;
const COLOR_POS = "var(--c-info)";
const COLOR_NEG = "var(--c-warn)";

const shortNumber = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const formatCompactVal = (y: number, suffix: string) => `${shortNumber.format(y)}${suffix}`;
const truncateLabel = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Chart points with numeric y; non-numeric rows are dropped. */
export function chartPoints(data: readonly Payload[], xKey: string, yKey: string) {
  return data.flatMap((row) => {
    const raw = row[yKey];
    if (raw === null || raw === undefined || raw === "") return [];
    const y = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(y) ? [{ x: String(row[xKey] ?? ""), y }] : [];
  });
}

function HorizontalBarChart({
  title,
  points,
  suffix,
  hover,
  setHover,
}: {
  title?: string;
  points: { x: string; y: number }[];
  suffix: string;
  hover?: number;
  setHover: (i?: number) => void;
}) {
  const hasNeg = points.some((p) => p.y < 0);
  const hasPos = points.some((p) => p.y > 0);
  const min = Math.min(0, ...points.map((p) => p.y));
  const max = Math.max(0, ...points.map((p) => p.y));
  const span = max - min || 1;
  const zeroPct = hasNeg ? ((0 - min) / span) * 100 : 0;

  return (
    <div
      className={cx("flex flex-col gap-1.5", points.length > 14 && "max-h-[360px] overflow-y-auto pr-1")}
      role="img"
      aria-label={`${title ?? "Chart"}: ${points.length} categories, min ${shortNumber.format(min)}${suffix}, max ${shortNumber.format(max)}${suffix}`}
      onMouseLeave={() => setHover(undefined)}
    >
      {points.map((p, i) => {
        const isNeg = p.y < 0;
        const barColor = isNeg ? COLOR_NEG : COLOR_POS;
        const barPct = (Math.abs(p.y) / span) * 100;
        const leftPct = isNeg ? zeroPct - barPct : zeroPct;
        const dimmed = hover !== undefined && hover !== i;
        return (
          <div
            key={`${p.x}-${i}`}
            className="grid grid-cols-[minmax(76px,32%)_minmax(0,1fr)_minmax(52px,auto)] items-center gap-2 rounded px-1 py-0.5 transition-opacity hover:bg-hover"
            style={{ opacity: dimmed ? 0.5 : 1 }}
            onMouseEnter={() => setHover(i)}
            title={`${p.x}: ${formatCell(p.y, "number")}${suffix}`}
          >
            <span className="truncate text-xs text-fg-2" title={p.x}>{p.x || "—"}</span>
            <div className="relative h-4 w-full">
              <svg viewBox="0 0 100 12" preserveAspectRatio="none" className="block h-full w-full overflow-visible">
                {(hasNeg && hasPos) && (
                  <line x1={zeroPct} x2={zeroPct} y1={0} y2={12} stroke="var(--c-line-2)" strokeWidth={0.8} vectorEffect="non-scaling-stroke" />
                )}
                <rect
                  x={Math.max(0, Math.min(100, leftPct))}
                  y={2}
                  width={Math.max(1.2, Math.min(100, barPct))}
                  height={8}
                  rx={1.5}
                  fill={barColor}
                />
              </svg>
            </div>
            <span className={cx("text-right text-xs font-medium tnum", isNeg ? "text-warn" : "text-fg")}>
              {formatCompactVal(p.y, suffix)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function AutomationChart({ block }: { block: Extract<AutomationUiBlock, { type: "chart" }> }) {
  const [hover, setHover] = useState<number>();
  const points = useMemo(() => chartPoints(block.data, block.xKey, block.yKey), [block.data, block.xKey, block.yKey]);
  const suffix = block.valueSuffix ?? "";
  if (!points.length) return <section className="card"><EmptyState compact title={block.title ?? "No chart data"} /></section>;

  const hasNeg = points.some((p) => p.y < 0);
  const hasPos = points.some((p) => p.y > 0);
  const active = hover !== undefined ? points[hover] : undefined;
  const sparkline = block.chartType === "sparkline";

  // Many categories (>10) or long labels (>6 items with >12-char names): horizontal bar chart
  // so 30 categories remain readable with direct labels at 740, 420, and 360px.
  const longestLabel = Math.max(...points.map((p) => p.x.length));
  const useHorizontalBars = block.chartType === "bar" && (points.length > 10 || (points.length > 6 && longestLabel > 12));

  if (useHorizontalBars) {
    return (
      <section className="card flex min-w-0 flex-col gap-2 px-3.5 py-3 @min-[480px]:px-4" aria-label={block.title ?? "Chart"}>
        <header className="flex min-h-5 flex-wrap items-center gap-2">
          {block.title && <h3 className="text-sm font-semibold text-fg [overflow-wrap:anywhere]">{block.title}</h3>}
          {hasNeg && hasPos && (
            <span className="flex items-center gap-2 text-2xs text-fg-3">
              <span className="inline-flex items-center gap-1"><span className="inline-block size-2 rounded-full" style={{ background: COLOR_POS }} />Positive</span>
              <span className="inline-flex items-center gap-1"><span className="inline-block size-2 rounded-full" style={{ background: COLOR_NEG }} />Negative</span>
            </span>
          )}
          <span className="ml-auto text-xs text-fg-2 tnum" aria-live="polite">
            {active ? <><span className="text-fg-3">{active.x}</span> · <span className="font-medium text-fg">{formatCell(active.y, "number")}{suffix}</span></> : `${points.length} categories`}
          </span>
        </header>
        <HorizontalBarChart title={block.title} points={points} suffix={suffix} hover={hover} setHover={setHover} />
      </section>
    );
  }

  const isSinglePoint = points.length === 1 && !sparkline;
  const width = sparkline ? 240 : CHART_W;
  const height = sparkline ? 44 : isSinglePoint ? 140 : CHART_H;
  const pad = sparkline
    ? { top: 6, right: 6, bottom: 6, left: 6 }
    : block.chartType === "bar"
      ? { top: 26, right: 16, bottom: hasNeg ? 44 : 28, left: 16 }
      : { top: 30, right: 24, bottom: 34, left: 50 };

  const rawMax = Math.max(...points.map((p) => p.y));
  const rawMin = Math.min(...points.map((p) => p.y));
  let max = Math.max(0, rawMax);
  let min = Math.min(0, rawMin);
  if (isSinglePoint) {
    if (rawMax > 0) max = rawMax * 1.35;
    if (rawMin < 0) min = rawMin * 1.35;
  }
  if (max === min) {
    max = max === 0 ? 1 : max * 1.2;
    min = min === 0 ? 0 : min * 1.2;
  }
  const range = max - min || 1;
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const yPos = (y: number) => pad.top + plotH - ((y - min) / range) * plotH;
  const yZero = yPos(0);
  const step = plotW / points.length;
  const xPos = (index: number) => block.chartType === "bar"
    ? pad.left + step * index + step / 2
    : pad.left + (points.length === 1 ? plotW / 2 : (plotW * index) / (points.length - 1));
  const path = points.map((p, i) => `${i ? "L" : "M"}${xPos(i).toFixed(1)},${yPos(p.y).toFixed(1)}`).join(" ");
  const maxXLabels = points.length <= 7 ? points.length : 5;
  const labelEvery = Math.max(1, Math.ceil((points.length - 1) / Math.max(1, maxXLabels - 1)));

  // Pick key direct-label indices for line charts: first, last, max, min (deduped so labels never collide).
  const keyIndices = new Set<number>();
  if (!sparkline && block.chartType === "line") {
    if (points.length === 1) {
      keyIndices.add(0);
    } else {
      keyIndices.add(0);
      keyIndices.add(points.length - 1);
      let minIdx = 0;
      let maxIdx = 0;
      for (let i = 1; i < points.length; i++) {
        if (points[i]!.y < points[minIdx]!.y) minIdx = i;
        if (points[i]!.y > points[maxIdx]!.y) maxIdx = i;
      }
      const tooClose = (candidate: number) => [...keyIndices].some((idx) => Math.abs(xPos(idx) - xPos(candidate)) < 58);
      if (!tooClose(maxIdx)) keyIndices.add(maxIdx);
      if (!tooClose(minIdx)) keyIndices.add(minIdx);
    }
  }

  const svg = <svg viewBox={`0 0 ${width} ${height}`} role="img" className={cx("block w-full", sparkline ? "h-11" : "h-auto")}
    aria-label={`${block.title ?? "Chart"}: ${points.length} ${points.length === 1 ? "point" : "points"}, min ${shortNumber.format(rawMin)}${suffix}, max ${shortNumber.format(rawMax)}${suffix}`}
    onMouseLeave={() => setHover(undefined)}>
    {/* Crisp zero baseline only (no needless gridline clutter). */}
    {!sparkline && (
      <line
        x1={pad.left}
        x2={width - pad.right}
        y1={yZero}
        y2={yZero}
        stroke={hasNeg ? "var(--c-line-2)" : "var(--c-line)"}
        strokeWidth={1}
      />
    )}
    {/* Minimal Y reference labels on line charts only (bars have direct value labels). */}
    {!sparkline && block.chartType === "line" && (
      <>
        <text x={pad.left - 8} y={yPos(max) + 3.5} textAnchor="end" fontSize="10.5" fill="var(--c-fg-3)">{formatCompactVal(max, suffix)}</text>
        {hasNeg && <text x={pad.left - 8} y={yZero + 3.5} textAnchor="end" fontSize="10.5" fill="var(--c-fg-3)">0</text>}
        <text x={pad.left - 8} y={yPos(min) + 3.5} textAnchor="end" fontSize="10.5" fill="var(--c-fg-3)">{formatCompactVal(min, suffix)}</text>
      </>
    )}
    {block.chartType === "bar"
      ? points.map((p, i) => {
          const barW = Math.min(56, Math.max(8, step * 0.56));
          const y1 = yPos(p.y);
          const top = Math.min(yZero, y1);
          const h = Math.max(2, Math.abs(yZero - y1));
          const isNeg = p.y < 0;
          const fill = hover === i ? "var(--c-fg)" : isNeg ? COLOR_NEG : COLOR_POS;
          const valY = isNeg ? Math.min(height - 22, top + h + 14) : Math.max(14, top - 7);
          return <g key={i} onMouseEnter={() => setHover(i)}>
            <rect x={xPos(i) - barW / 2} y={top} width={barW} height={h} rx={3}
              fill={fill} opacity={hover === undefined || hover === i ? 0.92 : 0.42}>
              <title>{`${p.x}: ${formatCell(p.y, "number")}${suffix}`}</title>
            </rect>
            {/* Direct value label */}
            <text x={xPos(i)} y={valY} textAnchor="middle" fontSize="10.5" fontWeight="500"
              fill={isNeg ? COLOR_NEG : "var(--c-fg-2)"}>
              {formatCompactVal(p.y, suffix)}
            </text>
          </g>;
        })
      : points.length === 1
      ? (() => {
          const p = points[0]!;
          const cx0 = xPos(0);
          const cy0 = yPos(p.y);
          const color = p.y < 0 ? COLOR_NEG : COLOR_POS;
          return <g onMouseEnter={() => setHover(0)}>
            <circle cx={cx0} cy={cy0} r={sparkline ? 3 : 6} fill={color} stroke="var(--c-surface)" strokeWidth={2}>
              <title>{`${p.x}: ${formatCell(p.y, "number")}${suffix}`}</title>
            </circle>
            {!sparkline && (
              <text x={cx0} y={Math.max(14, cy0 - 12)} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--c-fg)">
                {formatCompactVal(p.y, suffix)}
              </text>
            )}
          </g>;
        })()
      : <>
          <path d={`${path} L${xPos(points.length - 1).toFixed(1)},${yZero.toFixed(1)} L${xPos(0).toFixed(1)},${yZero.toFixed(1)} Z`}
            fill="var(--c-info-soft)" stroke="none" opacity={0.75} />
          <path d={path} fill="none" stroke={COLOR_POS} strokeWidth={sparkline ? 1.75 : 2.25} strokeLinejoin="round" strokeLinecap="round" />
          {points.map((p, i) => {
            const isKey = keyIndices.has(i);
            const isNeg = p.y < 0;
            const dotR = hover === i ? 4.5 : sparkline ? (i === points.length - 1 ? 2.5 : 0) : (isKey || points.length <= 12 ? 3 : 0);
            const prevY = i > 0 ? points[i - 1]!.y : p.y;
            const nextY = i < points.length - 1 ? points[i + 1]!.y : p.y;
            const isValley = p.y < prevY && p.y <= nextY;
            const placeBelow = isValley || (isNeg && yPos(p.y) < height - pad.bottom - 16);
            const labelY = placeBelow ? Math.min(height - pad.bottom + 14, yPos(p.y) + 17) : Math.max(14, yPos(p.y) - 10);
            const anchor = i === 0 ? "start" : i === points.length - 1 ? "end" : "middle";
            return <g key={i}>
              {dotR > 0 && <circle cx={xPos(i)} cy={yPos(p.y)} r={dotR} fill={isNeg ? COLOR_NEG : COLOR_POS} stroke="var(--c-surface)" strokeWidth={1.5} />}
              {isKey && (
                <text x={xPos(i)} y={labelY} textAnchor={anchor} fontSize="10.5" fontWeight="600"
                  fill={isNeg ? COLOR_NEG : "var(--c-fg)"} stroke="var(--c-surface)" strokeWidth={3.5} paintOrder="stroke">
                  {formatCompactVal(p.y, suffix)}
                </text>
              )}
            </g>;
          })}
          {/* Invisible hit areas so hover works anywhere along the x axis. */}
          {points.map((p, i) => <rect key={`hit-${i}`} x={xPos(i) - plotW / Math.max(1, points.length - 1) / 2} y={pad.top} width={plotW / Math.max(1, points.length - 1)} height={plotH}
            fill="transparent" onMouseEnter={() => setHover(i)}><title>{`${p.x}: ${formatCell(p.y, "number")}${suffix}`}</title></rect>)}
        </>}
    {!sparkline && points.map((p, i) => {
      const show = points.length === 1 || i % labelEvery === 0 || (block.chartType === "line" && i === points.length - 1 && (points.length - 1) % labelEvery >= labelEvery * 0.6);
      if (!show) return null;
      const anchor = points.length > 1 && block.chartType === "line"
        ? (i === 0 ? "start" : i === points.length - 1 ? "end" : "middle")
        : "middle";
      return <text key={`x-${i}`} x={xPos(i)} y={height - 6} textAnchor={anchor} fontSize="10.5" fill="var(--c-fg-3)">
        {truncateLabel(p.x, points.length <= 5 ? 16 : 11)}
      </text>;
    })}
  </svg>;

  return <section className="card flex min-w-0 flex-col gap-2 px-3.5 py-3 @min-[480px]:px-4" aria-label={block.title ?? "Chart"}>
    <header className="flex min-h-5 flex-wrap items-center gap-2">
      {block.title && <h3 className="text-sm font-semibold text-fg [overflow-wrap:anywhere]">{block.title}</h3>}
      {hasNeg && hasPos && !sparkline && (
        <span className="flex items-center gap-2 text-2xs text-fg-3">
          <span className="inline-flex items-center gap-1"><span className="inline-block size-2 rounded-full" style={{ background: COLOR_POS }} />Positive</span>
          <span className="inline-flex items-center gap-1"><span className="inline-block size-2 rounded-full" style={{ background: COLOR_NEG }} />Negative</span>
        </span>
      )}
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
      {title && <p className="font-medium text-fg [overflow-wrap:anywhere]">{title}</p>}
      <p className="text-fg-2 [overflow-wrap:anywhere] selectable">{message}</p>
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
          <span className="basis-full text-fg-2 [overflow-wrap:anywhere] selectable">{warning.message}</span>
        </li>)}
      </ul>
    </details>}
  </footer>;
}

/* ------------------------------ renderer ------------------------------ */

function Block({ block, ctx, blockIndex }: { block: AutomationUiBlock; ctx: RenderCtx; blockIndex: number }) {
  switch (block.type) {
    case "header": return <HeaderBlock block={block} ctx={ctx} />;
    case "metrics": return <MetricsBlock block={block} />;
    case "filters": return <FiltersBlock block={block} ctx={ctx} />;
    case "table": return <TableBlock block={block} ctx={ctx} />;
    case "detail": return <DetailBlock block={block} ctx={ctx} />;
    case "form": return <FormBlock block={block} ctx={ctx} blockIndex={blockIndex} />;
    case "chart": return <AutomationChart block={block} />;
    case "markdown": return <div className="card px-3.5 py-3 @min-[480px]:px-4"><Markdown content={block.content} /></div>;
    case "alert": return <AlertBlock tone={block.tone} title={block.title} message={block.message} />;
  }
}

/** Renders a structured `AutomationUiSpec` with Helm's UI Kit. */
export function AppUiRenderer({ spec, telemetry, durationMs, params = {}, busy = false, error, onAction, onParamsChange, onFlagIssue, hideTitle = false, draftKeyPrefix, draftOwner }: {
  spec: AutomationUiSpec; telemetry?: AutomationRunTelemetry; durationMs?: number;
  params?: Payload; busy?: boolean; error?: string | null;
  onAction: AutomationActionHandler; onParamsChange: (params: Payload) => unknown;
  /** Flag Issue from the telemetry strip. */
  onFlagIssue?: () => void;
  /** Suppress the default spec title header when the enclosing card already shows it (e.g. inline chat `UiPart`). */
  hideTitle?: boolean;
  /** Stable prefix for persisting form block drafts across chat switches and reloads. */
  draftKeyPrefix?: string;
  /** App/company ownership recorded alongside persisted form drafts. */
  draftOwner?: DraftOwner;
}) {
  const [pending, setPending] = useState<PendingAction>();
  const ctx: RenderCtx = {
    busy, params, onParamsChange,
    ...(draftKeyPrefix ? { draftKeyPrefix } : {}),
    ...(draftOwner ? { draftOwner } : {}),
    request: (next) => dispatchUiAction(next, { confirm: setPending, run: onAction }),
  };
  const hasHeader = hideTitle || spec.blocks[0]?.type === "header";
  return <div className={cx("@container flex min-w-0 flex-col gap-3.5", busy && "opacity-70 transition-opacity")} aria-busy={busy || undefined}>
    {!hasHeader && <header className="flex items-center gap-2">
      <div className="min-w-0 flex-1"><h2 className="text-lg font-semibold tracking-[-0.01em] text-fg [overflow-wrap:anywhere]">{spec.title}</h2>
        {spec.subtitle && <p className="text-sm text-fg-3 [overflow-wrap:anywhere]">{spec.subtitle}</p>}</div>
      {busy && <Spinner />}
    </header>}
    {error && <AlertBlock tone="danger" title="App error" message={error} />}
    {spec.blocks.map((block, index) => <Block key={`${block.type}-${index}`} block={block} ctx={ctx} blockIndex={index} />)}
    {telemetry && <TelemetryStrip telemetry={telemetry} durationMs={durationMs} onFlagIssue={onFlagIssue} />}
    {pending && <ConfirmActionModal pending={pending} onCancel={() => setPending(undefined)}
      onConfirm={() => { const next = pending; setPending(undefined); void onAction(next.def.action, next.payload); }} />}
  </div>;
}
