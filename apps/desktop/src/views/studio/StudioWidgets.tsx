import { useEffect, useId, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowUpRight, ChevronLeft, ChevronRight, ImageIcon, LayoutTemplate, RefreshCw, RotateCcw, Search, Star, X,
} from "lucide-react";
import {
  type ComponentId,
  isStudioRecordWidget,
  readField,
  resolveLink,
  resolveStudioProps,
  studioImageSource,
  studioWidgetOptions,
  type StudioCustomComponent,
  type StudioDefinitionPart,
  type StudioInputValue,
  type StudioLink,
  type StudioOption,
  type StudioRecordWidget,
  type StudioRow,
  type StudioScalar,
  type StudioTone,
  type StudioWidgetComponent,
} from "@helm/protocol";
import { cx, Spinner } from "../../components/ui";
import { formatValue, humanize } from "./model";
import { AskHint, Bar, queryProblem, targetName, type PageHost } from "./PageParts";
import { StudioChart } from "./StudioChart";
import { StudioMap } from "./StudioMap";
import { StudioRecordView } from "./StudioRecordViews";
import {
  anyInputActive, bindingFields, chartPoints, displayText, formatStat, inputValue, kanbanColumns, progressPercent, scalarOf, toNumber,
  widgetRows, type WidgetRows,
} from "./widget-data";

/**
 * Renderers for the Studio component registry beyond tables, details, filters, text and links:
 * standalone inputs and choices (their values feed query filters through the runner), content,
 * buttons (refresh, reset, links), scalar displays, row collections (list, cards, Kanban), charts,
 * maps and App-local custom compositions. Every interaction goes through the `PageRunner`; nothing
 * here fetches. Unbound collections show deterministic sample rows in Edit and Preview, never in Live.
 */

/** The widget variant(s) for `K` (variants share one schema per group of kinds, so `Extract` would not narrow). */
type Widget<K extends StudioWidgetComponent["kind"]> = StudioWidgetComponent & { kind: K };
type Props<C> = { host: PageHost; componentId: ComponentId; component: C };

