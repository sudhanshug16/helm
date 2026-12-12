import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight, Check, ChevronLeft, Info, ChevronRight, ChevronDown, ChevronUp, FileText, Link2, ListFilter, Mail, Phone, Search, Table2, TriangleAlert, Type, X,
} from "lucide-react";
import {
  type AppDoc,
  cellValue,
  type ComponentId,
  isRowSelectable,
  type PageId,
  type QueryId,
  readField,
  renderConfirmText,
  resolveLink,
  rowIdOf,
  type StudioColumn,
  type StudioComponent,
  type StudioDetailComponent,
  type StudioFilterInput,
  type StudioFiltersComponent,
  type StudioFormat,
  type StudioLink,
  type StudioLinkComponent,
  type StudioQueryResult,
  type StudioRow,
  type StudioScalar,
  type StudioTableComponent,
  type StudioTextComponent,
} from "@helm/protocol";
import { cx, Spinner } from "../../components/ui";
import { componentTitle, effectiveSort, formatValue, initials, rowKey, splitDateTime, textBlocks } from "./model";
import type { NavEntry, PageRunner, RunnerState } from "./runner";

/**
 * Renders one page of an App from its document and a `PageRunner` entry. The same renderer serves
 * Edit (sample data, inert links, edit chrome supplied by the editor), Preview (sample data, links
 * navigate) and Live (published data). Nothing here fetches; every interaction goes through the runner.
 */

export type ViewMode = "edit" | "preview" | "live";

export type PageViewProps = {
  doc: AppDoc;
  /** Other installed Apps by id (names for cross-App link captions). */
  appNames?: Readonly<Record<string, string>>;
  siteNames?: Readonly<Record<string, string>>;
  runner: PageRunner;
  state: RunnerState;
  mode: ViewMode;
  /** Edit mode: wrap each component with selection chrome. */
  wrap?(componentId: ComponentId, component: StudioComponent, body: ReactNode, index: number): ReactNode;
  /** Edit mode: edit a text component in place. */
  textEditor?(componentId: ComponentId, component: StudioTextComponent): ReactNode | undefined;
  /** Edit mode: open the Builder on a component. */
  onConfigure?(componentId: ComponentId, tab: "ask" | "configure"): void;
  openSite?(siteId: string): boolean;
  openIntegrations?(): void;
  /** Shown when the page has no components (Edit supplies a drop zone). */
  empty?: ReactNode;
  /** Rendered after the last component (Edit's trailing drop target). */
  after?: ReactNode;
};

const iconFor = { table: Table2, filters: ListFilter, text: Type, detail: FileText, link: Link2 } as const;
export const componentIcon = (type: StudioComponent["type"]) => iconFor[type];

export function PageView(input: Omit<PageViewProps, "doc">) {
  const { state, mode } = input;
  const doc = input.runner.currentDocument;
  if (!doc) return <div role="status" className="px-6 py-10 text-sm text-fg-3">This App is unavailable.</div>;
  const props = { ...input, doc };
  const entry = state.stack[state.stack.length - 1] as NavEntry;
  const page = doc.pages[entry.pageId];
  const run = entry.run;
  const previous = state.stack.length > 1 ? state.stack[state.stack.length - 2] : undefined;
  const backTarget = mode !== "edit" && !previous && page?.returnTo && doc.pages[page.returnTo] ? page.returnTo : undefined;

  if (!page) {
    return <div className="px-6 py-10 text-sm text-fg-3" role="status">This page was removed from the App.</div>;
  }
  const previousName = previous ? (previous.appId === doc.id ? doc.pages[previous.pageId]?.name : props.appNames?.[previous.appId]) ?? "Back" : undefined;

  return <div className={cx("flex min-h-full flex-col px-6 pt-5 pb-8 @max-[560px]/studio:px-4", mode === "edit" ? "gap-8 pt-8" : "gap-5")} data-studio-page={entry.pageId}>
    {(previous || backTarget) && <div className="-mb-1 flex items-center">
      <button type="button" className="btn btn-ghost -ml-2 h-7 gap-1 pr-2.5 pl-1.5 text-fg-2" onClick={() => previous ? props.runner.back() : backTarget && props.runner.backTo(backTarget)}>
        <ChevronLeft size={15} /> {previous ? previousName : doc.pages[backTarget as PageId]?.name}
      </button>
    </div>}
    {run?.pageError && mode !== "edit" && <Callout tone="warn">{run.pageError}</Callout>}
    {state.error && <Callout tone="bad" action={<button type="button" className="btn h-6 px-2 text-xs" onClick={() => void props.runner.load()}>Retry</button>}>
      Couldn’t load this page: {state.error}
    </Callout>}
    {state.notice && !state.notice.componentId && <Callout tone={state.notice.tone === "ok" ? "ok" : state.notice.tone} live onDismiss={() => props.runner.dismissNotice()}>{state.notice.text}</Callout>}
    {page.components.length === 0 ? (props.empty ?? <p className="py-10 text-center text-sm text-fg-3">Nothing on this page yet.</p>)
      : page.components.map((componentId, index) => {
        const component = doc.components[componentId];
        if (!component) return null;
        const body = <ComponentBody {...props} componentId={componentId} component={component} entry={entry} />;
        return <Fragment key={componentId}>{props.wrap ? props.wrap(componentId, component, body, index) : body}</Fragment>;
      })}
    {props.after}
  </div>;
}

