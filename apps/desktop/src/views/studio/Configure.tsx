import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpRight, Database, FileText, Plus, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react";
import {
  type AppDoc,
  type AppId,
  type ComponentId,
  type McpServerConfig,
  type PageId,
  type QueryId,
  STUDIO_LIMITS,
  type StudioAppSummary,
  type StudioColumn,
  type StudioConnectionMetadata,
  type StudioDetailComponent,
  type StudioFilterOp,
  type StudioFiltersComponent,
  type StudioFormat,
  type StudioLink,
  type StudioLinkComponent,
  type StudioLinkValue,
  type StudioListQuery,
  type StudioOp,
  type StudioPageParam,
  type StudioQuery,
  type StudioTableComponent,
  type StudioTextComponent,
  studioQueryFilters,
} from "@helm/protocol";
import { cx, Spinner } from "../../components/ui";
import {
  bindTableOps,
  columnFromOption,
  constValueText,
  defaultColumnOptions,
  fieldLabel,
  type FieldOption,
  guessFormat,
  incomingLinks,
  metadataFor,
  newDetailPageOps,
  newQueryId,
  pageOf,
  parseConstValue,
  reconnectOptions,
  requiredParams,
  resourceFieldOptions,
  setTableColumnsOps,
  setTableFilterFieldsOps,
  tableFilterPaths,
  updateQueryOps,
  updateTableOps,
} from "./model";
import { STUDIO_SAMPLE_CONNECTION, studioConnections } from "./starters";

/**
 * Manual configuration for each component type and for pages. Every control writes typed ops through
 * `apply` (one `studio.save` per change); text fields commit on blur or Enter, never per keystroke.
 * Field pickers list only fields from the connection's discovered metadata (or the sample fields).
 */

export type ConfigureContext = {
  doc: AppDoc;
  now: number;
  apply(ops: StudioOp[], label?: string): boolean;
  /** Discovered metadata by connection id (null: discovery failed or returned nothing). */
  metadata: Readonly<Record<string, StudioConnectionMetadata | null>>;
  metadataErrors: Readonly<Record<string, string>>;
  discovering: ReadonlySet<string>;
  discover(connection: string): void;
  servers: readonly McpServerConfig[];
  apps: readonly StudioAppSummary[];
  sites: readonly { id: string; name: string }[];
  loadApp(appId: AppId): Promise<AppDoc | null>;
  select(componentId: ComponentId | undefined): void;
  openPage(pageId: PageId): void;
  /** Close the Builder (after removing a component). */
  close(): void;
};

const FORMATS: { value: StudioFormat | ""; label: string }[] = [
  { value: "", label: "Text" },
  { value: "number", label: "Number" },
  { value: "date", label: "Date" },
  { value: "datetime", label: "Date + time" },
  { value: "badge", label: "Status" },
  { value: "mono", label: "Code" },
];
const OPS: { value: StudioFilterOp; label: string }[] = [
  { value: "eq", label: "is" },
  { value: "neq", label: "is not" },
  { value: "in", label: "is one of" },
  { value: "ilike", label: "contains" },
  { value: "gt", label: ">" },
  { value: "gte", label: "≥" },
  { value: "lt", label: "<" },
  { value: "lte", label: "≤" },
  { value: "is_null", label: "is empty" },
];

// ---------------------------------------------------------------------------
// Layout primitives
// ---------------------------------------------------------------------------

export function Row({ label, children, top, hint }: { label: string; children: ReactNode; top?: boolean; hint?: ReactNode }) {
  return <div className={cx("grid min-h-[38px] grid-cols-[92px_minmax(0,1fr)] gap-x-2.5 border-b border-line py-1.5 last:border-b-0", top ? "items-start pt-2.5" : "items-center")}>
    <span className={cx("text-xs text-fg-2", top && "pt-1")}>{label}</span>
    <div className="flex min-w-0 flex-col gap-1">{children}{hint && <span className="text-2xs leading-[14px] text-fg-3">{hint}</span>}</div>
  </div>;
}

export function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return <section className="flex flex-col">
    <div className="flex items-center gap-2 pt-3 pb-1"><h4 className="section-title">{title}</h4><span className="ml-auto">{action}</span></div>
    {children}
  </section>;
}

const smallField = "h-7 min-w-0 rounded-md border border-line bg-field px-2 text-[12.5px] text-fg outline-none transition-[border-color,box-shadow] hover:border-line-2 focus:border-line-2 focus:shadow-[0_0_0_3px_var(--c-line)] disabled:opacity-50";
const smallSelect = cx(smallField, "appearance-none pr-6 bg-[url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' fill='none' stroke='%238a909c' stroke-width='1.6' viewBox='0 0 24 24'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")] bg-[length:12px] bg-[right_6px_center] bg-no-repeat");

/** Text input that commits on blur or Enter (one save per edit, not per keystroke). */
export function CommitInput({ value, onCommit, label, placeholder, className, multiline, maxLength }: {
  value: string; onCommit(value: string): void; label: string; placeholder?: string; className?: string; multiline?: boolean; maxLength?: number;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => { if (text !== value) onCommit(text); };
  if (multiline) {
    return <textarea aria-label={label} placeholder={placeholder} maxLength={maxLength} rows={4} value={text}
      className={cx(smallField, "h-auto resize-y py-1.5 leading-5", className)}
      onChange={(e) => setText(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); } if (e.key === "Escape") setText(value); }} />;
  }
  return <input aria-label={label} placeholder={placeholder} maxLength={maxLength} value={text} className={cx(smallField, className)}
    onChange={(e) => setText(e.target.value)} onBlur={commit}
    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } if (e.key === "Escape") setText(value); }} />;
}

function Switch({ checked, onChange, label, disabled, title }: { checked: boolean; onChange(next: boolean): void; label: ReactNode; disabled?: boolean; title?: string }) {
  return <button type="button" role="switch" aria-checked={checked} disabled={disabled} title={title} onClick={() => onChange(!checked)}
    className="inline-flex items-center gap-2 text-left text-[12.5px] text-fg disabled:opacity-45">
    <span className={cx("relative h-4 w-[26px] shrink-0 rounded-full transition-colors", checked ? "bg-primary" : "bg-active shadow-[inset_0_0_0_1px_var(--c-line-2)]")}>
      <span className={cx("absolute top-0.5 left-0.5 size-3 rounded-full transition-transform", checked ? "translate-x-2.5 bg-primary-ink" : "bg-fg-3")} />
    </span>
    {label}
  </button>;
}

function Chip({ pressed, onClick, children, title }: { pressed: boolean; onClick(): void; children: ReactNode; title?: string }) {
  return <button type="button" aria-pressed={pressed} title={title} onClick={onClick}
    className={cx("h-[22px] rounded-md px-2 text-[11.5px] transition-colors", pressed ? "bg-active text-fg shadow-[inset_0_0_0_1px_var(--c-line-2)]" : "text-fg-3 shadow-[inset_0_0_0_1px_var(--c-line)] hover:text-fg-2")}>
    {children}
  </button>;
}

function Footer({ ctx, componentId, label }: { ctx: ConfigureContext; componentId: ComponentId; label: string }) {
  const pageId = pageOf(ctx.doc, componentId);
  const list = pageId ? ctx.doc.pages[pageId]?.components ?? [] : [];
  const index = list.indexOf(componentId);
  return <div className="flex flex-wrap items-center gap-1.5 pt-3">
    <button type="button" className="btn btn-ghost h-6 px-1.5 text-xs" disabled={index <= 0} onClick={() => ctx.apply([{ op: "moveComponent", componentId, index: index - 1 }], `Move ${label} up`)}>
      <ArrowUp size={12} /> Up
    </button>
    <button type="button" className="btn btn-ghost h-6 px-1.5 text-xs" disabled={index < 0 || index >= list.length - 1} onClick={() => ctx.apply([{ op: "moveComponent", componentId, index: index + 1 }], `Move ${label} down`)}>
      <ArrowDown size={12} /> Down
    </button>
    <span className="ml-auto text-2xs text-fg-3">Saves as you go</span>
    <button type="button" className="btn btn-danger h-6 border-transparent px-1.5 text-xs" onClick={() => {
      if (ctx.apply([{ op: "removeComponent", componentId }], `Remove ${label}`)) { ctx.select(undefined); ctx.close(); }
    }}>
      <Trash2 size={12} /> Remove
    </button>
  </div>;
}