export function WidgetView({ host, componentId, component: c }: Props<StudioWidgetComponent>) {
  if (isStudioRecordWidget(c)) return <RecordView host={host} component={c} />;
  switch (c.kind) {
    case "switch":
    case "checkbox":
      return <BooleanInput host={host} componentId={componentId} component={c} />;
    case "textInput":
    case "search":
    case "textarea":
    case "email":
      return <TextInput host={host} componentId={componentId} component={c as Widget<"textInput" | "search" | "textarea" | "email">} />;
    case "color":
      return <ColorInput host={host} componentId={componentId} component={c as Widget<"color">} />;
    case "date":
    case "time":
    case "dateTime":
      return <DateInput host={host} componentId={componentId} component={c as Widget<"date" | "time" | "dateTime">} />;
    case "dateRange":
      return <DateRangeInput host={host} componentId={componentId} component={c as Widget<"dateRange">} />;
    case "number":
      return <NumberInput host={host} componentId={componentId} component={c as Widget<"number">} />;
    case "slider":
      return <SliderInput host={host} componentId={componentId} component={c as Widget<"slider">} />;
    case "rating":
      return <RatingInput host={host} componentId={componentId} component={c as Widget<"rating">} />;
    case "select":
    case "multiselect":
    case "radio":
    case "segmented":
      return <ChoiceInput host={host} componentId={componentId} component={c} />;
    case "heading":
    case "markdown":
    case "badge":
    case "alert":
      return <ContentView host={host} componentId={componentId} component={c} />;
    case "image":
      return <ImageView host={host} componentId={componentId} component={c} />;
    case "divider":
      return <div role="separator" className="flex items-center" style={{ paddingBlock: Math.round((c.height ?? 8) / 2) }}><span className="h-px flex-1 bg-line" /></div>;
    case "spacer":
      return <div aria-hidden className={cx(host.mode === "edit" && "rounded-md border border-dashed border-line")} style={{ height: c.height ?? 24 }} />;
    case "button":
      return <ButtonView host={host} componentId={componentId} component={c} />;
    case "progress":
    case "stat":
      return <MetricView host={host} componentId={componentId} component={c} />;
    case "list":
    case "cards":
    case "kanban":
      return <CollectionView host={host} componentId={componentId} component={c} />;
    case "barChart":
    case "lineChart":
    case "areaChart":
    case "pieChart":
    case "donutChart":
      return <ChartView host={host} componentId={componentId} component={c} />;
    case "map":
      return <MapView host={host} componentId={componentId} component={c} />;
  }
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

const INPUT = "h-8 w-full rounded-md border border-line bg-field px-2.5 text-sm text-fg outline-none transition-[border-color,box-shadow] placeholder:text-fg-3 hover:border-line-2 focus:border-line-2 focus:shadow-[0_0_0_3px_var(--c-line)] disabled:opacity-50";
const LINK_BUTTON = "font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg";

export const TONE_TEXT: Record<StudioTone, string> = { neutral: "text-fg-2", accent: "text-info", success: "text-ok", warning: "text-warn", danger: "text-bad" };
export const TONE_SOFT: Record<StudioTone, string> = { neutral: "bg-active text-fg-2", accent: "bg-info-soft text-info", success: "bg-ok-soft text-ok", warning: "bg-warn-soft text-warn", danger: "bg-bad-soft text-bad" };
const TONE_FILL: Record<StudioTone, string> = { neutral: "bg-fg-2", accent: "bg-info", success: "bg-ok", warning: "bg-warn", danger: "bg-bad" };

function Field({ label, htmlFor, children, wide, action }: { label: string; htmlFor?: string; children: ReactNode; wide?: boolean; action?: ReactNode }) {
  return <div className={cx("flex w-full flex-col gap-1.5", !wide && "max-w-[420px]")}>
    <div className="flex min-h-4 items-center gap-2">
      {htmlFor ? <label htmlFor={htmlFor} className="text-xs font-medium text-fg-2">{label}</label> : <span className="text-xs font-medium text-fg-2">{label}</span>}
      {action && <span className="ml-auto">{action}</span>}
    </div>
    {children}
  </div>;
}

function ClearButton({ label, onClear }: { label: string; onClear(): void }) {
  return <button type="button" className="inline-flex h-5 items-center gap-0.5 rounded px-1 text-[11px] text-fg-3 hover:bg-hover hover:text-fg" aria-label={`Clear ${label}`}
    onClick={(e) => { e.stopPropagation(); onClear(); }}><X size={11} />Clear</button>;
}

function useControl(host: PageHost, componentId: ComponentId, key = "value") {
  const value = inputValue(host.entry.state, componentId, key);
  const set = (next: StudioInputValue | undefined, debounce = false) => host.runner.setInput(componentId, key, next, { debounce });
  return [value, set] as const;
}

/** Local text that follows the stored value, so debounced typing never jumps. */
function useText(value: StudioInputValue | undefined) {
  const outer = value === undefined || value === null || Array.isArray(value) ? "" : String(value);
  const [text, setText] = useState(outer);
  useEffect(() => setText(outer), [outer]);
  return [text, setText] as const;
}

function Skeleton({ lines = 3, label }: { lines?: number; label: string }) {
  return <div className="flex flex-col gap-2.5 rounded-[10px] p-3 shadow-[inset_0_0_0_1px_var(--c-line)]" aria-busy="true" aria-label={label}>
    {Array.from({ length: lines }, (_, i) => <Bar key={i} w={`${[70, 52, 84, 60][i % 4]}%`} />)}
  </div>;
}

/** Loading, failure and unbound states for a widget that reads rows; `undefined` when rows are ready. */
function rowsState(host: PageHost, data: WidgetRows, noun: string): ReactNode | undefined {
  if (data.status === "loading") return <Skeleton label={`Loading ${noun}`} />;
  if (data.status === "problem") return queryProblem(data.result, host.doc.queries[data.queryId]?.connection, host.mode, host.openIntegrations);
  if (data.status === "unbound") return <div className="rounded-[10px] border border-dashed border-line-2 px-4 py-6 text-center text-sm text-fg-3">This {noun} isn’t connected to data yet.</div>;
  return undefined;
}

function SampleNote({ host, componentId, data, noun }: { host: PageHost; componentId: ComponentId; data: WidgetRows; noun: string }) {
  if (data.status !== "ok" || !data.sample) return null;
  return <AskHint host={host} componentId={componentId} noun={noun} sample />;
}

/** Follow a widget link from a row (or without one). Edit keeps links inert. */
function follow(host: PageHost, link: StudioLink, row?: StudioRow) {
  if (host.mode === "edit") return;
  void host.runner.follow(link, { ...(row ? { row } : {}), ...(host.openSite ? { openSite: host.openSite } : {}) });
}

function linkState(host: PageHost, link: StudioLink | undefined, row?: StudioRow) {
  if (!link) return undefined;
  const resolved = resolveLink(host.doc, link, { params: host.entry.run?.params ?? {}, ...(row ? { row } : {}) });
  const target = targetName(host, link);
  return {
    target,
    disabled: resolved.kind === "disabled" || resolved.kind === "url" ? (resolved.kind === "disabled" ? resolved.reason : "Opens in Live") : undefined,
    title: host.mode === "edit" ? `Opens ${target.name} in Preview and Live` : undefined,
  };
}

function Pager({ host, data }: { host: PageHost; data: WidgetRows }) {
  if (data.status !== "ok" || !data.result || !data.queryId || host.doc.queries[data.queryId]?.kind !== "list") return null;
  const page = data.result.page ?? 1;
  if (page <= 1 && !data.result.hasMore) return null;
  const queryId = data.queryId;
  const loading = host.state.loading;
  return <nav aria-label="Pages" className="flex items-center gap-1.5 px-0.5 text-xs text-fg-3">
    <button type="button" className="btn h-6 gap-0.5 px-1.5 text-xs" disabled={page <= 1 || loading} onClick={() => host.runner.setPage(queryId, page - 1)} aria-label="Previous page">
      <ChevronLeft size={13} /> Prev
    </button>
    <span className="tnum min-w-[52px] text-center text-fg-2" aria-current="page">Page {page}</span>
    <button type="button" className="btn h-6 gap-0.5 px-1.5 text-xs" disabled={!data.result.hasMore || loading} onClick={() => host.runner.setPage(queryId, page + 1)} aria-label="Next page">
      Next <ChevronRight size={13} />
    </button>
    {loading && <Spinner size={12} />}
  </nav>;
}

function EmptyRows({ host, text = "No rows to show." }: { host: PageHost; text?: string }) {
  return <div className="rounded-[10px] border border-line px-4 py-6 text-center text-sm text-fg-2">
    {text}
    {anyInputActive(host.entry.state) && <> <button type="button" className={LINK_BUTTON} onClick={() => host.runner.resetInputs()}>Clear filters</button></>}
  </div>;
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

function BooleanInput({ host, componentId, component: c }: Props<Widget<"switch" | "checkbox">>) {
  const [value, set] = useControl(host, componentId);
  const checked = value === true;
  const id = useId();
  // Off clears the value, so a filter fed by this control is omitted instead of matching `false`.
  const toggle = () => set(checked ? undefined : true);
  if (c.kind === "checkbox") {
    return <label htmlFor={id} className="inline-flex w-fit cursor-default items-center gap-2 text-sm text-fg">
      <input id={id} type="checkbox" className="size-4 accent-[var(--c-primary)]" checked={checked} onChange={toggle} />
      {c.label}
    </label>;
  }
  return <button type="button" role="switch" aria-checked={checked} onClick={(e) => { e.stopPropagation(); toggle(); }}
    className="group inline-flex w-fit items-center gap-2.5 rounded-md text-sm text-fg outline-none focus-visible:shadow-[0_0_0_3px_var(--c-line)]">
    <span className={cx("relative h-[18px] w-[30px] shrink-0 rounded-full border transition-colors", checked ? "border-transparent bg-primary" : "border-line-2 bg-active")}>
      <span className={cx("absolute top-[2px] size-3 rounded-full transition-all", checked ? "left-[14px] bg-primary-ink" : "left-[2px] bg-fg-3")} />
    </span>
    {c.label}
  </button>;
}

function TextInput({ host, componentId, component: c }: Props<Widget<"textInput" | "search" | "textarea" | "email">>) {
  const [value, set] = useControl(host, componentId);
  const [text, setText] = useText(value);
  const id = useId();
  const change = (next: string) => { setText(next); set(next || undefined, true); };
  const invalid = c.kind === "email" && text !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text);
  if (c.kind === "textarea") {
    return <Field label={c.label} htmlFor={id} wide>
      <textarea id={id} rows={3} className={cx(INPUT, "h-auto min-h-[72px] resize-y py-1.5 leading-5")} placeholder={c.placeholder} value={text} maxLength={500}
        onChange={(e) => change(e.target.value)} />
    </Field>;
  }
  if (c.kind === "search") {
    return <div role="search" className="relative flex w-full max-w-[420px] items-center">
      <label htmlFor={id} className="sr-only">{c.label}</label>
      <Search size={14} className="pointer-events-none absolute left-2.5 text-fg-3" aria-hidden />
      <input id={id} type="search" className={cx(INPUT, "pl-8")} placeholder={c.placeholder ?? c.label} value={text} maxLength={500} onChange={(e) => change(e.target.value)} />
    </div>;
  }
  return <Field label={c.label} htmlFor={id}>
    <input id={id} type={c.kind === "email" ? "email" : "text"} inputMode={c.kind === "email" ? "email" : undefined} className={cx(INPUT, invalid && "border-warn")}
      placeholder={c.placeholder} value={text} maxLength={500} aria-invalid={invalid || undefined} onChange={(e) => change(e.target.value)} />
    {invalid && <span className="text-[11px] text-warn">Enter an email address like name@example.com.</span>}
  </Field>;
}

function ColorInput({ host, componentId, component: c }: Props<Widget<"color">>) {
  const [value, set] = useControl(host, componentId);
  const id = useId();
  const color = typeof value === "string" && /^#[\da-f]{6}$/i.test(value) ? value : undefined;
  return <Field label={c.label} htmlFor={id} action={color && <ClearButton label={c.label} onClear={() => set(undefined)} />}>
    <span className="flex items-center gap-2">
      <input id={id} type="color" className="h-8 w-10 cursor-default rounded-md border border-line bg-field p-0.5" value={color ?? "#4f46e5"}
        onChange={(e) => set(e.target.value.toLowerCase(), true)} />
      <span className={cx("font-mono text-xs", color ? "text-fg" : "text-fg-3")}>{color ?? "No color chosen"}</span>
    </span>
  </Field>;
}

function DateInput({ host, componentId, component: c }: Props<Widget<"date" | "time" | "dateTime">>) {
  const [value, set] = useControl(host, componentId);
  const id = useId();
  const type = c.kind === "dateTime" ? "datetime-local" : c.kind;
  const text = typeof value === "string" ? value : "";
  return <Field label={c.label} htmlFor={id} action={text && <ClearButton label={c.label} onClear={() => set(undefined)} />}>
    <input id={id} type={type} className={cx(INPUT, "max-w-[240px]", !text && "text-fg-3")} value={text} onChange={(e) => set(e.target.value || undefined)} />
  </Field>;
}

function DateRangeInput({ host, componentId, component: c }: Props<Widget<"dateRange">>) {
  const [start, setStart] = useControl(host, componentId, "start");
  const [end, setEnd] = useControl(host, componentId, "end");
  const id = useId();
  const from = typeof start === "string" ? start : "";
  const to = typeof end === "string" ? end : "";
  return <Field label={c.label} htmlFor={`${id}-start`} action={(from || to) && <ClearButton label={c.label} onClear={() => host.runner.clearInputs(componentId)} />}>
    <span className="flex flex-wrap items-center gap-2">
      <input id={`${id}-start`} type="date" aria-label={`${c.label} from`} className={cx(INPUT, "!w-[150px] min-w-0", !from && "text-fg-3")} value={from} max={to || undefined}
        onChange={(e) => setStart(e.target.value || undefined)} />
      <span className="text-xs text-fg-3">to</span>
      <input type="date" aria-label={`${c.label} to`} className={cx(INPUT, "!w-[150px] min-w-0", !to && "text-fg-3")} value={to} min={from || undefined}
        onChange={(e) => setEnd(e.target.value || undefined)} />
    </span>
  </Field>;
}

function NumberInput({ host, componentId, component: c }: Props<Widget<"number">>) {
  const [value, set] = useControl(host, componentId);
  const [text, setText] = useText(value);
  const id = useId();
  return <Field label={c.label} htmlFor={id}>
    <input id={id} type="number" inputMode="decimal" className={cx(INPUT, "max-w-[200px] tnum")} value={text} min={c.min} max={c.max} step={c.step ?? "any"}
      onChange={(e) => { setText(e.target.value); const n = toNumber(e.target.value); set(n, true); }} />
  </Field>;
}

function SliderInput({ host, componentId, component: c }: Props<Widget<"slider">>) {
  const [value, set] = useControl(host, componentId);
  const min = c.min ?? 0;
  const max = c.max !== undefined && c.max > min ? c.max : min + 100;
  const current = typeof value === "number" ? value : undefined;
  const [local, setLocal] = useState(current);
  useEffect(() => setLocal(current), [current]);
  const id = useId();
  return <Field label={c.label} htmlFor={id} action={<span className="flex items-center gap-1">
    <output htmlFor={id} className={cx("text-xs tnum", local === undefined ? "text-fg-3" : "font-medium text-fg")}>{local === undefined ? "Any" : formatStat(local)}</output>
    {current !== undefined && <ClearButton label={c.label} onClear={() => set(undefined)} />}
  </span>}>
    <input id={id} type="range" className="h-5 w-full accent-[var(--c-primary)]" min={min} max={max} step={c.step ?? 1} value={local ?? min}
      onChange={(e) => { const n = Number(e.target.value); setLocal(n); set(n, true); }} />
    <span className="flex justify-between text-[11px] text-fg-3 tnum"><span>{formatStat(min)}</span><span>{formatStat(max)}</span></span>
  </Field>;
}

function RatingInput({ host, componentId, component: c }: Props<Widget<"rating">>) {
  const [value, set] = useControl(host, componentId);
  const max = Math.min(10, Math.max(1, Math.round(c.max ?? 5)));
  const current = typeof value === "number" ? value : 0;
  const [hover, setHover] = useState(0);
  const shown = hover || current;
  return <Field label={c.label} action={current > 0 && <ClearButton label={c.label} onClear={() => set(undefined)} />}>
    <span role="radiogroup" aria-label={c.label} className="flex items-center gap-0.5" onMouseLeave={() => setHover(0)}>
      {Array.from({ length: max }, (_, i) => {
        const n = i + 1;
        return <button key={n} type="button" role="radio" aria-checked={current === n} aria-label={`${n} ${n === 1 ? "star" : "stars"}`}
          className="grid size-7 place-items-center rounded-md text-fg-3 hover:bg-hover"
          onMouseEnter={() => setHover(n)} onClick={(e) => { e.stopPropagation(); set(current === n ? undefined : n); }}>
          <Star size={17} className={cx(n <= shown ? "fill-[var(--c-warn)] text-warn" : "text-fg-3")} />
        </button>;
      })}
      <span className="ml-1.5 text-xs text-fg-3 tnum">{current ? `${current} of ${max}` : "Any rating"}</span>
    </span>
  </Field>;
}

// ---------------------------------------------------------------------------
// Choices
// ---------------------------------------------------------------------------

const sameValue = (a: unknown, b: unknown) => a !== undefined && a !== null && b !== undefined && b !== null && String(a) === String(b);

function ChoiceInput({ host, componentId, component: c }: Props<Widget<"select" | "multiselect" | "radio" | "segmented">>) {
  const [value, set] = useControl(host, componentId);
  const id = useId();
  const data = c.query ? widgetRows(c, host.entry.run, host.mode) : undefined;
  if (data && data.status !== "ok") {
    if (data.status === "problem") return <Field label={c.label}>{rowsState(host, data, "choice")}</Field>;
    return <Field label={c.label} htmlFor={id}>
      <select id={id} disabled className={cx(INPUT, "max-w-[260px]")}><option>Loading options…</option></select>
    </Field>;
  }
  const options = studioWidgetOptions(c, data?.status === "ok" ? data.rows : []);
  const missing = c.query && (!c.labelField || !c.valueField);
  if (options.length === 0) {
    return <Field label={c.label}>
      <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-dashed border-line-2 px-2.5 py-1.5 text-xs text-fg-3">
        {missing ? "Choose which fields label and identify each option." : "No options to choose from."}
        {host.mode === "edit" && host.onAsk && <button type="button" className={LINK_BUTTON} onClick={(e) => { e.stopPropagation(); host.onAsk?.(componentId); }}>Ask to add options</button>}
      </div>
    </Field>;
  }
  const pick = (raw: string): StudioInputValue | undefined => options.find((o) => String(o.value) === raw)?.value;

  if (c.kind === "multiselect") {
    const selected = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value as string | number];
    const isOn = (o: StudioOption) => selected.some((v) => sameValue(v, o.value));
    const toggle = (o: StudioOption) => {
      const next = isOn(o) ? selected.filter((v) => !sameValue(v, o.value)) : [...selected, o.value];
      // Keep the option order so the same selection always produces the same filter.
      set(options.filter((opt) => next.some((v) => sameValue(v, opt.value))).map((opt) => opt.value));
    };
    return <Field label={c.label} wide action={selected.length > 0 && <ClearButton label={c.label} onClear={() => set(undefined)} />}>
      <div role="group" aria-label={c.label} className="flex max-h-[132px] flex-wrap gap-1.5 overflow-y-auto">
        {options.map((o) => {
          const on = isOn(o);
          return <button key={String(o.value)} type="button" aria-pressed={on} onClick={(e) => { e.stopPropagation(); toggle(o); }}
            className={cx("inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors",
              on ? "bg-primary text-primary-ink" : "bg-field text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line-2)] hover:bg-hover hover:text-fg")}>
            {o.label}
          </button>;
        })}
      </div>
      <span className="text-[11px] text-fg-3">{selected.length ? `${selected.length} selected` : "Any"}</span>
    </Field>;
  }

  const current = Array.isArray(value) ? undefined : options.find((o) => sameValue(o.value, value));
  if (c.kind === "select") {
    return <Field label={c.label} htmlFor={id}>
      <select id={id} className={cx(INPUT, "max-w-[260px] pr-7", !current && "text-fg-2")} value={current ? String(current.value) : ""}
        onChange={(e) => set(e.target.value === "" ? undefined : pick(e.target.value))}>
        <option value="">{`Any ${c.label.toLowerCase()}`}</option>
        {options.map((o) => <option key={String(o.value)} value={String(o.value)}>{o.label}</option>)}
      </select>
    </Field>;
  }
  if (c.kind === "radio") {
    return <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-xs font-medium text-fg-2">{c.label}</legend>
      {[{ label: "Any", value: "" as string | number }, ...options].map((o) => {
        const checked = o.value === "" ? !current : sameValue(o.value, current?.value);
        return <label key={`${typeof o.value}:${o.value}`} className="inline-flex w-fit items-center gap-2 text-sm text-fg">
          <input type="radio" name={id} className="size-4 accent-[var(--c-primary)]" checked={checked}
            onChange={() => set(o.value === "" ? undefined : o.value)} />
          <span className={cx(o.value === "" && "text-fg-2")}>{o.label}</span>
        </label>;
      })}
    </fieldset>;
  }
  return <Field label={c.label} wide>
    <div role="radiogroup" aria-label={c.label} className="inline-flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg bg-field p-0.5 shadow-[inset_0_0_0_1px_var(--c-line)]">
      {[{ label: "All", value: "" as string | number }, ...options].map((o) => {
        const checked = o.value === "" ? !current : sameValue(o.value, current?.value);
        return <button key={`${typeof o.value}:${o.value}`} type="button" role="radio" aria-checked={checked}
          onClick={(e) => { e.stopPropagation(); set(o.value === "" ? undefined : o.value); }}
          className={cx("h-7 rounded-md px-3 text-xs font-medium transition-colors", checked ? "bg-surface text-fg shadow-card" : "text-fg-2 hover:text-fg")}>
          {o.label}
        </button>;
      })}
    </div>
  </Field>;
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

/** Markdown without HTML, links or images: text formatting only, so nothing loads or navigates. */
const safeMarkdown: Components = {
  a: ({ children }) => <span className="underline decoration-line-2 underline-offset-[3px]">{children}</span>,
  img: ({ alt }) => <span className="text-fg-3">[{alt?.trim() || "image"}]</span>,
};
const remarkPlugins = [remarkGfm];

export function SafeMarkdown({ text }: { text: string }) {
  return <div className="markdown selectable text-[13px] leading-5 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5">
    <ReactMarkdown skipHtml remarkPlugins={remarkPlugins} components={safeMarkdown} urlTransform={() => ""}>{text}</ReactMarkdown>
  </div>;
}

function ContentView({ host, component: c }: Props<Widget<"heading" | "markdown" | "badge" | "alert">>) {
  const data = c.query ? widgetRows(c, host.entry.run, host.mode) : undefined;
  if (data && data.status !== "ok") {
    if (data.status === "loading") return <Bar w={180} h={12} />;
    return rowsState(host, data, "text") ?? null;
  }
  const bound = scalarOf(data?.status === "ok" ? data.rows : undefined, c.valueField);
  const text = bound === undefined ? c.text : c.kind === "badge" ? humanize(displayText(bound)) : displayText(bound);
  const tone = c.tone ?? (c.kind === "alert" ? "accent" : "neutral");
  switch (c.kind) {
    case "heading":
      return <h2 className={cx("text-[20px] leading-[27px] font-semibold tracking-[-0.018em] text-balance selectable", c.tone && c.tone !== "neutral" ? TONE_TEXT[c.tone] : "text-fg")}>
        {text || <span className="text-fg-3">Empty heading</span>}
      </h2>;
    case "markdown":
      return text.trim() ? <SafeMarkdown text={text} /> : <p className="text-sm text-fg-3">Empty text</p>;
    case "badge":
      return <span className={cx("inline-flex h-6 w-fit max-w-full items-center truncate rounded-full px-2.5 text-xs font-medium", TONE_SOFT[tone])}>{text || "—"}</span>;
    case "alert":
      return <div role={tone === "danger" ? "alert" : "status"} className={cx("flex items-start gap-2 rounded-lg px-3 py-2.5 text-sm", TONE_SOFT[tone])}>
        <span className={cx("mt-1.5 size-1.5 shrink-0 rounded-full", TONE_FILL[tone])} aria-hidden />
        <div className="min-w-0 flex-1 text-fg">{text.trim() ? <SafeMarkdown text={text} /> : <span className="text-fg-3">Empty message</span>}</div>
      </div>;
  }
}

function ImageView({ host, componentId, component: c }: Props<Widget<"image">>) {
  const data = c.query ? widgetRows(c, host.entry.run, host.mode) : undefined;
  const height = c.height ?? 180;
  if (data && data.status !== "ok") {
    if (data.status === "loading") return <div className="rounded-[10px] bg-active" style={{ height }} aria-busy="true" aria-label={`Loading ${c.label}`} />;
    return rowsState(host, data, "image") ?? null;
  }
  const src = studioImageSource(scalarOf(data?.status === "ok" ? data.rows : undefined, c.valueField)) ?? studioImageSource(c.src);
  let host_ = "";
  try { host_ = src ? new URL(src).host : ""; } catch { /* studioImageSource already parsed it */ }
  if (src && host.mode === "live") {
    return <figure className="m-0 flex flex-col gap-1.5">
      <img src={src} alt={c.label} loading="lazy" referrerPolicy="no-referrer" className="w-full rounded-[10px] object-cover shadow-[inset_0_0_0_1px_var(--c-line)]" style={{ height }} />
    </figure>;
  }
  // Edit and Preview never contact image hosts: a framed placeholder names the image and where it loads from.
  return <div role="img" aria-label={c.label} className="flex flex-col items-center justify-center gap-1.5 rounded-[10px] bg-field px-4 text-center shadow-[inset_0_0_0_1px_var(--c-line)]" style={{ height }}>
    <ImageIcon size={20} className="text-fg-3" aria-hidden />
    <span className="text-sm font-medium text-fg">{c.label}</span>
    <span className="text-xs text-fg-3">{src ? `${host_} · loads in Live` : "No image yet."}
      {!src && host.mode === "edit" && host.onAsk && <> <button type="button" className={LINK_BUTTON} onClick={(e) => { e.stopPropagation(); host.onAsk?.(componentId); }}>Ask to add one</button></>}
    </span>
  </div>;
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

function ButtonView({ host, componentId, component: c }: Props<Widget<"button">>) {
  const { mode, runner, state } = host;
  const tone = c.tone ?? "neutral";
  const cls = cx("btn h-8 w-fit px-3", tone === "accent" ? "btn-primary" : tone === "danger" ? "btn-danger" : "");
  if (c.action === "refresh") {
    return <button type="button" className={cls} disabled={state.loading || state.acting} aria-busy={state.loading || undefined}
      onClick={(e) => { e.stopPropagation(); void runner.refresh(); }}>
      {state.loading ? <Spinner size={13} /> : <RefreshCw size={13} aria-hidden />}{c.label}
    </button>;
  }
  if (c.action === "reset") {
    const active = anyInputActive(host.entry.state);
    return <button type="button" className={cls} disabled={!active || state.acting} title={active ? undefined : "No filters to reset"}
      onClick={(e) => { e.stopPropagation(); runner.resetInputs(); }}>
      <RotateCcw size={13} aria-hidden />{c.label}
    </button>;
  }
  const link = linkState(host, c.link);
  if (!c.link || !link) {
    return <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={cls} disabled>{c.label}</button>
      <span className="text-xs text-fg-3">No destination yet.{mode === "edit" && host.onAsk && <> <button type="button" className={LINK_BUTTON} onClick={(e) => { e.stopPropagation(); host.onAsk?.(componentId); }}>Ask to choose one</button></>}</span>
    </div>;
  }
  const inert = mode === "edit";
  const target = c.link;
  return <div className="flex flex-wrap items-center gap-2">
    <button type="button" className={cx(cls, inert && "cursor-default")} disabled={!!link.disabled && !inert} aria-disabled={inert || undefined}
      title={link.disabled ?? link.title} onClick={(e) => { if (inert) return; e.stopPropagation(); follow(host, target); }}>
      {c.label}{link.target.outside ? <ArrowUpRight size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
    </button>
    {inert && <span className="text-xs text-fg-3">{link.disabled ? <span className="text-warn">{link.disabled}</span> : <>Opens <b className="font-medium text-fg-2">{link.target.name}</b></>}</span>}
  </div>;
}

// ---------------------------------------------------------------------------
// Scalar displays
// ---------------------------------------------------------------------------

function MetricView({ host, component: c }: Props<Widget<"progress" | "stat">>) {
  const data = c.query ? widgetRows(c, host.entry.run, host.mode) : undefined;
  if (data && data.status !== "ok") {
    if (data.status === "loading") return <div className="flex w-full max-w-[320px] flex-col gap-2 rounded-[10px] p-4 shadow-[inset_0_0_0_1px_var(--c-line)]" aria-busy="true" aria-label={`Loading ${c.label}`}><Bar w={80} h={6} /><Bar w={120} h={18} /></div>;
    return rowsState(host, data, c.kind === "stat" ? "statistic" : "progress bar") ?? null;
  }
  const raw = scalarOf(data?.status === "ok" ? data.rows : undefined, c.valueField, c.value);
  const value = toNumber(raw);
  const tone = c.tone ?? (c.kind === "progress" ? "accent" : "neutral");
  const unit = c.unit ? <span className="ml-1 text-[0.55em] font-medium text-fg-3">{c.unit}</span> : null;
  if (c.kind === "stat") {
    return <div className="flex w-full max-w-[320px] flex-col gap-1 rounded-[10px] bg-surface p-4 shadow-[inset_0_0_0_1px_var(--c-line)]" role="group" aria-label={c.label}>
      <span className="flex items-center gap-1.5 text-xs font-medium text-fg-2">
        {tone !== "neutral" && <span className={cx("size-1.5 rounded-full", TONE_FILL[tone])} aria-hidden />}{c.label}
      </span>
      <span className={cx("text-[28px] leading-9 font-semibold tracking-[-0.02em] tnum", tone === "neutral" ? "text-fg" : TONE_TEXT[tone])}>
        {value === undefined ? (raw === undefined ? "—" : displayText(raw) || "—") : formatStat(value)}{unit}
      </span>
    </div>;
  }
  const max = c.max ?? 100;
  const percent = progressPercent(value, max);
  return <div className="flex w-full max-w-[520px] flex-col gap-1.5">
    <div className="flex items-baseline gap-2 text-xs">
      <span className="font-medium text-fg-2">{c.label}</span>
      <span className="ml-auto text-fg-3 tnum"><b className="font-semibold text-fg">{value === undefined ? "—" : formatStat(value)}</b> / {formatStat(max)}{c.unit ? ` ${c.unit}` : ""}</span>
    </div>
    <div role="progressbar" aria-label={c.label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value ?? 0}
      className="h-2 w-full overflow-hidden rounded-full bg-active">
      <div className={cx("h-full rounded-full transition-[width] duration-300", TONE_FILL[tone])} style={{ width: `${percent}%` }} />
    </div>
  </div>;
}

// ---------------------------------------------------------------------------
// Collections: list, cards, Kanban
// ---------------------------------------------------------------------------

function CollectionView({ host, componentId, component: c }: Props<Widget<"list" | "cards" | "kanban">>) {
  const data = widgetRows(c, host.entry.run, host.mode);
  const noun = c.kind === "kanban" ? "board" : c.kind === "cards" ? "card list" : "list";
  const header = <div className="flex items-baseline gap-2">
    <h3 className="text-[13px] font-semibold text-fg">{c.label}</h3>
    {data.status === "ok" && <span className="text-xs text-fg-3 tnum">{data.rows.length}{data.status === "ok" && data.result?.hasMore ? "+" : ""}</span>}
  </div>;
  const problem = rowsState(host, data, noun);
  if (problem || data.status !== "ok") return <div className="flex flex-col gap-2">{header}{problem}</div>;
  const fields = bindingFields(c, data.sample);
  const now = host.entry.run?.now ?? Date.now();
  const rows = data.rows;
  const item = (row: StudioRow, i: number) => ({
    title: (fields.labelField && displayText(readField(row, fields.labelField))) || `Item ${i + 1}`,
    value: fields.valueField ? readField(row, fields.valueField) : undefined,
    category: fields.categoryField ? displayText(readField(row, fields.categoryField)) : "",
    link: linkState(host, c.link, row),
  });
  const valueText = (v: unknown) => v === undefined || v === null || v === "" ? "" : formatValue(v, toNumber(v) !== undefined && typeof v === "number" ? "number" : undefined, now);
  const open = (row: StudioRow) => c.link && follow(host, c.link, row);

  let body: ReactNode;
  if (rows.length === 0) body = <EmptyRows host={host} />;
  else if (c.kind === "list") {
    body = <ul className="overflow-hidden rounded-[10px] border border-line">
      {rows.map((row, i) => {
        const it = item(row, i);
        return <li key={rowKeyOf(row, i)} className={cx(i < rows.length - 1 && "border-b border-line")}>
          <RowShell host={host} link={it.link} onOpen={() => open(row)} label={it.title} className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left">
            <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-active text-[10.5px] font-semibold text-fg-2">{initialsOf(it.title)}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-fg">{it.title}</span>
              {it.category && <span className="block truncate text-xs text-fg-3">{humanize(it.category)}</span>}
            </span>
            {valueText(it.value) && <span className="shrink-0 text-[12.5px] text-fg-2 tnum">{valueText(it.value)}</span>}
            {it.link && <Chevron outside={it.link.target.outside} />}
          </RowShell>
        </li>;
      })}
    </ul>;
  } else if (c.kind === "cards") {
    body = <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,160px),1fr))] gap-3">
      {rows.map((row, i) => {
        const it = item(row, i);
        return <li key={rowKeyOf(row, i)}>
          <RowShell host={host} link={it.link} onOpen={() => open(row)} label={it.title}
            className="flex h-full w-full flex-col items-start gap-2 rounded-[10px] bg-surface p-3.5 text-left shadow-[inset_0_0_0_1px_var(--c-line)] transition-shadow hover:shadow-[inset_0_0_0_1px_var(--c-line-2)]">
            {it.category && <span className="inline-flex h-5 items-center rounded-[5px] px-1.5 text-[11px] font-medium text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line-2)]">{humanize(it.category)}</span>}
            <span className="line-clamp-2 text-[13px] font-semibold text-fg">{it.title}</span>
            {valueText(it.value) && <span className="mt-auto text-lg font-semibold tracking-[-0.01em] text-fg tnum">{valueText(it.value)}</span>}
          </RowShell>
        </li>;
      })}
    </ul>;
  } else {
    const columns = kanbanColumns(rows, fields.categoryField);
    body = <div className="-mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-1" role="list" aria-label={`${c.label} columns`}>
      {columns.map((column) => <section key={column.key} role="listitem" aria-label={`${humanize(column.label)}, ${column.rows.length}`}
        className="flex w-[240px] shrink-0 snap-start flex-col gap-2 rounded-[10px] bg-field p-2 shadow-[inset_0_0_0_1px_var(--c-line)]">
        <header className="flex items-center gap-2 px-1 pt-0.5 text-xs font-semibold text-fg-2">
          {humanize(column.label)}<span className="rounded-full bg-active px-1.5 text-[10.5px] font-medium text-fg-3 tnum">{column.rows.length}</span>
        </header>
        <ul className="flex flex-col gap-1.5">
          {column.rows.map((row, i) => {
            const it = item(row, rows.indexOf(row));
            return <li key={rowKeyOf(row, i)}>
              <RowShell host={host} link={it.link} onOpen={() => open(row)} label={it.title}
                className="flex w-full flex-col items-start gap-1 rounded-lg bg-surface px-2.5 py-2 text-left shadow-card">
                <span className="text-[12.5px] font-medium text-fg">{it.title}</span>
                {valueText(it.value) && <span className="text-xs text-fg-3 tnum">{valueText(it.value)}</span>}
              </RowShell>
            </li>;
          })}
        </ul>
      </section>)}
    </div>;
  }
  return <div className="flex flex-col gap-2" data-studio-widget={c.kind}>
    {header}
    {body}
    <Pager host={host} data={data} />
    <SampleNote host={host} componentId={componentId} data={data} noun={noun} />
  </div>;
}