function ComponentBody(props: PageViewProps & { componentId: ComponentId; component: StudioComponent; entry: NavEntry }) {
  const { component } = props;
  switch (component.type) {
    case "text":
      return props.textEditor?.(props.componentId, component) ?? <TextView component={component} />;
    case "link":
      return <LinkView {...props} component={component} />;
    case "filters":
      return <FiltersView {...props} component={component} />;
    case "detail":
      return <DetailView {...props} component={component} />;
    case "table":
      return <TableView {...props} component={component} />;
  }
}

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

export function Callout({ tone, children, action, onDismiss, live }: {
  tone: "ok" | "warn" | "bad" | "info"; children: ReactNode; action?: ReactNode; onDismiss?: () => void; live?: boolean;
}) {
  const toneClass = { ok: "bg-ok-soft text-ok", warn: "bg-warn-soft text-warn", bad: "bg-bad-soft text-bad", info: "bg-info-soft text-info" }[tone];
  return <div role={tone === "bad" ? "alert" : live ? "status" : undefined} className={cx("flex items-start gap-2 rounded-lg px-3 py-2 text-sm", toneClass)}>
    {tone === "ok" ? <Check size={14} className="mt-0.5 shrink-0" /> : tone === "info" ? <Info size={14} className="mt-0.5 shrink-0" /> : <TriangleAlert size={14} className="mt-0.5 shrink-0" />}
    <div className="min-w-0 flex-1 text-fg">{children}</div>
    {action}
    {onDismiss && <button type="button" className="icon-btn -my-1 -mr-1.5 size-6" aria-label="Dismiss" onClick={onDismiss}><X size={13} /></button>}
  </div>;
}

export function TextView({ component }: { component: StudioTextComponent }) {
  const blocks = textBlocks(component.text);
  if (blocks.length === 0) return <p className="text-sm text-fg-3">Empty text</p>;
  return <div className="flex flex-col gap-1.5 selectable">
    {blocks.map((block, i) => block.kind === "h1"
      ? <h2 key={i} className="text-[20px] leading-[27px] font-semibold tracking-[-0.018em] text-fg">{block.text}</h2>
      : block.kind === "h2" ? <h3 key={i} className="mt-1 text-base font-semibold text-fg">{block.text}</h3>
      : <p key={i} className="max-w-[68ch] text-[13px] leading-5 text-fg-2 text-pretty">{block.text}</p>)}
  </div>;
}

function targetName(props: Pick<PageViewProps, "doc" | "appNames" | "siteNames">, link: StudioLink): { name: string; outside: boolean } {
  const { doc } = props;
  if (link.kind === "page") return { name: doc.pages[link.pageId]?.name ?? "Removed page", outside: false };
  if (link.kind === "app") {
    if (link.appId === doc.id) return { name: doc.pages[link.pageId ?? doc.homePageId]?.name ?? "Removed page", outside: false };
    return { name: props.appNames?.[link.appId] ?? "Another App", outside: true };
  }
  if (link.kind === "site") return { name: props.siteNames?.[link.siteId] ?? link.siteId, outside: true };
  return { name: link.kind === "mailto" ? "Email" : "Phone", outside: true };
}