// ---------------------------------------------------------------------------
// Connection + resource source
// ---------------------------------------------------------------------------

function ConnectionSelect({ ctx, value, onChange, label = "Connection" }: { ctx: ConfigureContext; value: string | undefined; onChange(id: string): void; label?: string }) {
  const known = value === undefined || value === STUDIO_SAMPLE_CONNECTION || ctx.servers.some((s) => s.id === value);
  return <select aria-label={label} className={cx(smallSelect, "w-full")} value={value ?? ""} onChange={(e) => e.target.value && onChange(e.target.value)}>
    {value === undefined && <option value="">Choose a connection…</option>}
    <option value={STUDIO_SAMPLE_CONNECTION}>Sample data (offline)</option>
    {ctx.servers.map((s) => <option key={s.id} value={s.id} disabled={!s.enabled}>{s.name || s.id}{s.enabled ? "" : " (disabled)"}</option>)}
    {!known && value && <option value={value}>{value} (not registered)</option>}
  </select>;
}

/** "Fields: discovered … · Refresh" for a connection; discovery reads tools/list and schema only. */
function MetadataStatus({ ctx, connection }: { ctx: ConfigureContext; connection: string }) {
  if (connection === STUDIO_SAMPLE_CONNECTION) return <span className="text-2xs text-fg-3">Sample fields · works offline · can’t publish until you choose a server</span>;
  const server = ctx.servers.find((s) => s.id === connection);
  const meta = ctx.metadata[connection];
  const busy = ctx.discovering.has(connection);
  const error = ctx.metadataErrors[connection];
  if (!server) return <span className="flex items-center gap-1 text-2xs text-warn"><TriangleAlert size={11} /> “{connection}” isn’t registered on this pod. Choose another connection.</span>;
  if (!server.enabled) return <span className="flex items-center gap-1 text-2xs text-warn"><TriangleAlert size={11} /> {server.name || server.id} is disabled in Integrations.</span>;
  return <span className="flex flex-wrap items-center gap-x-1.5 text-2xs text-fg-3">
    {error ? <span className="text-bad">{error}</span>
      : meta ? <span>{meta.resources.length} resources · {meta.tools.length} tools · discovered {relative(meta.fetchedAt, ctx.now)}</span>
      : <span>Fields not discovered yet.</span>}
    <button type="button" className="inline-flex items-center gap-1 font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg disabled:opacity-50"
      disabled={busy} onClick={() => ctx.discover(connection)}>
      {busy ? <Spinner size={11} /> : <RefreshCw size={11} />}{meta ? "Refresh fields" : "Discover fields"}
    </button>
  </span>;
}