const rowKeyOf = (row: StudioRow, i: number) => {
  const id = readField(row, "id");
  return typeof id === "string" || typeof id === "number" ? `${typeof id}:${id}` : `idx:${i}`;
};
const initialsOf = (text: string) => text.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("");
const Chevron = ({ outside }: { outside: boolean }) => outside
  ? <ArrowUpRight size={14} className="shrink-0 text-fg-3" aria-hidden />
  : <ChevronRight size={14} className="shrink-0 text-fg-3" aria-hidden />;

/** A row that follows its link in Preview and Live, a plain block otherwise. */
function RowShell({ host, link, onOpen, label, className, children }: {
  host: PageHost; link: ReturnType<typeof linkState>; onOpen(): void; label: string; className: string; children: ReactNode;
}) {
  if (!link) return <div className={className}>{children}</div>;
  const inert = host.mode === "edit";
  return <button type="button" className={cx(className, !inert && !link.disabled && "hover:bg-hover", (inert || link.disabled) && "cursor-default")}
    disabled={!!link.disabled && !inert} aria-disabled={inert || undefined} title={link.disabled ?? link.title}
    aria-label={`${label}. Opens ${link.target.name}`} onClick={(e) => { if (inert) return; e.stopPropagation(); onOpen(); }}>
    {children}
  </button>;
}