function LinkView(props: PageViewProps & { componentId: ComponentId; component: StudioLinkComponent; entry: NavEntry }) {
  const { component, mode, entry } = props;
  const target = targetName(props, component.link);
  const resolved = resolveLink(props.doc, component.link, { params: entry.run?.params ?? {} });
  const disabled = resolved.kind === "disabled" ? resolved.reason : undefined;
  const inert = mode === "edit";
  return <div className="flex flex-wrap items-center gap-2">
    <button type="button" className={cx("group inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface pr-3 pl-2.5 text-sm font-medium text-fg shadow-card transition-colors hover:border-line-2 hover:bg-hover", (disabled || inert) && "cursor-default")}
      disabled={!!disabled && !inert} aria-disabled={inert || undefined} title={disabled ?? (inert ? `Opens ${target.name} in Preview and Live` : undefined)}
      onClick={(event) => {
        if (inert) return;
        event.stopPropagation();
        void props.runner.follow(component.link, { ...(props.openSite ? { openSite: props.openSite } : {}) });
      }}>
      {target.outside ? <ArrowUpRight size={14} className="text-fg-3" /> : <FileText size={14} className="text-fg-3" />}
      {component.label}
    </button>
    {mode === "edit" && <span className="text-xs text-fg-3">{disabled ? <span className="text-warn">{disabled}</span> : <>Opens <b className="font-medium text-fg-2">{target.name}</b>{target.outside ? " · outside this App" : ""}</>}</span>}
  </div>;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function FiltersView(props: PageViewProps & { componentId: ComponentId; component: StudioFiltersComponent; entry: NavEntry }) {
  const { component, componentId, entry, mode } = props;
  const values = entry.state.inputs?.[componentId] ?? {};
  const active = Object.values(values).some((v) => v !== "" && v !== null && v !== undefined);
  if (component.fields.length === 0) {
    return <div className="flex items-center gap-2 rounded-lg border border-dashed border-line-2 px-3 py-2.5 text-sm text-fg-3">
      <ListFilter size={14} /> No filter fields yet.
      {mode === "edit" && props.onConfigure && <button type="button" className="font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg" onClick={(e) => { e.stopPropagation(); props.onConfigure?.(componentId, "configure"); }}>Choose fields</button>}
    </div>;
  }
  return <div role="search" aria-label="Filters" className="flex flex-wrap items-center gap-2">
    {component.fields.map((field) => <FilterInput key={field.key} field={field} value={values[field.key]}
      onChange={(value, debounce) => props.runner.setInput(componentId, field.key, value, { debounce })} />)}
    {active && <button type="button" className="btn btn-ghost h-7 px-2 text-fg-3" onClick={() => props.runner.clearInputs(componentId)}>
      <X size={13} /> Clear
    </button>}
  </div>;
}

function FilterInput({ field, value, onChange }: { field: StudioFilterInput; value: StudioScalar | undefined; onChange(value: StudioScalar | undefined, debounce: boolean): void }) {
  const [text, setText] = useState(value === undefined || value === null ? "" : String(value));
  useEffect(() => setText(value === undefined || value === null ? "" : String(value)), [value]);
  const base = "h-7 rounded-md border border-line bg-field text-sm text-fg outline-none transition-[border-color,box-shadow] hover:border-line-2 focus:border-line-2 focus:shadow-[0_0_0_3px_var(--c-line)]";
  if (field.input === "select") {
    return <label className="relative inline-flex items-center">
      <span className="sr-only">{field.label}</span>
      <select className={cx(base, "max-w-[220px] appearance-none pr-7 pl-2.5", value === undefined || value === "" ? "text-fg-2" : "text-fg")} value={value === undefined || value === null ? "" : String(value)}
        onChange={(e) => {
          const raw = e.target.value;
          const option = field.options?.find((o) => String(o.value) === raw);
          onChange(raw === "" ? undefined : option?.value ?? raw, false);
        }}>
        <option value="">{`Any ${field.label.toLowerCase()}`}</option>
        {field.options?.map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}
      </select>
      <ChevronDown size={13} className="pointer-events-none absolute right-2 text-fg-3" aria-hidden />
    </label>;
  }
  if (field.input === "date") {
    return <label className="inline-flex items-center gap-1.5 text-xs text-fg-3">
      <span>{field.label}</span>
      <input type="date" className={cx(base, "w-[140px] px-2")} value={text} onChange={(e) => { setText(e.target.value); onChange(e.target.value || undefined, false); }} />
    </label>;
  }
  if (field.input === "number") {
    return <label className="inline-flex items-center">
      <span className="sr-only">{field.label}</span>
      <input type="number" inputMode="decimal" placeholder={field.label} className={cx(base, "w-[120px] px-2.5 placeholder:text-fg-3")} value={text}
        onChange={(e) => { setText(e.target.value); const n = Number(e.target.value); onChange(e.target.value === "" || !Number.isFinite(n) ? undefined : n, true); }} />
    </label>;
  }
  return <label className="relative inline-flex min-w-[150px] flex-1 items-center sm:max-w-[240px]">
    <span className="sr-only">{field.label}</span>
    <Search size={13} className="pointer-events-none absolute left-2 text-fg-3" aria-hidden />
    <input type="search" placeholder={field.label} className={cx(base, "w-full pr-2 pl-7 placeholder:text-fg-3")} value={text}
      onChange={(e) => { setText(e.target.value); onChange(e.target.value || undefined, true); }} />
  </label>;
}

// ---------------------------------------------------------------------------
// Values, links in cells
// ---------------------------------------------------------------------------

function Value({ value, format, now, inline }: { value: unknown; format: StudioFormat | undefined; now: number; inline?: boolean }) {
  if (value === undefined || value === null || value === "") return <span className="text-fg-3">—</span>;
  if (format === "datetime" && !inline) {
    const parts = splitDateTime(value, now);
    if (parts) return <span className="flex flex-col leading-[17px] tnum"><b className="font-semibold text-fg">{parts.primary}</b><span className="text-[11px] leading-[14px] text-fg-3">{parts.secondary}</span></span>;
  }
  if (format === "badge") return <span className="inline-flex h-5 items-center rounded-[5px] px-1.5 text-[11px] font-medium whitespace-nowrap text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line-2)]">{formatValue(value, format, now)}</span>;
  if (format === "mono") return <span className="font-mono text-xs text-fg-2">{formatValue(value, format, now)}</span>;
  return <span className={cx(format === "number" && "tnum")}>{formatValue(value, format, now)}</span>;
}

/** A link on a cell or detail value: page/App links navigate, contact links open the mail or phone app (Live only). */
function ValueLink(props: { link: StudioLink; value: unknown; format: StudioFormat | undefined; row: StudioRow; base: PageViewProps; entry: NavEntry; rowKeyText?: string }) {
  const { link, value, base, entry } = props;
  const now = entry.run?.now ?? Date.now();
  const resolved = resolveLink(base.doc, link, { params: entry.run?.params ?? {}, row: props.row, value });
  const text = <Value value={value} format={props.format} now={now} />;
  if (value === undefined || value === null || value === "") return text;
  if (link.kind === "mailto" || link.kind === "tel") {
    const Icon = link.kind === "mailto" ? Mail : Phone;
    if (resolved.kind !== "url") return text;
    if (base.mode !== "live") {
      return <span className="inline-flex items-center gap-1" title={`${link.kind === "mailto" ? "Email" : "Call"} links open in Live only`}>
        <Icon size={12} className="shrink-0 text-fg-3" aria-hidden />{text}
      </span>;
    }
    return <a href={resolved.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
      className="inline-flex items-center gap-1 text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg">
      <Icon size={12} className="shrink-0 text-fg-3" aria-hidden />{formatValue(value, props.format, now)}
    </a>;
  }
  if (resolved.kind === "disabled") return <span title={resolved.reason}>{text}</span>;
  return <button type="button" className="text-left text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg disabled:no-underline"
    disabled={base.mode === "edit"} title={base.mode === "edit" ? `Opens ${targetName(base, link).name} in Preview and Live` : undefined}
    onClick={(e) => { e.stopPropagation(); void base.runner.follow(link, { row: props.row, value, ...(props.rowKeyText ? { fromRow: props.rowKeyText } : {}), ...(base.openSite ? { openSite: base.openSite } : {}) }); }}>
    {formatValue(value, props.format, now)}
  </button>;
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

function DetailView(props: PageViewProps & { componentId: ComponentId; component: StudioDetailComponent; entry: NavEntry }) {
  const { component, entry, mode, componentId } = props;
  if (!component.query) return <Unbound kind="detail" mode={mode} onConfigure={props.onConfigure && ((tab) => props.onConfigure?.(componentId, tab))} />;
  const result = entry.run?.results[component.query];
  const query = props.doc.queries[component.query];
  const blocked = queryProblem(result, query?.connection, mode, props.openIntegrations);
  if (!result) return <DetailSkeleton />;
  if (blocked) return blocked;
  const record = result.status === "ok" ? result.rows[0] : undefined;
  if (!record) return <p className="rounded-lg border border-line px-4 py-6 text-center text-sm text-fg-3">This record wasn’t found, or you can’t see it.</p>;
  const now = entry.run?.now ?? Date.now();
  const title = component.titleField ? readField(record, component.titleField) : undefined;
  const id = readField(record, "id");
  return <section className="flex flex-col gap-3" aria-label={typeof title === "string" ? title : "Record"}>
    {(title !== undefined || id !== undefined) && <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {title !== undefined && <h2 className="text-[20px] leading-[27px] font-semibold tracking-[-0.018em] text-fg selectable">{formatValue(title, undefined, now)}</h2>}
      {id !== undefined && (typeof id === "string" || typeof id === "number") && <span className="rounded-[5px] bg-field px-1.5 py-0.5 font-mono text-2xs text-fg-3 shadow-[inset_0_0_0_1px_var(--c-line)]">{String(id)}</span>}
    </div>}
    {component.fields.length > 0 && <dl className="grid grid-cols-[minmax(96px,160px)_minmax(0,1fr)] overflow-hidden rounded-[10px] text-[12.5px] shadow-[inset_0_0_0_1px_var(--c-line)] @max-[480px]/studio:grid-cols-[96px_minmax(0,1fr)]">
      {component.fields.map((field, i) => {
        const value = readField(record, field.field);
        const last = i === component.fields.length - 1;
        return <Fragment key={`${field.field}-${i}`}>
          <dt className={cx("bg-field px-3 py-2 text-fg-3", !last && "border-b border-line")}>{field.label}</dt>
          <dd className={cx("min-w-0 px-3 py-2 text-fg selectable", !last && "border-b border-line")}>
            {field.link ? <ValueLink link={field.link} value={value} format={field.format} row={record} base={props} entry={entry} /> : <Value value={value} format={field.format} now={now} inline />}
          </dd>
        </Fragment>;
      })}
    </dl>}
  </section>;
}

function DetailSkeleton() {
  return <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading record">
    <Bar w={220} h={14} />
    <div className="grid grid-cols-[140px_1fr] gap-x-3 gap-y-3 rounded-[10px] p-3 shadow-[inset_0_0_0_1px_var(--c-line)]">
      {[90, 160, 70, 120].map((w, i) => <Fragment key={i}><Bar w={60} /><Bar w={w} /></Fragment>)}
    </div>
  </div>;
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

function Bar({ w, h = 8 }: { w: number; h?: number }) {
  return <span className="relative block overflow-hidden rounded bg-active" style={{ width: w, height: h }}>
    <span className="absolute inset-0 animate-shimmer bg-[linear-gradient(90deg,transparent,color-mix(in_srgb,var(--c-fg)_6%,transparent),transparent)]" />
  </span>;
}

function TableSkeleton({ cols = 5, rows = 5, label }: { cols?: number; rows?: number; label: string }) {
  const widths = [[46, 92, 40, 34, 60], [40, 110, 46, 30, 52], [50, 84, 36, 34, 66], [44, 118, 44, 30, 48], [48, 76, 40, 34, 58]];
  return <div className="overflow-hidden rounded-[10px] shadow-[inset_0_0_0_1px_var(--c-line)]" aria-busy="true" aria-label={label}>
    <div className="flex h-8 items-center gap-6 border-b border-line bg-field px-3">{Array.from({ length: cols }, (_, i) => <Bar key={i} w={[30, 64, 28, 34, 52][i % 5] as number} h={6} />)}</div>
    {Array.from({ length: rows }, (_, r) => <div key={r} className={cx("flex h-11 items-center gap-6 px-3", r < rows - 1 && "border-b border-line")}>
      {Array.from({ length: cols }, (_, i) => <Bar key={i} w={widths[r % 5]?.[i % 5] ?? 50} />)}
    </div>)}
  </div>;
}

function Unbound({ kind, mode, onConfigure }: { kind: "table" | "detail"; mode: ViewMode; onConfigure?: (tab: "ask" | "configure") => void }) {
  const noun = kind === "table" ? "table" : "detail";
  return <div className="flex flex-col gap-2">
    {kind === "table" ? <TableSkeleton label="Table not bound yet" /> : <DetailSkeleton />}
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-0.5 text-xs text-fg-3">
      {kind === "table" ? <Table2 size={13} /> : <FileText size={13} />}
      {mode === "edit" && onConfigure ? <>
        <span>Not bound to data yet.</span>
        <button type="button" className="font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg" onClick={(e) => { e.stopPropagation(); onConfigure("ask"); }}>Describe it</button>
        <span>or</span>
        <button type="button" className="font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg" onClick={(e) => { e.stopPropagation(); onConfigure("configure"); }}>configure it manually</button>
      </> : <span>This {noun} isn’t set up yet.</span>}
    </div>
  </div>;
}

/** Friendly state for a query that did not return rows, or undefined when it did. */
function queryProblem(result: StudioQueryResult | undefined, connection: string | undefined, mode: ViewMode, openIntegrations?: () => void): ReactNode | undefined {
  if (!result || result.status === "ok") return undefined;
  if (result.status === "skipped") {
    const text = result.reason === "missing_id" ? "Open this page from a row to choose a record." : result.reason === "parent_unavailable" ? "Waiting on data this depends on." : "Nothing to show yet.";
    return <p className="rounded-lg border border-line px-4 py-6 text-center text-sm text-fg-3">{text}</p>;
  }
  if (result.status === "unavailable") {
    return <div className="flex flex-col items-start gap-2 rounded-lg border border-line px-4 py-4 text-sm" role="status">
      <p className="font-medium text-fg">{result.reason === "needs_sign_in" ? `Sign in to ${connection ?? "this connection"} to see this.` : "Not available to you."}</p>
      <p className="text-fg-3">{result.message}</p>
      {result.reason === "needs_sign_in" && openIntegrations && mode === "live" && <button type="button" className="btn h-7" onClick={openIntegrations}>Open Integrations</button>}
    </div>;
  }
  return <div className="rounded-lg bg-bad-soft px-4 py-3 text-sm" role="alert">
    <p className="font-medium text-bad">The server couldn’t load this.</p>
    <p className="mt-0.5 text-fg-2">{result.message}{result.fields?.length ? ` (fields: ${result.fields.join(", ")})` : ""}</p>
  </div>;
}

function TableView(props: PageViewProps & { componentId: ComponentId; component: StudioTableComponent; entry: NavEntry }) {
  const { component: table, componentId, entry, mode, state, runner, doc } = props;
  const tableRef = useRef<HTMLTableElement>(null);
  const focusRow = entry.focusRow;
  useEffect(() => {
    if (!focusRow || mode === "edit") return;
    const row = tableRef.current?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(focusRow)}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [focusRow, mode]);

  if (!table.query) return <Unbound kind="table" mode={mode} onConfigure={props.onConfigure && ((tab) => props.onConfigure?.(componentId, tab))} />;
  const queryId = table.query;
  const query = doc.queries[queryId];
  const result = entry.run?.results[queryId];
  const now = entry.run?.now ?? Date.now();
  const columns = table.columns;
  const title = table.title;
  const header = title ? <div className="flex items-baseline gap-2"><h3 className="text-[13px] font-semibold text-fg">{title}</h3></div> : null;

  if (!result) return <div className="flex flex-col gap-2">{header}<TableSkeleton cols={Math.min(Math.max(columns.length, 3), 6)} label={`Loading ${title ?? "table"}`} /></div>;
  const problem = queryProblem(result, query?.connection, mode, props.openIntegrations);
  if (problem) return <div className="flex flex-col gap-2">{header}{problem}</div>;
  const ok = result as Extract<StudioQueryResult, { status: "ok" }>;
  const results = entry.run?.results ?? {};
  const rows = ok.rows;
  const sort = effectiveSort(doc, queryId, entry.state) ?? (query?.kind === "list" ? query.sort : undefined);
  const availability = entry.run?.actions[componentId];
  const action = table.batchAction;
  // Live hides an action whose tool the viewer lacks; Edit keeps it visible with the reason.
  const actionHidden = !action || (availability && !availability.available && availability.reason === "tool_missing" && mode !== "edit");
  const selectable = !!table.selection && !actionHidden;
  const selected = entry.selection[componentId] ?? [];
  const selectedKeys = new Set(selected.map(rowKey));
  const eligibleRows = rows.filter((row) => isRowSelectable(table, row));
  const allSelected = eligibleRows.length > 0 && eligibleRows.every((row) => { const id = rowIdOf(table, row); return id !== undefined && selectedKeys.has(rowKey(id)); });
  const rowLink = table.rowLink;
  const rowButtons = table.rowButtons ?? [];
  const brokenJoins = [...new Set(columns.filter((c) => c.from).map((c) => c.from as QueryId))]
    .map((id) => ({ id, result: results[id] }))
    .filter(({ result: r }) => r && (r.status === "error" || r.status === "unavailable"));
  const inputsActive = Object.values(entry.state.inputs ?? {}).some((values) => Object.values(values).some((v) => v !== "" && v !== null && v !== undefined));
  const rowTarget = rowLink ? targetName(props, rowLink) : undefined;
  const firstText = columns.find((c) => !c.format || c.format === "text") ?? columns[0];
  const labelFor = (row: StudioRow) => {
    const value = firstText && cellValue(doc, firstText, row, results);
    const id = rowIdOf(table, row);
    return value == null || value === "" ? (id == null ? "row" : `#${id}`) : formatValue(value, firstText?.format, now);
  };
  const statusColumn = columns.find((c) => !c.from && table.selection?.when?.some((test) => c.field === test.field))
    ?? columns.find((c) => c.format === "badge");
  const timeColumn = columns.find((c) => c.format === "datetime");
  const busy = state.acting || state.loading || !!state.error;

  const follow = (link: StudioLink, row: StudioRow, key?: string) => {
    if (mode === "edit") return;
    void runner.follow(link, { row, ...(key ? { fromRow: key } : {}), ...(props.openSite ? { openSite: props.openSite } : {}) });
  };

  return <div className="flex flex-col gap-2" data-studio-table={componentId}>
    {header}
    {selectable && <div className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 rounded-[10px] bg-field px-3 py-1.5 text-xs text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line)]" role="status" aria-live="polite">
      <span><b className="font-semibold text-fg tnum">{selected.length}</b> selected</span>
      <span className="text-fg-3">·</span>
      <span className="tnum">{eligibleRows.length} can be selected on this page</span>
      {eligibleRows.length > 0 && <button type="button" className="btn btn-ghost ml-auto h-6 px-2 text-xs" disabled={busy} onClick={() => runner.toggleAll(componentId)}>
        {allSelected ? "Clear selection" : "Select all on this page"}
      </button>}
    </div>}
    <div className="@container/records overflow-x-auto rounded-[10px] border border-line">
      <table ref={tableRef} className={cx("w-full border-separate border-spacing-0 text-[12.5px]", (rowButtons.length > 0 || table.selection) && "studio-records")} aria-label={title ?? componentTitle(doc, componentId)}
        aria-busy={state.loading || undefined}>
        <thead>
          <tr>
            {selectable && <th scope="col" className="w-9 border-b border-line bg-field pr-0 pl-3"><span className="sr-only">Select</span></th>}
            {columns.map((column, i) => <HeaderCell key={`${column.field}-${i}`} column={column} sort={sort} mode={mode}
              onSort={() => runner.toggleSort(queryId, column.field)} />)}
            {rowButtons.length > 0 && <th scope="col" className="sticky right-0 w-px border-b border-line bg-surface px-2 [background-image:linear-gradient(var(--c-field),var(--c-field))]"><span className="sr-only">Actions</span></th>}
            {rowLink && <th scope="col" className="w-7 border-b border-line bg-field pr-2.5"><span className="sr-only">Opens</span></th>}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? <tr><td colSpan={columns.length + (selectable ? 1 : 0) + (rowButtons.length ? 1 : 0) + (rowLink ? 1 : 0)} className="h-24 px-4 text-center text-sm text-fg-2">
            {table.emptyText ?? "No rows to show."}
            {inputsActive && <> <button type="button" className="font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg" onClick={() => {
              for (const id of Object.keys(entry.state.inputs ?? {}) as ComponentId[]) runner.clearInputs(id);
            }}>Clear filters</button></>}
          </td></tr> : rows.map((row, r) => {
            const id = rowIdOf(table, row);
            const key = id === undefined ? `idx:${r}` : rowKey(id);
            const eligible = selectable && isRowSelectable(table, row);
            const isSelected = id !== undefined && selectedKeys.has(rowKey(id));
            const last = r === rows.length - 1;
            const td = cx("h-11 px-3 py-1.5 align-middle", !last && "border-b border-line");
            const clickable = !!rowLink && mode !== "edit";
            const rowLabel = labelFor(row);
            const status = statusColumn ? formatValue(cellValue(doc, statusColumn, row, results), "badge", now) : undefined;
            return <tr key={key} data-row-key={key}
              className={cx("transition-colors duration-75", clickable && "cursor-pointer hover:bg-field focus-visible:bg-field focus-visible:outline-none", isSelected && "bg-info-soft", key === focusRow && mode !== "edit" && "animate-[studio-flash_1.6s_ease-out]")}
              tabIndex={clickable ? 0 : undefined}
              aria-label={clickable && rowTarget ? `${rowLabel}. Opens ${rowTarget.name}` : undefined}
              onClick={clickable ? () => rowLink && follow(rowLink, row, key) : undefined}
              onKeyDown={clickable ? (e) => { if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); if (rowLink) follow(rowLink, row, key); } } : undefined}>
              {selectable && <td className={cx(td, "w-9 pr-0 pl-3")} onClick={(e) => e.stopPropagation()}>
                <input type="checkbox" className="size-4 accent-[var(--c-primary)] disabled:opacity-40" checked={isSelected} disabled={!eligible || busy}
                  aria-label={`Select ${rowLabel}${!eligible && status ? ` (${status}, can’t be selected)` : ""}`}
                  title={!eligible ? (status ? `${status}: can’t be selected` : "Can’t be selected") : undefined}
                  onChange={() => id !== undefined && runner.toggleRow(componentId, id)} onKeyDown={(e) => e.stopPropagation()} />
              </td>}
              {columns.map((column, c) => {
                const raw = cellValue(doc, column, row, results);
                const missingName = column === firstText && column.from && (raw == null || raw === "");
                const value = missingName ? rowLabel : raw;
                const avatar = c === 0 && column.from && typeof raw === "string" && raw;
                const primary = column === firstText || column === timeColumn || (table.selection && column === statusColumn);
                return <td key={`${column.field}-${c}`} data-label={column.label}
                  className={cx(td, "max-w-[300px] whitespace-nowrap", !eligible && selectable && "text-fg-2",
                    column === firstText && "studio-name", !primary && "studio-secondary", (column.link || column.format === "badge") && "studio-self-labeled")}>
                  <span className="flex items-center gap-2 [&>span:last-child]:truncate">
                    {avatar && <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-active text-[10px] font-semibold text-fg-2">{initials(raw)}</span>}
                    <span className="min-w-0">{column.link && !missingName ? <ValueLink link={column.link} value={value} format={column.format} row={row} base={props} entry={entry} rowKeyText={key} />
                      : <Value value={value} format={column.format} now={now} />}</span>
                  </span>
                </td>;
              })}
              {rowButtons.length > 0 && <td className={cx(td, "studio-actions sticky right-0 w-px bg-surface px-2 text-right whitespace-nowrap")} onClick={(e) => e.stopPropagation()}>
                <span className="inline-flex gap-1.5">
                  {rowButtons.map((button, b) => {
                    const resolved = resolveLink(doc, button.link, { params: entry.run?.params ?? {}, row });
                    const disabled = resolved.kind === "disabled" ? resolved.reason : undefined;
                    return <button key={b} type="button" className="inline-flex min-h-7 items-center gap-1 rounded-[7px] border border-line-2 bg-surface pr-1.5 pl-2.5 text-xs font-medium text-fg transition-colors hover:bg-hover disabled:opacity-45"
                      disabled={mode !== "edit" && !!disabled} aria-disabled={mode === "edit" || undefined}
                      title={disabled ?? (mode === "edit" ? `Opens ${targetName(props, button.link).name} in Preview and Live` : undefined)}
                      aria-label={`${button.label} for ${rowLabel}`}
                      onKeyDown={(e) => e.stopPropagation()}
                      onClick={() => follow(button.link, row, key)}>
                      {button.label}<ChevronRight size={13} className="shrink-0 text-fg-2" aria-hidden />
                    </button>;
                  })}
                </span>
              </td>}
              {rowLink && <td className={cx(td, "w-7 pr-2.5 pl-0 text-right text-fg-3")} aria-hidden>
                {rowTarget?.outside ? <ArrowUpRight size={14} className="inline" /> : <ChevronRight size={14} className="inline" />}
              </td>}
            </tr>;
          })}
        </tbody>
      </table>
    </div>
    <TableFooter {...props} queryId={queryId} result={ok} rowTarget={rowTarget} />
    {brokenJoins.map(({ id, result: r }) => <p key={id} className="flex items-center gap-1.5 px-0.5 text-xs text-warn" role="status">
      <TriangleAlert size={12} /> Some columns couldn’t load ({doc.queries[id]?.resource ?? "joined data"}): {r && "message" in r ? r.message : "unavailable"}. The rest of the table is current.
    </p>)}
    {action && !actionHidden && <ActionBar {...props} componentId={componentId} table={table} selected={selected}
      selectedNames={rows.filter((row) => {
        const id = rowIdOf(table, row);
        return id !== undefined && selectedKeys.has(rowKey(id));
      }).map(labelFor)} />}
  </div>;
}