export function relative(iso: string, now: number): string {
  const diff = Math.max(0, now - new Date(iso).getTime());
  if (!Number.isFinite(diff)) return "recently";
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function ResourceSelect({ meta, value, onChange }: { meta: StudioConnectionMetadata | undefined; value: string | undefined; onChange(resource: string): void }) {
  const names = meta?.resources.map((r) => r.resource) ?? [];
  if (!meta) return <span className="text-xs text-fg-3">Discover fields to choose what to show.</span>;
  if (names.length === 0) return <span className="text-xs text-fg-3">This connection lists no resources.</span>;
  return <select aria-label="Resource" className={cx(smallSelect, "w-full")} value={value ?? ""} onChange={(e) => e.target.value && onChange(e.target.value)}>
    {!value && <option value="">Choose what to show…</option>}
    {names.map((name) => <option key={name} value={name} title={name}>{fieldLabel(name)}</option>)}
    {value && !names.includes(value) && <option value={value}>{value} (not listed)</option>}
  </select>;
}

// ---------------------------------------------------------------------------
// Link targets
// ---------------------------------------------------------------------------

type TargetKind = "none" | "page" | "new" | "app" | "site" | "mailto" | "tel";

/**
 * Where a click goes, chosen explicitly: nothing, a page in this App (with row values as params), a new
 * detail page, another App, a Site, or (on cells) email / phone from the value.
 */
export function LinkTargetPicker({ ctx, value, onChange, rowFields, allow, newDetail, label, sourcePageId }: {
  ctx: ConfigureContext;
  /** Page the link sits on (its params can be passed along). */
  sourcePageId: PageId;
  value: StudioLink | undefined;
  onChange(link: StudioLink | undefined, extraOps?: StudioOp[]): void;
  /** Row fields a param can read (row links); undefined outside a row. */
  rowFields?: readonly string[];
  allow: readonly TargetKind[];
  /** Create a new detail page for this table's rows. */
  newDetail?: () => { ops: StudioOp[]; link: StudioLink } | undefined;
  label: string;
}) {
  const { doc } = ctx;
  const kind: TargetKind = !value ? "none" : value.kind === "app" && value.appId === doc.id ? "page" : value.kind;
  const [appDoc, setAppDoc] = useState<AppDoc | null | undefined>(undefined);
  const targetAppId = value?.kind === "app" && value.appId !== doc.id ? value.appId : undefined;
  useEffect(() => {
    let alive = true;
    setAppDoc(undefined);
    if (targetAppId) void ctx.loadApp(targetAppId).then((d) => alive && setAppDoc(d), () => alive && setAppDoc(null));
    return () => { alive = false; };
  }, [targetAppId]);
  const pages = Object.keys(doc.pages) as PageId[];
  const otherApps = ctx.apps.filter((a) => a.id !== doc.id);

  const defaultParams = (params: Readonly<Record<string, StudioPageParam>> | undefined): Record<string, StudioLinkValue> | undefined => {
    const out: Record<string, StudioLinkValue> = {};
    for (const [name, p] of Object.entries(params ?? {})) {
      if (p.required === false) continue;
      if (rowFields) out[name] = { row: rowFields.includes("id") ? "id" : (rowFields[0] ?? "id") };
    }
    return Object.keys(out).length ? out : undefined;
  };
  const choose = (next: TargetKind) => {
    if (next === kind) return;
    if (next === "none") onChange(undefined);
    else if (next === "page") {
      const target = pages.find((id) => id !== sourcePageId) ?? doc.homePageId;
      const params = defaultParams(doc.pages[target]?.params);
      onChange({ kind: "page", pageId: target, ...(params ? { params } : {}) });
    } else if (next === "new") {
      const made = newDetail?.();
      if (made) onChange(made.link, made.ops);
    } else if (next === "app") {
      const first = otherApps[0];
      if (first) onChange({ kind: "app", appId: first.id });
    } else if (next === "site") {
      const first = ctx.sites[0];
      if (first) onChange({ kind: "site", siteId: first.id });
    } else onChange({ kind: next });
  };
  const options: { kind: TargetKind; title: string; detail: string; disabled?: string }[] = [
    { kind: "none", title: "Nothing", detail: "" },
    { kind: "page", title: "A page in this App", detail: "Passes the row’s values as page params" },
    ...(newDetail ? [{ kind: "new" as const, title: "New detail page", detail: "Creates a page that shows the clicked record" }] : []),
    { kind: "app", title: "Another App", detail: "Opens its published version", ...(otherApps.length ? {} : { disabled: "You have no other Apps" }) },
    { kind: "site", title: "A Site", detail: "Opens a Site from your sidebar", ...(ctx.sites.length ? {} : { disabled: "No Sites installed" }) },
    { kind: "mailto", title: "Email the value", detail: "Opens the mail app in Live" },
    { kind: "tel", title: "Call the value", detail: "Opens the phone app in Live" },
  ];
  const targetPage = value?.kind === "page" ? value.pageId : value?.kind === "app" && value.appId === doc.id ? (value.pageId ?? doc.homePageId) : undefined;
  const targetParams = targetPage ? doc.pages[targetPage]?.params : value?.kind === "app" && appDoc ? appDoc.pages[value.pageId ?? appDoc.homePageId]?.params : undefined;

  return <div className="flex flex-col gap-1.5">
    <div role="radiogroup" aria-label={label} className="flex flex-col gap-0.5">
      {options.filter((o) => allow.includes(o.kind)).map((o) => {
        const on = kind === o.kind;
        return <button key={o.kind} type="button" role="radio" aria-checked={on} disabled={!!o.disabled} title={o.disabled}
          onClick={() => choose(o.kind)}
          className={cx("grid grid-cols-[14px_minmax(0,1fr)] items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-field disabled:opacity-45", on && "bg-field")}>
          <span className={cx("size-3.5 rounded-full", on ? "shadow-[inset_0_0_0_4.5px_var(--c-primary)]" : "shadow-[inset_0_0_0_1.5px_var(--c-line-2)]")} />
          <span className="min-w-0"><span className="block text-[12.5px] font-medium text-fg">{o.title}</span>
            {(o.disabled || o.detail) && <span className="block text-2xs leading-[14px] text-fg-3">{o.disabled ?? o.detail}</span>}</span>
        </button>;
      })}
    </div>
    {kind === "page" && targetPage && <div className="flex flex-col gap-1.5 rounded-md bg-field p-2">
      <select aria-label="Target page" className={cx(smallSelect, "w-full")} value={targetPage} onChange={(e) => {
        const pageId = e.target.value as PageId;
        const params = defaultParams(doc.pages[pageId]?.params);
        onChange({ kind: "page", pageId, ...(params ? { params } : {}) });
      }}>
        {pages.map((id) => <option key={id} value={id}>{doc.pages[id]?.name}{id === doc.homePageId ? " (Home)" : ""}</option>)}
      </select>
      <ParamMapping ctx={ctx} sourcePageId={sourcePageId} params={targetParams} value={value?.kind === "page" || value?.kind === "app" ? value.params : undefined} rowFields={rowFields}
        onChange={(params) => value && (value.kind === "page" || value.kind === "app") && onChange({ ...value, ...(params ? { params } : { params: undefined }) } as StudioLink)} />
    </div>}
    {kind === "app" && value?.kind === "app" && <div className="flex flex-col gap-1.5 rounded-md bg-field p-2">
      <select aria-label="Target App" className={cx(smallSelect, "w-full")} value={value.appId} onChange={(e) => onChange({ kind: "app", appId: e.target.value as AppId })}>
        {otherApps.map((a) => <option key={a.id} value={a.id}>{a.name}{a.publishedRevision === null ? " (not published)" : ""}</option>)}
        {!otherApps.some((a) => a.id === value.appId) && <option value={value.appId}>Removed App</option>}
      </select>
      {appDoc === undefined ? <span className="text-2xs text-fg-3">Loading its pages…</span>
        : appDoc === null ? <span className="text-2xs text-warn">That App isn’t available; the link renders disabled.</span>
        : <>
          <select aria-label="Target App page" className={cx(smallSelect, "w-full")} value={value.pageId ?? appDoc.homePageId} onChange={(e) => {
            const pageId = e.target.value as PageId;
            const params = defaultParams(appDoc.pages[pageId]?.params);
            onChange({ kind: "app", appId: value.appId, ...(pageId === appDoc.homePageId ? {} : { pageId }), ...(params ? { params } : {}) });
          }}>
            {(Object.keys(appDoc.pages) as PageId[]).map((id) => <option key={id} value={id}>{appDoc.pages[id]?.name}{id === appDoc.homePageId ? " (Home)" : ""}</option>)}
          </select>
          <ParamMapping ctx={ctx} sourcePageId={sourcePageId} params={targetParams} value={value.params} rowFields={rowFields}
            onChange={(params) => onChange({ ...value, ...(params ? { params } : { params: undefined }) } as StudioLink)} />
        </>}
    </div>}
    {kind === "site" && value?.kind === "site" && <select aria-label="Target Site" className={cx(smallSelect, "w-full")} value={value.siteId} onChange={(e) => onChange({ kind: "site", siteId: e.target.value })}>
      {ctx.sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      {!ctx.sites.some((s) => s.id === value.siteId) && <option value={value.siteId}>{value.siteId} (not installed)</option>}
    </select>}
  </div>;
}

function ParamMapping({ ctx, params, value, rowFields, onChange, sourcePageId }: {
  ctx: ConfigureContext;
  sourcePageId: PageId;
  params: Readonly<Record<string, StudioPageParam>> | undefined;
  value: Readonly<Record<string, StudioLinkValue>> | undefined;
  rowFields?: readonly string[];
  onChange(params: Record<string, StudioLinkValue> | undefined): void;
}) {
  const names = Object.keys(params ?? {});
  if (names.length === 0) return <span className="text-2xs text-fg-3">The page takes no params.</span>;
  const encode = (v: StudioLinkValue | undefined) => !v ? "" : "row" in v ? `row:${v.row}` : "param" in v ? `param:${v.param}` : `const:${constValueText(v.const)}`;
  return <div className="flex flex-col gap-1">
    {names.map((name) => {
      const current = value?.[name];
      const required = params?.[name]?.required !== false;
      return <label key={name} className="grid grid-cols-[minmax(0,90px)_minmax(0,1fr)] items-center gap-2 text-2xs text-fg-3">
        <span className="truncate font-mono">{name}{required ? "" : "?"}</span>
        <select aria-label={`Value for ${name}`} className={cx(smallSelect, "w-full")} value={encode(current)} onChange={(e) => {
          const raw = e.target.value;
          const next = { ...(value ?? {}) };
          if (!raw) delete next[name];
          else if (raw.startsWith("row:")) next[name] = { row: raw.slice(4) };
          else if (raw.startsWith("param:")) next[name] = { param: raw.slice(6) };
          onChange(Object.keys(next).length ? next : undefined);
        }}>
          <option value="">{required ? "Choose a value…" : "Not passed"}</option>
          {rowFields?.map((f) => <option key={f} value={`row:${f}`}>Row · {fieldLabel(f)}</option>)}
          {Object.keys(ctx.doc.pages[sourcePageId]?.params ?? {}).map((p) => <option key={p} value={`param:${p}`}>This page · {p}</option>)}
          {current && "const" in current && <option value={encode(current)}>{constValueText(current.const)}</option>}
        </select>
      </label>;
    })}
  </div>;
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

export function TableConfigure({ ctx, componentId }: { ctx: ConfigureContext; componentId: ComponentId }) {
  const { doc } = ctx;
  const table = doc.components[componentId] as StudioTableComponent;
  const pageId = pageOf(doc, componentId) ?? doc.homePageId;
  const query = table.query ? doc.queries[table.query] : undefined;
  const list = query?.kind === "list" ? query : undefined;
  const only = studioConnections(doc);
  const [pendingConnection, setPendingConnection] = useState<string | undefined>(only.length === 1 ? only[0] : undefined);
  const connection = list?.connection ?? pendingConnection;
  const meta = connection ? metadataFor(connection, ctx.metadata, ctx.now) : undefined;
  const options = useMemo(() => (list ? resourceFieldOptions(meta, list.resource) : []), [meta, list?.resource]);
  const label = "table";

  const bind = (resource: string) => {
    if (!connection) return;
    const opts = resourceFieldOptions(meta, resource);
    ctx.apply(bindTableOps(doc, componentId, { connection, resource, columns: defaultColumnOptions(opts), ...(meta ? { meta } : {}) }), `Show ${fieldLabel(resource)} in the table`);
  };
  const changeConnection = (next: string) => {
    if (!list) {
      setPendingConnection(next);
      if (next !== STUDIO_SAMPLE_CONNECTION && !ctx.metadata[next]) ctx.discover(next);
      return;
    }
    const ops: StudioOp[] = [];
    const queryIds = [table.query as QueryId, ...(Object.entries(doc.queries) as [QueryId, StudioQuery][])
      .filter(([, q]) => (q.kind === "lookup" || q.kind === "aggregate") && q.via.parent === table.query).map(([id]) => id)];
    if (table.batchAction?.record) queryIds.push(table.batchAction.record);
    for (const id of new Set(queryIds)) {
      const q = doc.queries[id];
      if (q && q.connection !== next) ops.push({ op: "upsertQuery", queryId: id, query: { ...q, connection: next } });
    }
    if (table.batchAction && table.batchAction.connection !== next) ops.push({ op: "updateComponent", componentId, component: { ...table, batchAction: { ...table.batchAction, connection: next } } });
    if (ctx.apply(ops, `Read the table from ${next}`) && next !== STUDIO_SAMPLE_CONNECTION && !ctx.metadata[next]) ctx.discover(next);
  };

  return <div className="flex flex-col">
    <Section title="Data">
      <Row label="Connection" hint={connection ? <MetadataStatus ctx={ctx} connection={connection} /> : "Pick the MCP server this table reads."}>
        <ConnectionSelect ctx={ctx} value={connection} onChange={changeConnection} />
      </Row>
      {connection && <Row label="Shows">
        <ResourceSelect meta={meta} value={list?.resource} onChange={bind} />
      </Row>}
      {list && <ScopesRow ctx={ctx} queryId={table.query as QueryId} query={list} meta={meta} />}
    </Section>
    {list && <>
      <Section title="Columns">
        <ColumnsEditor ctx={ctx} componentId={componentId} table={table} options={options} meta={meta} />
      </Section>
      <Section title="Rows">
        <SortRow ctx={ctx} table={table} queryId={table.query as QueryId} query={list} />
        <Row label="Per page">
          <select aria-label="Rows per page" className={cx(smallSelect, "w-24")} value={list.pageSize ?? 25}
            onChange={(e) => ctx.apply(updateQueryOps(doc, table.query as QueryId, { pageSize: Number(e.target.value) }), "Change rows per page")}>
            {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </Row>
        <FilterBarRow ctx={ctx} componentId={componentId} options={options} />
        <ConstFiltersRow ctx={ctx} queryId={table.query as QueryId} query={list} options={options} />
      </Section>
      <Section title="Clicks">
        <Row label="Row click" top>
          <LinkTargetPicker ctx={ctx} sourcePageId={pageId} label="Row click opens" value={table.rowLink} rowFields={rowFieldsOf(table, list)}
            allow={["none", "page", "new", "app"]}
            newDetail={() => newDetailPageOps(doc, componentId, `${table.title ?? fieldLabel(list.resource)} details`)}
            onChange={(link, extra) => {
              const next = { ...table };
              if (link) next.rowLink = link;
              else delete next.rowLink;
              ctx.apply([...(extra ?? []), ...updateTableOps({ ...doc, ...(extra ? applyPreview(doc, extra) : {}) }, componentId, next, meta)], link ? "Set where rows open" : "Rows open nothing");
            }} />
        </Row>
        <RowButtonsEditor ctx={ctx} componentId={componentId} table={table} list={list} meta={meta} />
      </Section>
      {(table.selection || table.batchAction) && <Section title="Selection and action">
        <ActionSummary ctx={ctx} componentId={componentId} table={table} />
      </Section>}
      <Section title="Text">
        <Row label="Title"><CommitInput label="Table title" value={table.title ?? ""} maxLength={120} placeholder="No title"
          onCommit={(title) => ctx.apply([{ op: "updateComponent", componentId, component: title.trim() ? { ...table, title: title.trim() } : withoutKey(table, "title") }], "Rename table")} /></Row>
        <Row label="When empty"><CommitInput label="Empty text" value={table.emptyText ?? ""} maxLength={200} placeholder="No rows to show."
          onCommit={(emptyText) => ctx.apply([{ op: "updateComponent", componentId, component: emptyText.trim() ? { ...table, emptyText: emptyText.trim() } : withoutKey(table, "emptyText") }], "Change empty text")} /></Row>
      </Section>
    </>}
    <Footer ctx={ctx} componentId={componentId} label={label} />
  </div>;
}

/** Apply ops to a copy for computing follow-up ops in the same edit (e.g. a new page plus a link to it). */
function applyPreview(doc: AppDoc, ops: StudioOp[]): Partial<AppDoc> {
  const next = structuredClone(doc);
  for (const op of ops) {
    if (op.op === "addPage") next.pages[op.pageId] = { name: op.name, components: [], ...(op.params ? { params: op.params } : {}), ...(op.returnTo ? { returnTo: op.returnTo } : {}) };
    if (op.op === "upsertQuery") next.queries[op.queryId] = op.query;
    if (op.op === "addComponent") {
      next.components[op.componentId] = op.component;
      next.pages[op.pageId]?.components.push(op.componentId);
    }
  }
  return { pages: next.pages, queries: next.queries, components: next.components };
}

function rowFieldsOf(table: StudioTableComponent, list: StudioListQuery): string[] {
  const fields = new Set<string>([table.rowIdField ?? "id", ...(list.fields ?? []), ...table.columns.filter((c) => !c.from).map((c) => c.field)]);
  return [...fields];
}

function ScopesRow({ ctx, queryId, query, meta }: { ctx: ConfigureContext; queryId: QueryId; query: StudioListQuery; meta: StudioConnectionMetadata | undefined }) {
  const scopes = meta?.resources.find((r) => r.resource === query.resource)?.scopes ?? [];
  const current = query.scopes ?? [];
  const all = [...new Set([...scopes, ...current])];
  if (all.length === 0) return null;
  return <Row label="Scopes" hint="Named server scopes, e.g. only upcoming records.">
    <div className="flex flex-wrap gap-1">
      {all.map((scope) => <Chip key={scope} pressed={current.includes(scope)} title={scopes.includes(scope) ? undefined : "Not listed by the connection"}
        onClick={() => {
          const next = current.includes(scope) ? current.filter((s) => s !== scope) : [...current, scope];
          ctx.apply(updateQueryOps(ctx.doc, queryId, { scopes: next.length ? next : undefined }), `${current.includes(scope) ? "Remove" : "Add"} scope ${scope}`);
        }}>{fieldLabel(scope)}</Chip>)}
    </div>
  </Row>;
}

function ColumnsEditor({ ctx, componentId, table, options, meta }: { ctx: ConfigureContext; componentId: ComponentId; table: StudioTableComponent; options: FieldOption[]; meta?: StudioConnectionMetadata }) {
  const columns = table.columns;
  const set = (next: StudioColumn[], label: string) => ctx.apply(setTableColumnsOps(ctx.doc, componentId, next, meta), label);
  const unused = options.filter((o) => !columns.some((c) => !c.from && c.field === o.path));
  const known = new Set(options.map((o) => o.path));
  return <div className="flex flex-col gap-1 py-1">
    {columns.length === 0 && <p className="text-xs text-fg-3">No columns yet. Add one below.</p>}
    {columns.map((column, i) => {
      const missing = !column.from && options.length > 0 && !known.has(column.field);
      return <div key={`${column.field}-${i}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5 rounded-md py-0.5">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <CommitInput label={`Label for ${column.field}`} value={column.label} maxLength={80} className="w-full"
              onCommit={(text) => text.trim() && set(columns.map((c, j) => (j === i ? { ...c, label: text.trim() } : c)), "Rename column")} />
            <select aria-label={`Format for ${column.label}`} className={cx(smallSelect, "w-[112px] shrink-0")} value={column.format ?? ""}
              onChange={(e) => set(columns.map((c, j) => (j === i ? (e.target.value ? { ...c, format: e.target.value as StudioFormat } : withoutKey(c, "format")) : c)), "Change column format")}>
              {FORMATS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
            </select>
          </div>
          <span className={cx("truncate pl-0.5 font-mono text-2xs", missing ? "text-warn" : "text-fg-3")}>
            {column.from ? `${column.field} · from ${ctx.doc.queries[column.from]?.resource ?? "joined data"}` : column.field}
            {missing && " · not a field of this resource"}
          </span>
        </div>
        <div className="flex items-center">
          {column.from || column.field.includes(".") ? <span aria-hidden className="size-6 shrink-0" /> : <button type="button" className={cx("icon-btn size-6 text-2xs font-semibold", column.sortable && "text-fg")}
            aria-pressed={!!column.sortable} title={column.sortable ? "Viewers can sort by this column" : "Let viewers sort by this column"}
            onClick={() => set(columns.map((c, j) => (j === i ? (c.sortable ? withoutKey(c, "sortable") : { ...c, sortable: true }) : c)), "Change sortable column")}>
            <span aria-hidden>⇅</span><span className="sr-only">Sortable</span>
          </button>}
          <button type="button" className="icon-btn size-6" aria-label={`Move ${column.label} up`} disabled={i === 0}
            onClick={() => { const next = [...columns]; [next[i - 1], next[i]] = [next[i] as StudioColumn, next[i - 1] as StudioColumn]; set(next, "Reorder columns"); }}><ArrowUp size={12} /></button>
          <button type="button" className="icon-btn size-6" aria-label={`Move ${column.label} down`} disabled={i === columns.length - 1}
            onClick={() => { const next = [...columns]; [next[i + 1], next[i]] = [next[i] as StudioColumn, next[i + 1] as StudioColumn]; set(next, "Reorder columns"); }}><ArrowDown size={12} /></button>
          <button type="button" className="icon-btn size-6 hover:text-bad" aria-label={`Remove column ${column.label}`}
            onClick={() => set(columns.filter((_, j) => j !== i), `Remove column ${column.label}`)}><X size={12} /></button>
        </div>
      </div>;
    })}
    {columns.length < STUDIO_LIMITS.maxColumns && unused.length > 0 && <select aria-label="Add column" className={cx(smallSelect, "mt-1 w-full text-fg-2")} value=""
      onChange={(e) => {
        const option = options.find((o) => o.path === e.target.value);
        if (option) set([...columns, columnFromOption(option)], `Add column ${option.label}`);
      }}>
      <option value="">Add a column…</option>
      {unused.map((o) => <option key={o.path} value={o.path}>{o.label} · {o.path}</option>)}
    </select>}
    {options.length === 0 && <p className="text-2xs text-fg-3">Discover fields to add or check columns.</p>}
  </div>;
}

function withoutKey<T extends object, K extends keyof T>(value: T, key: K): T {
  const next = { ...value };
  delete next[key];
  return next;
}

function SortRow({ ctx, table, queryId, query }: { ctx: ConfigureContext; table: StudioTableComponent; queryId: QueryId; query: StudioListQuery }) {
  const own = table.columns.filter((c) => !c.from && !c.field.includes("."));
  return <Row label="Default sort">
    <div className="flex items-center gap-1.5">
      <select aria-label="Sort by" className={cx(smallSelect, "min-w-0 flex-1")} value={query.sort?.field ?? ""}
        onChange={(e) => ctx.apply(updateQueryOps(ctx.doc, queryId, { sort: e.target.value ? { field: e.target.value, dir: query.sort?.dir ?? "asc" } : undefined }), "Change default sort")}>
        <option value="">Server default</option>
        {own.map((c) => <option key={c.field} value={c.field}>{c.label}</option>)}
        {query.sort && !own.some((c) => c.field === query.sort?.field) && <option value={query.sort.field}>{fieldLabel(query.sort.field)}</option>}
      </select>
      {query.sort && <select aria-label="Sort direction" className={cx(smallSelect, "w-[112px]")} value={query.sort.dir}
        onChange={(e) => query.sort && ctx.apply(updateQueryOps(ctx.doc, queryId, { sort: { field: query.sort.field, dir: e.target.value as "asc" | "desc" } }), "Change sort direction")}>
        <option value="asc">Ascending</option>
        <option value="desc">Descending</option>
      </select>}
    </div>
  </Row>;
}

function FilterBarRow({ ctx, componentId, options }: { ctx: ConfigureContext; componentId: ComponentId; options: FieldOption[] }) {
  const current = tableFilterPaths(ctx.doc, componentId);
  const candidates = options.filter((o) => !o.path.endsWith("_id") && o.path !== "id" && !/json/.test(o.type)).slice(0, 40);
  if (candidates.length === 0 && current.length === 0) return null;
  const toggle = (path: string) => {
    const nextPaths = current.includes(path) ? current.filter((p) => p !== path) : [...current, path];
    const chosen = nextPaths.map((p) => options.find((o) => o.path === p) ?? { path: p, label: fieldLabel(p), type: "" });
    ctx.apply(setTableFilterFieldsOps(ctx.doc, componentId, chosen), current.includes(path) ? `Stop filtering by ${fieldLabel(path)}` : `Filter by ${fieldLabel(path)}`);
  };
  return <Row label="Filter bar" top hint="Viewers filter on the server; adds a Filters bar above the table.">
    <div className="flex flex-wrap gap-1">
      {[...new Set([...current, ...candidates.map((c) => c.path)])].map((path) => <Chip key={path} pressed={current.includes(path)} onClick={() => toggle(path)}>
        {options.find((o) => o.path === path)?.label ?? fieldLabel(path)}
      </Chip>)}
    </div>
  </Row>;
}

function ConstFiltersRow({ ctx, queryId, query, options }: { ctx: ConfigureContext; queryId: QueryId; query: StudioListQuery; options: FieldOption[] }) {
  const all = studioQueryFilters(query);
  const consts = all.map((f, i) => ({ f, i })).filter(({ f }) => "const" in f.value);
  const [draft, setDraft] = useState<{ field: string; op: StudioFilterOp; value: string } | null>(null);
  const save = (filters: typeof all, label: string) => ctx.apply(updateQueryOps(ctx.doc, queryId, { filters: filters.length ? filters : undefined }), label);
  return <Row label="Only rows" top hint="Fixed conditions sent with every request.">
    <div className="flex flex-col gap-1">
      {consts.map(({ f, i }) => <div key={i} className="flex items-center gap-1.5 text-[12.5px]">
        <span className="min-w-0 flex-1 truncate"><b className="font-medium">{fieldLabel(f.field)}</b> <span className="text-fg-3">{OPS.find((o) => o.value === f.op)?.label}</span> {"const" in f.value && f.op !== "is_null" ? constValueText(f.value.const) : ""}</span>
        <button type="button" className="icon-btn size-6 hover:text-bad" aria-label={`Remove condition on ${f.field}`} onClick={() => save(all.filter((_, j) => j !== i), "Remove condition")}><X size={12} /></button>
      </div>)}
      {draft ? <div className="flex flex-col gap-1 rounded-md bg-field p-1.5">
        <div className="flex gap-1">
          <select aria-label="Condition field" className={cx(smallSelect, "min-w-0 flex-1")} value={draft.field} onChange={(e) => setDraft({ ...draft, field: e.target.value })}>
            {options.map((o) => <option key={o.path} value={o.path}>{o.label}</option>)}
          </select>
          <select aria-label="Condition" className={cx(smallSelect, "w-[96px]")} value={draft.op} onChange={(e) => setDraft({ ...draft, op: e.target.value as StudioFilterOp })}>
            {OPS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        <div className="flex gap-1">
          {draft.op === "is_null" ? <select aria-label="Empty or not" className={cx(smallSelect, "min-w-0 flex-1")} value={draft.value || "true"} onChange={(e) => setDraft({ ...draft, value: e.target.value })}>
            <option value="true">is empty</option><option value="false">is not empty</option>
          </select> : (() => {
            const enumValues = options.find((o) => o.path === draft.field)?.enumValues;
            return enumValues?.length && draft.op !== "in"
              ? <select aria-label="Value" className={cx(smallSelect, "min-w-0 flex-1")} value={draft.value} onChange={(e) => setDraft({ ...draft, value: e.target.value })}>
                <option value="">Choose…</option>{enumValues.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
              : <input aria-label="Value" className={cx(smallField, "min-w-0 flex-1")} placeholder={draft.op === "in" ? "a, b, c" : "Value"} value={draft.value} onChange={(e) => setDraft({ ...draft, value: e.target.value })} />;
          })()}
          <button type="button" className="btn h-7 px-2" disabled={!draft.field || (draft.op !== "is_null" && !draft.value.trim())}
            onClick={() => {
              const value = parseConstValue(draft.op === "is_null" ? (draft.value || "true") : draft.value, draft.op);
              if (save([...all, { field: draft.field, op: draft.op, value: { const: value } }], `Only rows where ${fieldLabel(draft.field)}`)) setDraft(null);
            }}>Add</button>
          <button type="button" className="icon-btn size-7" aria-label="Cancel condition" onClick={() => setDraft(null)}><X size={13} /></button>
        </div>
      </div> : options.length > 0 && all.length < STUDIO_LIMITS.maxFilters && <button type="button" className="inline-flex w-fit items-center gap-1 text-xs font-medium text-fg-2 hover:text-fg"
        onClick={() => setDraft({ field: options[0]?.path ?? "", op: "eq", value: "" })}><Plus size={12} /> Add a condition</button>}
    </div>
  </Row>;
}

function RowButtonsEditor({ ctx, componentId, table, list, meta }: { ctx: ConfigureContext; componentId: ComponentId; table: StudioTableComponent; list: StudioListQuery; meta?: StudioConnectionMetadata }) {
  const buttons = table.rowButtons ?? [];
  const save = (next: NonNullable<StudioTableComponent["rowButtons"]>, label: string, extra?: StudioOp[]) => {
    const component = { ...table };
    if (next.length) component.rowButtons = next;
    else delete component.rowButtons;
    const base = extra ? { ...ctx.doc, ...applyPreview(ctx.doc, extra) } : ctx.doc;
    return ctx.apply([...(extra ?? []), ...updateTableOps(base, componentId, component, meta)], label);
  };
  return <>
    {buttons.map((button, i) => <Row key={i} label={`Button ${i + 1}`} top>
      <div className="flex items-center gap-1.5">
        <CommitInput label={`Label for button ${i + 1}`} value={button.label} maxLength={40} className="min-w-0 flex-1"
          onCommit={(text) => text.trim() && save(buttons.map((b, j) => (j === i ? { ...b, label: text.trim() } : b)), "Rename row button")} />
        <button type="button" className="icon-btn size-7 hover:text-bad" aria-label={`Remove ${button.label} button`} onClick={() => save(buttons.filter((_, j) => j !== i), `Remove ${button.label} button`)}><Trash2 size={13} /></button>
      </div>
      <LinkTargetPicker ctx={ctx} sourcePageId={pageOf(ctx.doc, componentId) ?? ctx.doc.homePageId} label={`${button.label} opens`} value={button.link} rowFields={rowFieldsOf(table, list)} allow={["page", "new", "app"]}
        newDetail={() => newDetailPageOps(ctx.doc, componentId, `${button.label} details`)}
        onChange={(link, extra) => link && save(buttons.map((b, j) => (j === i ? { ...b, link } : b)), `Change where ${button.label} opens`, extra)} />
    </Row>)}
    {buttons.length < STUDIO_LIMITS.maxRowButtons && <Row label="Buttons" hint="A separate button in each row, e.g. “Roll call”.">
      <button type="button" className="inline-flex w-fit items-center gap-1 text-xs font-medium text-fg-2 hover:text-fg" onClick={() => {
        const target = (Object.keys(ctx.doc.pages) as PageId[]).find((id) => id !== pageOf(ctx.doc, componentId));
        if (target) {
          const required = requiredParams(ctx.doc, target);
          const params = required.length === 1 ? { [required[0] as string]: { row: table.rowIdField ?? "id" } } : undefined;
          save([...buttons, { label: ctx.doc.pages[target]?.name.slice(0, 40) ?? "Open", link: { kind: "page", pageId: target, ...(params ? { params } : {}) } }], "Add row button");
        } else {
          const made = newDetailPageOps(ctx.doc, componentId, `${table.title ?? fieldLabel(list.resource)} details`);
          if (made) save([...buttons, { label: "Open", link: made.link }], "Add row button with a new page", made.ops);
        }
      }}><Plus size={12} /> Add a row button</button>
    </Row>}
  </>;
}

function ActionSummary({ ctx, componentId, table }: { ctx: ConfigureContext; componentId: ComponentId; table: StudioTableComponent }) {
  const action = table.batchAction;
  const conditions = table.selection?.when ?? [];
  const record = action?.record ? ctx.doc.queries[action.record] : undefined;
  return <>
    <Row label="Selectable" top>
      <span className="text-[12.5px] text-fg">{conditions.length ? conditions.map((c) => `${fieldLabel(c.field)} ${c.op === "eq" ? "is" : c.op.replace("_", " ")} ${c.value === undefined ? "" : constValueText(c.value as never)}`).join(" and ") : "Any row with an id"}</span>
      <span className="text-2xs text-fg-3">Rows start unselected.</span>
    </Row>
    {action && <Row label="Action" top>
      <span className="text-[12.5px] font-medium text-fg">{action.label}</span>
      <span className="font-mono text-2xs break-all text-fg-3">{action.tool} on {action.connection}</span>
      <span className="text-2xs text-fg-3">
        One confirmed call with up to {action.maxSelected ?? STUDIO_LIMITS.maxSelection} selected ids.
        {action.window && record ? ` Opens ${Math.abs(action.window.fromMinutes ?? 0)} min ${(action.window.fromMinutes ?? 0) <= 0 ? "before" : "after"} ${fieldLabel(action.window.field).toLowerCase()}.` : ""}
        {" "}Edit and Preview only dry-run it.
      </span>
      <button type="button" className="btn btn-danger mt-1 h-6 w-fit border-transparent px-1.5 text-xs"
        onClick={() => {
          const next = { ...table };
          delete next.batchAction;
          delete next.selection;
          ctx.apply([{ op: "updateComponent", componentId, component: next }], `Remove ${action.label} action`);
        }}><Trash2 size={12} /> Remove action</button>
    </Row>}
  </>;
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

export function DetailConfigure({ ctx, componentId }: { ctx: ConfigureContext; componentId: ComponentId }) {
  const { doc } = ctx;
  const detail = doc.components[componentId] as StudioDetailComponent;
  const pageId = pageOf(doc, componentId) as PageId;
  const page = doc.pages[pageId];
  const query = detail.query ? doc.queries[detail.query] : undefined;
  const get = query?.kind === "get" ? query : undefined;
  const only = studioConnections(doc);
  const [pendingConnection, setPendingConnection] = useState<string | undefined>(only.length === 1 ? only[0] : undefined);
  const connection = get?.connection ?? pendingConnection;
  const meta = connection ? metadataFor(connection, ctx.metadata, ctx.now) : undefined;
  const options = useMemo(() => (get ? resourceFieldOptions(meta, get.resource) : []), [meta, get?.resource]);
  const params = Object.keys(page?.params ?? {});
  const idParam = get && "param" in get.id ? get.id.param : params[0];

  const bind = (resource: string) => {
    if (!connection) return;
    const ops: StudioOp[] = [];
    let param = idParam;
    if (!param) {
      param = "recordId";
      ops.push({ op: "updatePage", pageId, params: { ...(page?.params ?? {}), recordId: { type: "id" } } });
    }
    const queryId = get ? (detail.query as QueryId) : newQueryId();
    const opts = resourceFieldOptions(meta, resource);
    const fields = defaultColumnOptions(opts);
    const title = fields.find((o) => !guessFormat(o))?.path;
    ops.push({ op: "upsertQuery", queryId, query: { kind: "get", pageId, connection, resource, id: { param } } });
    ops.push({ op: "updateComponent", componentId, component: {
      type: "detail", query: queryId, ...(title ? { titleField: title } : {}),
      fields: fields.filter((f) => f.path !== title).map((o) => ({ label: o.label, field: o.path, ...(guessFormat(o) ? { format: guessFormat(o) } : {}) })),
    } });
    ctx.apply(ops, `Show a ${fieldLabel(resource)} record`);
  };
  const setFields = (fields: StudioDetailComponent["fields"], label: string) => {
    const includes = [...new Set(fields.map((f) => f.field.split(".")).filter((s) => s.length > 1 && options.some((o) => o.include === s[0])).map((s) => s[0] as string))];
    const ops: StudioOp[] = [];
    if (get && detail.query) {
      const nextIncludes = [...new Set([...(get.includes ?? []), ...includes])];
      if (nextIncludes.length !== (get.includes ?? []).length) ops.push({ op: "upsertQuery", queryId: detail.query, query: { ...get, includes: nextIncludes } });
    }
    ops.push({ op: "updateComponent", componentId, component: { ...detail, fields } });
    ctx.apply(ops, label);
  };
  const unused = options.filter((o) => !detail.fields.some((f) => f.field === o.path) && o.path !== detail.titleField);

  return <div className="flex flex-col">
    <Section title="Data">
      <Row label="Connection" hint={connection ? <MetadataStatus ctx={ctx} connection={connection} /> : undefined}>
        <ConnectionSelect ctx={ctx} value={connection} onChange={(next) => {
          if (!get) { setPendingConnection(next); if (next !== STUDIO_SAMPLE_CONNECTION && !ctx.metadata[next]) ctx.discover(next); return; }
          ctx.apply([{ op: "upsertQuery", queryId: detail.query as QueryId, query: { ...get, connection: next } }], `Read the record from ${next}`);
        }} />
      </Row>
      {connection && <Row label="Shows"><ResourceSelect meta={meta} value={get?.resource} onChange={bind} /></Row>}
      <Row label="Record id" hint={params.length ? "The page param that names the record. Links into this page pass it." : "Binding adds a recordId param to this page."}>
        {params.length ? <select aria-label="Record id param" className={cx(smallSelect, "w-full")} value={idParam ?? ""} disabled={!get}
          onChange={(e) => get && ctx.apply([{ op: "upsertQuery", queryId: detail.query as QueryId, query: { ...get, id: { param: e.target.value } } }], "Change record id")}>
          {params.map((p) => <option key={p} value={p}>{p}</option>)}
        </select> : <span className="text-xs text-fg-3">No params yet</span>}
      </Row>
    </Section>
    {get && <Section title="Fields">
      <Row label="Title">
        <select aria-label="Title field" className={cx(smallSelect, "w-full")} value={detail.titleField ?? ""}
          onChange={(e) => ctx.apply([{ op: "updateComponent", componentId, component: e.target.value ? { ...detail, titleField: e.target.value } : withoutKey(detail, "titleField") }], "Change title field")}>
          <option value="">No title</option>
          {options.map((o) => <option key={o.path} value={o.path}>{o.label}</option>)}
        </select>
      </Row>
      <div className="flex flex-col gap-1 py-1.5">
        {detail.fields.map((field, i) => <div key={`${field.field}-${i}`} className="flex items-center gap-1.5">
          <CommitInput label={`Label for ${field.field}`} value={field.label} maxLength={80} className="min-w-0 flex-1"
            onCommit={(text) => text.trim() && setFields(detail.fields.map((f, j) => (j === i ? { ...f, label: text.trim() } : f)), "Rename field")} />
          <select aria-label={`Link for ${field.label}`} className={cx(smallSelect, "w-[86px]")} value={field.link?.kind === "mailto" || field.link?.kind === "tel" ? field.link.kind : ""}
            onChange={(e) => setFields(detail.fields.map((f, j) => (j === i ? (e.target.value ? { ...f, link: { kind: e.target.value as "mailto" | "tel" } } : withoutKey(f, "link")) : f)), "Change field link")}>
            <option value="">No link</option><option value="mailto">Email</option><option value="tel">Phone</option>
          </select>
          <button type="button" className="icon-btn size-6" aria-label={`Move ${field.label} up`} disabled={i === 0}
            onClick={() => { const next = [...detail.fields]; [next[i - 1], next[i]] = [next[i]!, next[i - 1]!]; setFields(next, "Reorder fields"); }}><ArrowUp size={12} /></button>
          <button type="button" className="icon-btn size-6 hover:text-bad" aria-label={`Remove field ${field.label}`}
            onClick={() => setFields(detail.fields.filter((_, j) => j !== i), `Remove field ${field.label}`)}><X size={12} /></button>
        </div>)}
        {unused.length > 0 && detail.fields.length < STUDIO_LIMITS.maxColumns && <select aria-label="Add field" className={cx(smallSelect, "w-full text-fg-2")} value=""
          onChange={(e) => {
            const o = options.find((x) => x.path === e.target.value);
            if (o) setFields([...detail.fields, { label: o.label, field: o.path, ...(guessFormat(o) ? { format: guessFormat(o) } : {}) }], `Add field ${o.label}`);
          }}>
          <option value="">Add a field…</option>
          {unused.map((o) => <option key={o.path} value={o.path}>{o.label} · {o.path}</option>)}
        </select>}
      </div>
    </Section>}
    <Footer ctx={ctx} componentId={componentId} label="detail" />
  </div>;
}

// ---------------------------------------------------------------------------
// Filters, text, link
// ---------------------------------------------------------------------------

export function FiltersConfigure({ ctx, componentId }: { ctx: ConfigureContext; componentId: ComponentId }) {
  const { doc } = ctx;
  const filters = doc.components[componentId] as StudioFiltersComponent;
  const pageId = pageOf(doc, componentId) as PageId;
  const readers = (Object.entries(doc.queries) as [QueryId, StudioQuery][]).filter(([, q]) => studioQueryFilters(q).some((f) => "input" in f.value && f.value.input === componentId));
  const tables = (doc.pages[pageId]?.components ?? []).filter((id) => { const c = doc.components[id]; return c?.type === "table" && c.query && doc.queries[c.query]?.kind === "list"; });
  const [tableId, setTableId] = useState<ComponentId | undefined>(tables[0]);
  const table = tableId ? (doc.components[tableId] as StudioTableComponent | undefined) : undefined;
  const list = table?.query ? doc.queries[table.query] : undefined;
  const meta = list ? metadataFor(list.connection, ctx.metadata, ctx.now) : undefined;
  const options = list ? resourceFieldOptions(meta, list.resource) : [];
  const fedPaths = table?.query && list ? studioQueryFilters(list).filter((f) => "input" in f.value && f.value.input === componentId).map((f) => f.field) : [];

  return <div className="flex flex-col">
    <Section title="Feeds">
      {readers.length === 0 ? <p className="py-1.5 text-xs text-fg-3">No table reads these filters yet. Choose fields below to connect one.</p>
        : readers.map(([id, q]) => <p key={id} className="py-1 text-[12.5px] text-fg">
          {fieldLabel(q.resource)} <span className="text-fg-3">· {studioQueryFilters(q).filter((f) => "input" in f.value && f.value.input === componentId).map((f) => `${fieldLabel(f.field)} ${OPS.find((o) => o.value === f.op)?.label ?? f.op}`).join(", ")}</span>
        </p>)}
    </Section>
    <Section title="Fields">
      {filters.fields.map((field, i) => <div key={field.key} className="flex items-center gap-1.5 py-0.5">
        <CommitInput label={`Label for ${field.key}`} value={field.label} maxLength={80} className="min-w-0 flex-1"
          onCommit={(text) => text.trim() && ctx.apply([{ op: "updateComponent", componentId, component: { ...filters, fields: filters.fields.map((f, j) => (j === i ? { ...f, label: text.trim() } : f)) } }], "Rename filter")} />
        <span className="w-[56px] shrink-0 text-2xs text-fg-3">{field.input === "select" ? `${field.options?.length ?? 0} options` : field.input}</span>
        <button type="button" className="icon-btn size-6 hover:text-bad" aria-label={`Remove filter ${field.label}`}
          onClick={() => ctx.apply([{ op: "updateComponent", componentId, component: { ...filters, fields: filters.fields.filter((_, j) => j !== i) } }], `Remove filter ${field.label}`)}><X size={12} /></button>
      </div>)}
      {tables.length === 0 ? <p className="py-1.5 text-xs text-fg-3">Add a bound table to this page to filter it.</p> : <>
        {tables.length > 1 && <Row label="Table"><select aria-label="Table to filter" className={cx(smallSelect, "w-full")} value={tableId} onChange={(e) => setTableId(e.target.value as ComponentId)}>
          {tables.map((id) => <option key={id} value={id}>{(doc.components[id] as StudioTableComponent).title ?? "Table"}</option>)}
        </select></Row>}
        <div className="flex flex-wrap gap-1 py-1.5">
          {options.filter((o) => !o.path.endsWith("_id") && o.path !== "id").slice(0, 40).map((o) => <Chip key={o.path} pressed={fedPaths.includes(o.path)} onClick={() => {
            if (!tableId) return;
            const next = fedPaths.includes(o.path) ? fedPaths.filter((p) => p !== o.path) : [...fedPaths, o.path];
            ctx.apply(setTableFilterFieldsOps(doc, tableId, next.map((p) => options.find((x) => x.path === p) ?? { path: p, label: fieldLabel(p), type: "" }), componentId),
              fedPaths.includes(o.path) ? `Stop filtering by ${o.label}` : `Filter by ${o.label}`);
          }}>{o.label}</Chip>)}
          {options.length === 0 && <span className="text-2xs text-fg-3">Discover the table’s fields to choose filters.</span>}
        </div>
      </>}
    </Section>
    <Footer ctx={ctx} componentId={componentId} label="filters" />
  </div>;
}

export function TextConfigure({ ctx, componentId }: { ctx: ConfigureContext; componentId: ComponentId }) {
  const text = ctx.doc.components[componentId] as StudioTextComponent;
  return <div className="flex flex-col">
    <Section title="Text">
      <div className="py-1.5">
        <CommitInput multiline label="Text" value={text.text} maxLength={4000} className="w-full"
          onCommit={(value) => ctx.apply([{ op: "updateComponent", componentId, component: { type: "text", text: value } }], "Edit text")} />
        <p className="mt-1 text-2xs text-fg-3">Start a line with “# ” for a heading. You can also edit text right on the page. ⌘↵ saves.</p>
      </div>
    </Section>
    <Footer ctx={ctx} componentId={componentId} label="text" />
  </div>;
}

export function LinkConfigure({ ctx, componentId }: { ctx: ConfigureContext; componentId: ComponentId }) {
  const link = ctx.doc.components[componentId] as StudioLinkComponent;
  return <div className="flex flex-col">
    <Section title="Link">
      <Row label="Label"><CommitInput label="Link label" value={link.label} maxLength={80}
        onCommit={(label) => label.trim() && ctx.apply([{ op: "updateComponent", componentId, component: { ...link, label: label.trim() } }], "Rename link")} /></Row>
      <Row label="Opens" top>
        <LinkTargetPicker ctx={ctx} sourcePageId={pageOf(ctx.doc, componentId) ?? ctx.doc.homePageId} label="Link opens" value={link.link} allow={["page", "app", "site"]}
          onChange={(next) => next && ctx.apply([{ op: "updateComponent", componentId, component: { ...link, link: next } }], "Change where the link opens")} />
      </Row>
    </Section>
    <Footer ctx={ctx} componentId={componentId} label="link" />
  </div>;
}

export function ComponentConfigure({ ctx, componentId }: { ctx: ConfigureContext; componentId: ComponentId }) {
  const component = ctx.doc.components[componentId];
  if (!component) return <p className="p-3 text-sm text-fg-3">This component was removed.</p>;
  switch (component.type) {
    case "table": return <TableConfigure ctx={ctx} componentId={componentId} />;
    case "detail": return <DetailConfigure ctx={ctx} componentId={componentId} />;
    case "filters": return <FiltersConfigure ctx={ctx} componentId={componentId} />;
    case "text": return <TextConfigure ctx={ctx} componentId={componentId} />;
    case "link": return <LinkConfigure ctx={ctx} componentId={componentId} />;
  }
}

// ---------------------------------------------------------------------------
// Page settings
// ---------------------------------------------------------------------------

export function PageConfigure({ ctx, pageId, onDeleted }: { ctx: ConfigureContext; pageId: PageId; onDeleted(): void }) {
  const { doc } = ctx;
  const page = doc.pages[pageId];
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newParam, setNewParam] = useState("");
  if (!page) return <p className="p-3 text-sm text-fg-3">This page was removed.</p>;
  const home = pageId === doc.homePageId;
  const incoming = incomingLinks(doc).get(pageId) ?? [];
  const required = requiredParams(doc, pageId);
  const params = Object.entries(page.params ?? {});
  const setParams = (next: Record<string, StudioPageParam>, label: string) => ctx.apply([{ op: "updatePage", pageId, params: Object.keys(next).length ? next : null }], label);

  return <div className="flex flex-col">
    <Section title="Page">
      <Row label="Name"><CommitInput label="Page name" value={page.name} maxLength={80} onCommit={(name) => name.trim() && ctx.apply([{ op: "updatePage", pageId, name: name.trim() }], "Rename page")} /></Row>
      <Row label="Home" hint={home ? "People land here when they open the App." : required.length ? `Home can’t require params (${required.join(", ")}).` : undefined}>
        {home ? <span className="text-[12.5px] text-fg">This is Home</span>
          : <button type="button" className="btn h-7 w-fit px-2" disabled={required.length > 0} onClick={() => ctx.apply([{ op: "setHome", pageId }], `Make ${page.name} Home`)}>Make Home</button>}
      </Row>
      {!home && <Row label="Back to" hint="Shows a Back control when someone opens this page directly.">
        <select aria-label="Back target" className={cx(smallSelect, "w-full")} value={page.returnTo ?? ""}
          onChange={(e) => ctx.apply([{ op: "updatePage", pageId, returnTo: (e.target.value || null) as PageId | null }], "Change Back target")}>
          <option value="">No Back control</option>
          {(Object.keys(doc.pages) as PageId[]).filter((id) => id !== pageId).map((id) => <option key={id} value={id}>{doc.pages[id]?.name}</option>)}
        </select>
      </Row>}
    </Section>
    <Section title="Params">
      {params.length === 0 && <p className="py-1 text-xs text-fg-3">No params. A detail page usually takes a record id.</p>}
      {params.map(([name, p]) => <div key={name} className="flex items-center gap-1.5 py-0.5">
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{name}</span>
        <select aria-label={`Type of ${name}`} className={cx(smallSelect, "w-[86px]")} value={p.type}
          onChange={(e) => setParams({ ...(page.params ?? {}), [name]: { ...p, type: e.target.value as StudioPageParam["type"] } }, `Change ${name} type`)}>
          <option value="id">Id</option><option value="string">Text</option><option value="number">Number</option>
        </select>
        <Switch checked={p.required !== false} label={<span className="text-2xs text-fg-3">Required</span>}
          onChange={(on) => setParams({ ...(page.params ?? {}), [name]: on ? { type: p.type } : { type: p.type, required: false } }, `Change ${name}`)} />
        <button type="button" className="icon-btn size-6 hover:text-bad" aria-label={`Remove param ${name}`} onClick={() => {
          const next = { ...(page.params ?? {}) };
          delete next[name];
          setParams(next, `Remove param ${name}`);
        }}><X size={12} /></button>
      </div>)}
      <form className="flex items-center gap-1.5 py-1" onSubmit={(e) => {
        e.preventDefault();
        const name = newParam.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || page.params?.[name]) return;
        if (setParams({ ...(page.params ?? {}), [name]: { type: "id" } }, `Add param ${name}`)) setNewParam("");
      }}>
        <input aria-label="New param name" placeholder="recordId" className={cx(smallField, "min-w-0 flex-1 font-mono")} value={newParam} onChange={(e) => setNewParam(e.target.value)} />
        <button type="submit" className="btn h-7 px-2" disabled={!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(newParam.trim())}>Add param</button>
      </form>
    </Section>
    <Section title="Reached from">
      {home ? <p className="py-1 text-xs text-fg-3">Home is where the App opens.</p>
        : incoming.length ? incoming.map((link, i) => <button key={i} type="button" className="flex items-center gap-1.5 rounded-md py-1 text-left text-[12.5px] text-fg hover:text-fg-2"
          onClick={() => { ctx.openPage(link.pageId); ctx.select(link.componentId); }}>
          <FileText size={12} className="text-fg-3" /> {doc.pages[link.pageId]?.name} <span className="text-fg-3">› {link.where}</span>
        </button>)
        : <div className="flex flex-col gap-1.5 py-1">
          <p className="flex items-center gap-1.5 text-xs text-warn"><TriangleAlert size={12} /> Unreachable: nothing links here, so people can’t open it.</p>
          {reconnectOptions(doc, pageId).map((option, i) => <button key={i} type="button" className="btn h-auto min-h-7 w-fit flex-col items-start gap-0 py-1 text-left"
            onClick={() => ctx.apply(option.ops, option.label)}>
            <span>{option.label}</span><span className="text-2xs font-normal text-fg-3">{option.detail}</span>
          </button>)}
        </div>}
    </Section>
    {!home && <div className="flex flex-wrap items-center gap-2 pt-3">
      {confirmDelete ? <>
        <span className="text-xs text-fg-2">Delete “{page.name}” and its components? Links to it are removed.</span>
        <button type="button" className="btn h-6 px-2 text-xs" onClick={() => setConfirmDelete(false)}>Cancel</button>
        <button type="button" className="btn btn-danger h-6 px-2 text-xs" onClick={() => { if (ctx.apply([{ op: "removePage", pageId }], `Delete page ${page.name}`)) onDeleted(); }}>Delete page</button>
      </> : <button type="button" className="btn btn-danger ml-auto h-6 border-transparent px-1.5 text-xs" onClick={() => setConfirmDelete(true)}><Trash2 size={12} /> Delete page</button>}
    </div>}
  </div>;
}

export const DataIcon = Database;
export const OutsideIcon = ArrowUpRight;