// ---------------------------------------------------------------------------
// Charts and maps
// ---------------------------------------------------------------------------

function ChartView({ host, componentId, component: c }: Props<Widget<"barChart" | "lineChart" | "areaChart" | "pieChart" | "donutChart">>) {
  const data = widgetRows(c, host.entry.run, host.mode);
  const problem = rowsState(host, data, "chart");
  if (problem || data.status !== "ok") return <div className="flex flex-col gap-2"><h3 className="text-[13px] font-semibold text-fg">{c.label}</h3>{problem}</div>;
  const fields = bindingFields(c, data.sample);
  const points = chartPoints(data.rows, fields.labelField, fields.valueField);
  return <div className="flex flex-col gap-2" data-studio-widget={c.kind}>
    <StudioChart kind={c.kind} label={c.label} points={points} {...(c.tone ? { tone: c.tone } : {})} />
    {!data.sample && !fields.valueField && <p className="px-0.5 text-xs text-fg-3">Choose a numeric value field to plot.{host.mode === "edit" && host.onAsk && <> <button type="button" className={LINK_BUTTON} onClick={(e) => { e.stopPropagation(); host.onAsk?.(componentId); }}>Ask to choose</button></>}</p>}
    <Pager host={host} data={data} />
    <SampleNote host={host} componentId={componentId} data={data} noun="chart" />
  </div>;
}