function HeaderCell({ column, sort, mode, onSort }: { column: StudioColumn; sort?: { field: string; dir: "asc" | "desc" }; mode: ViewMode; onSort(): void }) {
  const sortable = column.sortable && !column.from && !column.field.includes(".");
  const active = sort?.field === column.field && !column.from;
  const cls = "h-8 border-b border-line bg-field px-3 text-left text-[11.5px] font-medium whitespace-nowrap text-fg-2";
  if (!sortable) return <th scope="col" className={cls}>{column.label}</th>;
  return <th scope="col" className={cls} aria-sort={active ? (sort?.dir === "asc" ? "ascending" : "descending") : "none"}>
    <button type="button" className={cx("inline-flex items-center gap-1 rounded hover:text-fg", active && "text-fg")} onClick={onSort}
      title={mode === "live" ? undefined : "Sorts the sample rows here; Live sorts on the server"}>
      {column.label}
      {active ? (sort?.dir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} />) : null}
    </button>
  </th>;
}

function TableFooter(props: PageViewProps & { queryId: QueryId; result: Extract<StudioQueryResult, { status: "ok" }>; rowTarget?: { name: string; outside: boolean }; entry: NavEntry }) {
  const { result, mode, runner, queryId, state } = props;
  const page = result.page ?? 1;
  const paged = page > 1 || result.hasMore;
  const caption = mode === "edit" && props.rowTarget
    ? <span className="inline-flex items-center gap-1.5">Rows open <b className="font-medium text-fg">{props.rowTarget.name}</b>{props.rowTarget.outside ? <ArrowUpRight size={12} /> : <span className="rounded-[4px] bg-active px-1.5 text-2xs font-semibold text-fg-2">This App</span>}</span>
    : null;
  if (!paged && !caption) return null;
  return <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 px-0.5 text-xs text-fg-3">
    {paged && <nav aria-label="Pages" className="flex items-center gap-1.5">
      <button type="button" className="btn h-6 gap-0.5 px-1.5 text-xs" disabled={page <= 1 || state.loading} onClick={() => runner.setPage(queryId, page - 1)} aria-label="Previous page">
        <ChevronLeft size={13} /> Prev
      </button>
      <span className="tnum min-w-[52px] text-center text-fg-2" aria-current="page">Page {page}</span>
      <button type="button" className="btn h-6 gap-0.5 px-1.5 text-xs" disabled={!result.hasMore || state.loading} onClick={() => runner.setPage(queryId, page + 1)} aria-label="Next page">
        Next <ChevronRight size={13} />
      </button>
      {state.loading && <Spinner size={12} />}
    </nav>}
    {caption && <span className="ml-auto">{caption}</span>}
  </div>;
}