function MapView({ host, component: c }: Props<Widget<"map">>) {
  const data = widgetRows(c, host.entry.run, host.mode);
  const header = <h3 className="text-[13px] font-semibold text-fg">{c.label}</h3>;
  if (data.status === "loading") return <div className="flex flex-col gap-2">{header}<Skeleton lines={4} label={`Loading ${c.label}`} /></div>;
  // Live with neither a query nor manual pins has nothing to plot; Edit and Preview show StudioMap's sample pins.
  if (data.status === "unbound" && !c.pins?.length) return <div className="flex flex-col gap-2">{header}{rowsState(host, data, "map")}</div>;
  // A failed query still shows the map's manual pins, with the problem above it.
  const problem = data.status === "problem" ? rowsState(host, data, "map") : undefined;
  const rows = data.status === "ok" ? data.rows : [];
  const link = c.link;
  return <div className="flex flex-col gap-2" data-studio-widget="map">
    {problem}
    <StudioMap component={c} rows={rows} mode={host.mode} {...(link && host.mode !== "edit" ? { onRow: (row: StudioRow) => follow(host, link, row) } : {})} />
    <Pager host={host} data={data} />
  </div>;
}

/**
 * Record views (calendar, timeline, tabs, accordion, tags, JSON, code) read rows like the map: their
 * renderer gets the query's rows (none while unbound, so it shows its own labeled samples outside Live)
 * and follows the optional row link through the runner.
 */
function RecordView({ host, component: c }: { host: PageHost; component: StudioRecordWidget }) {
  const data = widgetRows(c, host.entry.run, host.mode);
  const header = <h3 className="text-[13px] font-semibold text-fg">{c.label}</h3>;
  if (data.status !== "ok") return <div className="flex flex-col gap-2">{header}{rowsState(host, data, "view")}</div>;
  const rows = data.sample ? [] : data.rows;
  const link = c.link;
  const onRow = link && host.mode !== "edit" ? (row: StudioRow) => follow(host, link, row) : undefined;
  return <div className="flex flex-col gap-2">
    <StudioRecordView component={c} rows={rows} mode={host.mode} {...(onRow ? { onRow } : {})} />
    <Pager host={host} data={data} />
  </div>;
}

// ---------------------------------------------------------------------------
// Custom compositions
// ---------------------------------------------------------------------------

export function CustomView({ host, componentId, component: c }: Props<StudioCustomComponent>) {
  const definition = host.doc.definitions?.[c.definitionId];
  if (!definition) {
    return <div className="flex items-center gap-2 rounded-[10px] border border-dashed border-line-2 px-3 py-3 text-sm text-fg-3" role="status">
      <LayoutTemplate size={14} /> This custom component’s definition was removed.
      {host.mode === "edit" && host.onAsk && <button type="button" className={LINK_BUTTON} onClick={(e) => { e.stopPropagation(); host.onAsk?.(componentId); }}>Ask to fix it</button>}
    </div>;
  }
  const data = c.query ? widgetRows(c, host.entry.run, host.mode) : undefined;
  if (data && data.status !== "ok") {
    return rowsState(host, data, definition.name.toLowerCase()) ?? null;
  }
  const rows = data?.status === "ok" ? data.rows : undefined;
  if (c.query && rows?.length === 0) return <EmptyRows host={host} text="No record to show." />;
  const values = resolveStudioProps(definition, c, rows?.[0]);
  const layout = definition.layout === "row" ? "flex flex-wrap items-start gap-x-6 gap-y-3"
    : definition.layout === "grid" ? "grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-3" : "flex flex-col gap-2.5";
  return <section aria-label={definition.name} data-studio-custom={c.definitionId}
    className={cx("rounded-[12px] bg-surface p-4 shadow-[inset_0_0_0_1px_var(--c-line)]", layout)}>
    {definition.parts.map((part, i) => <CustomPart key={i} part={part} value={part.prop ? values[part.prop] : undefined} layout={definition.layout} />)}
  </section>;
}