function ActionBar(props: PageViewProps & { componentId: ComponentId; table: StudioTableComponent; selected: (string | number)[]; selectedNames: string[]; entry: NavEntry }) {
  const { table, componentId, selected, entry, state, runner, mode } = props;
  const action = table.batchAction as NonNullable<StudioTableComponent["batchAction"]>;
  const availability = entry.run?.actions[componentId];
  const max = availability?.available ? availability.maxSelected : (action.maxSelected ?? 100);
  const record = action.record ? entry.run?.results[action.record] : undefined;
  const recordRow = record?.status === "ok" ? record.rows[0] : undefined;
  const confirm = state.confirm?.componentId === componentId ? state.confirm : undefined;
  const error = state.actionError?.componentId === componentId ? state.actionError.message : undefined;
  const notice = state.notice?.componentId === componentId ? state.notice : undefined;
  const confirmRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (confirm) confirmRef.current?.querySelector<HTMLButtonElement>("[data-confirm]")?.focus(); }, [confirm]);
  const unavailable = availability && !availability.available ? availability : undefined;
  const over = selected.length > max;
  const busy = state.acting || state.loading || !!state.error;
  const disabled = selected.length === 0 || over || !!unavailable || busy;
  const actionLabel = mode === "live" ? action.label : `Simulate “${action.label}”`;

  if (confirm) {
    const title = confirm.dryRun ? `${actionLabel} · ${confirm.ids.length} selected`
      : renderConfirmText(action.confirm.title, { count: confirm.ids.length, ...(recordRow ? { record: recordRow } : {}) });
    const message = action.confirm.message ? renderConfirmText(action.confirm.message, { count: confirm.ids.length, ...(recordRow ? { record: recordRow } : {}) }) : undefined;
    return <div ref={confirmRef} role="alertdialog" aria-label={title} aria-describedby={`${componentId}-confirm-text`}
      className="flex flex-wrap items-center gap-2.5 rounded-[10px] bg-field p-3 shadow-[inset_0_0_0_1px_var(--c-line-2)] animate-rise-in"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); runner.cancelAction(); } }}>
      <div className="min-w-0 flex-[1_1_100%] text-[12.5px]" id={`${componentId}-confirm-text`}>
        <p className="font-semibold text-fg">{title}</p>
        {props.selectedNames.length > 0 && <p className="mt-0.5 font-medium text-fg [overflow-wrap:anywhere]">
          {props.selectedNames.slice(0, 5).join(", ")}{props.selectedNames.length > 5 && ` and ${props.selectedNames.length - 5} more`}
        </p>}
        {confirm.dryRun && <p className="mt-1 text-xs font-medium text-warn">Sample data only. Nothing will be sent or saved.</p>}
        {message && <p className="mt-0.5 text-fg-2">{confirm.dryRun && <span className="font-medium">In Live · </span>}{message}</p>}
      </div>
      <button type="button" className="btn ml-auto h-7" onClick={() => runner.cancelAction()} disabled={state.acting}>Cancel</button>
      <button type="button" data-confirm className={cx("btn h-7", !confirm.dryRun && action.tone === "danger" ? "btn-danger border-line" : "btn-primary")} disabled={busy}
        onClick={() => void runner.confirmAction()}>
        {state.acting && <Spinner size={12} className="text-primary-ink" />}
        {confirm.dryRun ? "Simulate" : (action.confirm.confirmLabel ?? action.label)}
      </button>
    </div>;
  }
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1">
    <button type="button" className={cx("btn h-8 px-3", mode === "live" && action.tone === "danger" ? "btn-danger" : "btn-primary")} disabled={disabled}
      onClick={() => runner.requestAction(componentId)}>
      {selected.length ? `${actionLabel} · ${selected.length}` : actionLabel}
    </button>
    <span className="text-xs text-fg-3" role={error ? undefined : "note"}>
      {unavailable ? (mode === "edit" && unavailable.reason === "tool_missing" ? `Hidden in Live: ${unavailable.message}` : unavailable.message)
        : over ? `Select at most ${max} ${max === 1 ? "row" : "rows"}.`
        : notice || error ? null
        : mode !== "live" ? "Sample data only. No changes will be made."
        : selected.length === 0 ? "Select rows to continue." : null}
    </span>
    {error && <p className="flex-[1_1_100%] text-xs text-bad" role="alert">{error} Your selection is kept.</p>}
    {notice && <p className={cx("flex flex-[1_1_100%] items-center gap-1.5 text-xs", notice.tone === "ok" ? "text-ok" : "text-warn")} role="status">
      {notice.tone === "ok" ? <Check size={13} /> : <Info size={13} className="shrink-0" />}{notice.text}
      <button type="button" className="icon-btn size-5" aria-label="Dismiss" onClick={() => runner.dismissNotice()}><X size={11} /></button>
    </p>}
  </div>;
}