function CustomPart({ part, value, layout }: { part: StudioDefinitionPart; value: StudioScalar | undefined; layout: "stack" | "row" | "grid" }) {
  const text = value === undefined ? (part.label ?? "") : typeof value === "boolean" ? (value ? "Yes" : "No") : String(value);
  const tone = part.tone ?? "neutral";
  const full = layout === "grid" ? "col-span-full" : layout === "row" ? "basis-full" : "";
  switch (part.kind) {
    case "heading":
      return <h3 className={cx("text-base font-semibold tracking-[-0.01em] selectable", tone === "neutral" ? "text-fg" : TONE_TEXT[tone], full)}>{text || "Heading"}</h3>;
    case "text":
      return <p className={cx("max-w-[68ch] text-[13px] leading-5 text-fg-2 text-pretty selectable", full)}>{text}</p>;
    case "badge":
      return <span className={cx("inline-flex h-6 w-fit items-center rounded-full px-2.5 text-xs font-medium", TONE_SOFT[tone])}>{text || "—"}</span>;
    case "stat": {
      const n = toNumber(value);
      return <div className="flex min-w-[120px] flex-col gap-0.5">
        {part.label && <span className="text-xs font-medium text-fg-2">{part.label}</span>}
        <span className={cx("text-2xl font-semibold tracking-[-0.02em] tnum", tone === "neutral" ? "text-fg" : TONE_TEXT[tone])}>{n === undefined ? (text || "—") : formatStat(n)}</span>
      </div>;
    }
    case "progress": {
      const n = toNumber(value);
      const max = part.max ?? 100;
      return <div className={cx("flex min-w-[160px] flex-col gap-1.5", full)}>
        <div className="flex items-baseline gap-2 text-xs">
          {part.label && <span className="font-medium text-fg-2">{part.label}</span>}
          <span className="ml-auto text-fg-3 tnum">{n === undefined ? "—" : formatStat(n)} / {formatStat(max)}</span>
        </div>
        <div role="progressbar" aria-label={part.label ?? "Progress"} aria-valuemin={0} aria-valuemax={max} aria-valuenow={n ?? 0} className="h-2 overflow-hidden rounded-full bg-active">
          <div className={cx("h-full rounded-full", TONE_FILL[tone === "neutral" ? "accent" : tone])} style={{ width: `${progressPercent(n, max)}%` }} />
        </div>
      </div>;
    }
    case "alert":
      return <div role={tone === "danger" ? "alert" : "status"} className={cx("rounded-lg px-3 py-2 text-[13px]", TONE_SOFT[tone === "neutral" ? "accent" : tone], full)}>
        <span className="text-fg">{text}</span>
      </div>;
    case "divider":
      return <hr className={cx("border-0 border-t border-line", full)} />;
    case "spacer":
      return <div aria-hidden className={cx("h-3", full)} />;
  }
}
