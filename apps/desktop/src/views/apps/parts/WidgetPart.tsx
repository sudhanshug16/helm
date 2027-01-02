import { useEffect, useId, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowUpRight, ChevronRight, Clock, RefreshCw, RotateCcw, Search, Star } from "lucide-react";
import {
  appActionId,
  isStudioRecordWidget,
  readField,
  resolveStudioProps,
  stripBidiControls,
  studioWidgetOptions,
  type ComponentId,
  type StudioCustomComponent,
  type StudioDefinitionPart,
  type StudioRow,
  type StudioScalar,
  type StudioTone,
  type StudioWidgetComponent,
} from "@helm/protocol";
import { cx, Spinner } from "../../../components/ui";
import { describeLinkTarget } from "../auto-nav";
import { CollectionPart, RecordWidgetPart } from "./CalendarBoardPart";
import { ChartPart } from "./ChartPart";
import { formatClockTime, formatNumber, formatSnapshotStamp, humanizeState, resolveActionArgs } from "./format";
import { MapPart } from "./MapPart";
import { InlineActionErrorBar, PartErrorCard, SkeletonBar, StaleDataStrip } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Unified widget & custom composition renderer for `AppPageView`:
 * - Delegates charts -> `ChartPart`, map -> `MapPart`, collections/calendar/record views -> `CalendarBoardPart`
 * - Supports `button` with `action: "tool"` (wired to `ctx.runAction` + `ConfirmActionSheet`) as well as `link`/`refresh`/`reset`
 * - Standalone input controls preserve local typing state so keystrokes are never dropped
 */

const TONE_TEXT: Record<StudioTone, string> = {
  neutral: "text-fg-2",
  accent: "text-info",
  success: "text-ok",
  warning: "text-warn",
  danger: "text-bad",
};

const TONE_SOFT: Record<StudioTone, string> = {
  neutral: "bg-active text-fg-2",
  accent: "bg-info-soft text-info",
  success: "bg-ok-soft text-ok",
  warning: "bg-warn-soft text-warn",
  danger: "bg-bad-soft text-bad",
};

const TONE_FILL: Record<StudioTone, string> = {
  neutral: "bg-fg-2",
  accent: "bg-info",
  success: "bg-ok",
  warning: "bg-warn",
  danger: "bg-bad",
};

const safeMdComponents: Components = {
  a: ({ children }) => <span className="underline decoration-line-2 underline-offset-[3px]">{children}</span>,
  img: ({ alt }) => <span className="text-fg-3">[{alt?.trim() || "image"}]</span>,
};
const remarkPlugins = [remarkGfm];

function toNum(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

function compactStat(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return formatNumber(n);
}

export function WidgetPart({
  ctx,
  componentId,
  component: c,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: StudioWidgetComponent;
}) {
  if (isStudioRecordWidget(c)) {
    return <RecordWidgetPart ctx={ctx} componentId={componentId} component={c} />;
  }

  switch (c.kind) {
    case "barChart":
    case "lineChart":
    case "areaChart":
    case "pieChart":
    case "donutChart":
      return (
        <ChartPart
          ctx={ctx}
          componentId={componentId}
          kind={c.kind}
          label={c.label}
          {...(c.query ? { queryId: c.query } : {})}
          {...(c.labelField ? { labelField: c.labelField } : {})}
          {...(c.valueField ? { valueField: c.valueField } : {})}
          {...(c.tone ? { tone: c.tone } : {})}
        />
      );

    case "map":
      return <MapPart ctx={ctx} componentId={componentId} component={c} />;

    case "list":
    case "cards":
    case "kanban":
      return (
        <CollectionPart
          ctx={ctx}
          componentId={componentId}
          kind={c.kind}
          label={c.label}
          {...(c.query ? { queryId: c.query } : {})}
          {...(c.labelField ? { labelField: c.labelField } : {})}
          {...(c.valueField ? { valueField: c.valueField } : {})}
          {...(c.categoryField ? { categoryField: c.categoryField } : {})}
          {...(c.link ? { link: c.link } : {})}
          {...(c.emptyText ? { emptyText: c.emptyText } : {})}
          {...(c.errorText ? { errorText: c.errorText } : {})}
        />
      );

    case "heading":
    case "markdown":
    case "badge":
    case "alert":
      return <ContentWidget ctx={ctx} componentId={componentId} component={c} />;

    case "divider":
      return (
        <div role="separator" className="flex items-center" style={{ paddingBlock: Math.round((c.height ?? 8) / 2) }}>
          <span className="h-px flex-1 bg-line" />
        </div>
      );

    case "spacer":
      return <div aria-hidden style={{ height: c.height ?? 20 }} />;

    case "button":
      return <ButtonWidget ctx={ctx} componentId={componentId} component={c} />;

    case "stat":
    case "progress":
      return <MetricWidget ctx={ctx} componentId={componentId} component={c} />;

    case "switch":
    case "checkbox":
    case "textInput":
    case "search":
    case "textarea":
    case "email":
    case "color":
    case "date":
    case "time":
    case "dateTime":
    case "dateRange":
    case "number":
    case "slider":
    case "rating":
    case "select":
    case "multiselect":
    case "radio":
    case "segmented":
      return <InputWidget ctx={ctx} componentId={componentId} component={c} />;
  }
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

function ContentWidget({
  ctx,
  componentId,
  component: c,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: Extract<StudioWidgetComponent, { kind: "heading" | "markdown" | "badge" | "alert" }>;
}) {
  const source = c.query ? ctx.getSource(c.query) : undefined;
  const query = c.query ? ctx.doc.queries[c.query] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;

  if (source?.firstLoading) return <SkeletonBar w={180} h={14} />;
  if (source?.error && source.rows.length === 0) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        title={c.label}
      />
    );
  }

  const bound = c.valueField && source?.rows[0] ? readField(source.rows[0], c.valueField) : undefined;
  const text = stripBidiControls(
    bound !== undefined && bound !== null && bound !== ""
      ? c.kind === "badge"
        ? humanizeState(String(bound))
        : String(bound)
      : c.text,
  );
  const tone = c.tone ?? (c.kind === "alert" ? "accent" : "neutral");

  switch (c.kind) {
    case "heading":
      return (
        <h2
          className={cx(
            "text-[19px] leading-[26px] font-semibold tracking-[-0.018em] text-balance selectable",
            c.tone && c.tone !== "neutral" ? TONE_TEXT[c.tone] : "text-fg",
          )}
        >
          {text}
        </h2>
      );
    case "markdown":
      return (
        <div className="markdown selectable text-[13px] leading-relaxed">
          <ReactMarkdown skipHtml remarkPlugins={remarkPlugins} components={safeMdComponents} urlTransform={() => ""}>
            {text}
          </ReactMarkdown>
        </div>
      );
    case "badge":
      return (
        <span className={cx("inline-flex h-6 w-fit items-center rounded-full px-2.5 text-xs font-medium", TONE_SOFT[tone])}>
          {text || "—"}
        </span>
      );
    case "alert":
      return (
        <div
          role={tone === "danger" ? "alert" : "status"}
          className={cx("flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-sm", TONE_SOFT[tone])}
        >
          <span className={cx("mt-1.5 size-1.5 shrink-0 rounded-full", TONE_FILL[tone])} aria-hidden />
          <div className="min-w-0 flex-1 text-fg">
            <ReactMarkdown skipHtml remarkPlugins={remarkPlugins} components={safeMdComponents} urlTransform={() => ""}>
              {text}
            </ReactMarkdown>
          </div>
        </div>
      );
  }
}

// ---------------------------------------------------------------------------
// Button (link, refresh, reset, AND tool action!)
// ---------------------------------------------------------------------------

function ButtonWidget({
  ctx,
  componentId,
  component: c,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: Extract<StudioWidgetComponent, { kind: "button" }>;
}) {
  const tone = c.tone ?? "neutral";
  const cls = cx("btn h-8 w-fit px-3 text-xs", tone === "accent" ? "btn-primary" : tone === "danger" ? "btn-danger" : "");
  const btnError = ctx.getAnchorError(`btn:${componentId}`);

  if (c.action === "refresh") {
    return (
      <button
        type="button"
        className={cls}
        disabled={ctx.loading}
        onClick={() => void ctx.refresh(true)}
      >
        {ctx.loading ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden />}
        {c.label}
      </button>
    );
  }

  if (c.action === "reset") {
    const active = ctx.hasActiveFilters();
    return (
      <button type="button" className={cls} disabled={!active} onClick={() => ctx.clearFilters()}>
        <RotateCcw size={12} aria-hidden />
        {c.label}
      </button>
    );
  }

  if (c.action === "tool") {
    const actionDef = c.toolAction ?? (c.actionId ? ctx.doc.actions?.[c.actionId] : undefined);
    return (
      <div className="flex flex-col gap-2">
        <button
          type="button"
          className={cls}
          disabled={!actionDef}
          onClick={(e) => {
            if (!actionDef) return;
            const args = resolveActionArgs(actionDef.input, {
              params: ctx.params,
              filters: ctx.filters,
            });
            const actionKey = appActionId({ kind: "button", componentId, component: c });
            if (!actionKey) return;
            void ctx.runAction({
              actionKey,
              label: c.label,
              anchor: `btn:${componentId}`,
              componentId,
              ...(c.actionId ? { actionId: c.actionId } : {}),
              actionDef,
              args,
              confirmHint: {
                title: actionDef.confirm?.title ?? `${c.label}?`,
                ...(actionDef.confirm?.message ? { message: actionDef.confirm.message } : {}),
                confirmLabel: actionDef.confirm?.confirmLabel ?? c.label,
                ...(actionDef.tone ? { tone: actionDef.tone } : {}),
              },
              triggerEl: e.currentTarget,
            });
          }}
        >
          {c.label}
        </button>
        {btnError && (
          <InlineActionErrorBar
            ctx={ctx}
            error={btnError}
            onDismiss={() => ctx.clearAnchorError(btnError.anchor)}
          />
        )}
      </div>
    );
  }

  // Link
  const link = c.link;
  const target = link ? describeLinkTarget(ctx.doc, link, { apps: ctx.appNames, sites: ctx.siteNames }) : undefined;
  return (
    <button
      type="button"
      className={cls}
      disabled={!link}
      onClick={() => link && ctx.followLink(link)}
    >
      {c.label}
      {target?.external ? <ArrowUpRight size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Metrics: Stat & Progress
// ---------------------------------------------------------------------------

function MetricWidget({
  ctx,
  componentId,
  component: c,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: Extract<StudioWidgetComponent, { kind: "stat" | "progress" }>;
}) {
  const source = c.query ? ctx.getSource(c.query) : undefined;
  const query = c.query ? ctx.doc.queries[c.query] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;

  if (source?.firstLoading) {
    return (
      <div className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4" aria-busy="true">
        <SkeletonBar w={84} h={8} />
        <SkeletonBar w={110} h={22} />
      </div>
    );
  }
  if (source?.error && source.rows.length === 0) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        title={c.label}
      />
    );
  }

  const bound = c.valueField && source?.rows[0] ? readField(source.rows[0], c.valueField) : undefined;
  const fallbackCount =
    !c.valueField && source && !source.firstLoading && !(source.error && source.rows.length === 0)
      ? source.total !== undefined
        ? source.total
        : source.rows[0] && typeof source.rows[0].count === "number"
          ? source.rows[0].count
          : source.rows.length
      : undefined;
  const raw =
    bound !== undefined && bound !== null && bound !== ""
      ? bound
      : fallbackCount !== undefined
        ? fallbackCount
        : c.value;
  const num = toNum(raw);
  const tone = c.tone ?? (c.kind === "progress" ? "accent" : "neutral");
  const showPartSnapshot = Boolean(c.snapshotAt && !c.query && !ctx.shellShowsSnapshotBanner);
  const snapshotLabel = showPartSnapshot ? formatSnapshotStamp(c.snapshotAt) : undefined;

  if (c.kind === "stat") {
    const compact = ctx.containerWidth > 0 && ctx.containerWidth < 560;
    // Tile colours only when they carry semantic status meaning (warning, danger, success).
    const meaningfulTone = tone === "warning" || tone === "danger" || tone === "success" ? tone : "neutral";
    const formattedNum =
      num !== undefined
        ? c.decimals !== undefined
          ? num.toLocaleString(undefined, { minimumFractionDigits: c.decimals, maximumFractionDigits: c.decimals })
          : compactStat(num)
        : undefined;
    const displayValue =
      formattedNum !== undefined
        ? `${c.prefix ?? ""}${formattedNum}`
        : raw !== undefined && raw !== null && raw !== ""
          ? `${c.prefix ?? ""}${String(raw)}`
          : c.text
            ? c.text
            : "—";
    const staleFrom = source?.error && source.fetchedAt ? formatClockTime(source.fetchedAt, ctx.now) : undefined;
    return (
      <div
        role="group"
        aria-label={c.label}
        data-app-part="stat"
        data-part-id={componentId}
        className={cx(
          "flex h-full flex-col justify-between gap-1 rounded-xl border bg-surface shadow-card transition-opacity",
          source?.error ? "border-[color-mix(in_srgb,var(--c-warn)_35%,transparent)]" : "border-line",
          compact ? "p-2.5" : "p-4",
          source?.refreshing && "opacity-60",
        )}
      >
        <span
          className={cx(
            "flex items-start gap-1.5 font-medium text-fg-2",
            compact ? "text-[11px] leading-tight" : "truncate text-xs",
          )}
        >
          {meaningfulTone !== "neutral" && (
            <span className={cx("mt-1 size-1.5 shrink-0 rounded-full", TONE_FILL[meaningfulTone])} aria-hidden />
          )}
          <span className={compact ? "line-clamp-2 break-words" : "truncate"}>{c.label}</span>
        </span>
        <span
          className={cx(
            "font-semibold tracking-[-0.02em] tnum",
            compact ? "text-[20px] leading-6" : "text-[26px] leading-8",
            meaningfulTone === "neutral" ? "text-fg" : TONE_TEXT[meaningfulTone],
          )}
        >
          {displayValue}
          {c.unit && <span className="ml-0.5 text-[0.55em] font-medium text-fg-3">{c.unit}</span>}
        </span>
        {snapshotLabel && (
          <span
            className="mt-1 inline-flex items-center gap-1 text-[11px] text-fg-3"
            data-part-snapshot={componentId}
          >
            <Clock size={10} className="shrink-0" aria-hidden />
            <span className="truncate">{snapshotLabel}</span>
          </span>
        )}
        {source?.error && (
          <span
            role="status"
            data-stale-strip={componentId}
            className="mt-0.5 truncate text-[10.5px] font-medium text-warn"
          >
            {staleFrom ? `Saved from ${staleFrom} · couldn't refresh` : "Saved · couldn't refresh"}
          </span>
        )}
      </div>
    );
  }

  const max = c.max && c.max > 0 ? c.max : 100;
  const pct = num !== undefined ? Math.min(100, Math.max(0, (num / max) * 100)) : 0;
  return (
    <div className={cx("flex flex-col gap-1.5 transition-opacity", source?.refreshing && "opacity-60")}>
      {source?.error && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          title={c.label}
        />
      )}
      <div className="flex items-baseline gap-2 text-xs">
        <span className="font-medium text-fg-2">{c.label}</span>
        <span className="ml-auto text-fg-3 tnum">
          <strong className="font-semibold text-fg">{num !== undefined ? compactStat(num) : "—"}</strong> / {compactStat(max)}
          {c.unit ? ` ${c.unit}` : ""}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={c.label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={num ?? 0}
        className="h-2 w-full overflow-hidden rounded-full bg-active"
      >
        <div className={cx("h-full rounded-full transition-[width] duration-300", TONE_FILL[tone])} style={{ width: `${pct}%` }} />
      </div>
      {snapshotLabel && (
        <span
          className="inline-flex items-center gap-1 text-[11px] text-fg-3"
          data-part-snapshot={componentId}
        >
          <Clock size={10} className="shrink-0" aria-hidden />
          <span className="truncate">{snapshotLabel}</span>
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Standalone Input Controls (zero dropped letters while typing)
// ---------------------------------------------------------------------------

function InputWidget({
  ctx,
  componentId,
  component: c,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: Extract<
    StudioWidgetComponent,
    {
      kind:
        | "switch"
        | "checkbox"
        | "textInput"
        | "search"
        | "textarea"
        | "email"
        | "color"
        | "date"
        | "time"
        | "dateTime"
        | "dateRange"
        | "number"
        | "slider"
        | "rating"
        | "select"
        | "multiselect"
        | "radio"
        | "segmented";
    }
  >;
}) {
  const id = useId();
  const external = ctx.filters[componentId]?.value;
  const [localText, setLocalText] = useState(() => (external === undefined || external === null ? "" : String(external)));
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      const next = external === undefined || external === null ? "" : String(external);
      setLocalText((cur) => (cur === next ? cur : next));
    }
  }, [external]);

  const setVal = (v: unknown, debounce = false) => ctx.setFilterValue(componentId, "value", v, { debounce });

  if (c.kind === "switch" || c.kind === "checkbox") {
    const checked = Boolean(external);
    return (
      <label className="inline-flex w-fit items-center gap-2.5 text-sm text-fg">
        <input
          type="checkbox"
          className="size-4 rounded accent-[var(--c-primary)]"
          checked={checked}
          onChange={(e) => setVal(e.target.checked)}
        />
        <span>{c.label}</span>
      </label>
    );
  }

  if (c.kind === "rating") {
    const max = Math.min(10, Math.max(1, Math.round(c.max ?? 5)));
    const cur = typeof external === "number" ? external : 0;
    return (
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-fg-2">{c.label}</span>
        <div className="flex items-center gap-1">
          {Array.from({ length: max }, (_, i) => {
            const val = i + 1;
            return (
              <button
                key={val}
                type="button"
                aria-label={`${val} of ${max}`}
                onClick={() => setVal(cur === val ? undefined : val)}
                className={cx("icon-btn size-7", val <= cur ? "text-warn" : "text-fg-3")}
              >
                <Star size={15} fill={val <= cur ? "currentColor" : "none"} />
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  if (c.kind === "select" || c.kind === "radio" || c.kind === "segmented" || c.kind === "multiselect") {
    const sourceRows = c.query ? ctx.getSource(c.query).rows : [];
    const options = studioWidgetOptions(c, sourceRows as StudioRow[]);
    if (c.kind === "segmented") {
      return (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-fg-2">{c.label}</span>
          <div role="radiogroup" aria-label={c.label} className="inline-flex w-fit flex-wrap gap-0.5 rounded-lg border border-line bg-field p-0.5">
            {[{ label: "All", value: "" as string | number }, ...options].map((o) => {
              const active = o.value === "" ? external === undefined || external === "" : String(external) === String(o.value);
              return (
                <button
                  key={String(o.value)}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setVal(o.value === "" ? undefined : o.value)}
                  className={cx("h-7 rounded-md px-2.5 text-xs font-medium transition-colors", active ? "bg-surface text-fg shadow-card" : "text-fg-2 hover:text-fg")}
                >
                  {o.label}
                </button>
              );
            })}
          </div>
        </div>
      );
    }
    return (
      <label className="flex max-w-[260px] flex-col gap-1 text-xs font-medium text-fg-2">
        <span>{c.label}</span>
        <select
          id={id}
          className="field text-sm"
          value={external === undefined || external === null ? "" : String(external)}
          onChange={(e) => setVal(e.target.value || undefined)}
        >
          <option value="">All {c.label.toLowerCase()}</option>
          {options.map((o) => (
            <option key={String(o.value)} value={String(o.value)}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    );
  }

  if (c.kind === "dateRange") {
    const fromVal = ctx.filters[componentId]?.from;
    const toVal = ctx.filters[componentId]?.to;
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-2">
        <span className="font-medium">{c.label}</span>
        <input
          type="date"
          aria-label={`${c.label} start`}
          className="field h-8 w-[144px] text-xs"
          value={typeof fromVal === "string" ? fromVal : ""}
          onChange={(e) => ctx.setFilterValue(componentId, "from", e.target.value || undefined)}
        />
        <span className="text-fg-3">to</span>
        <input
          type="date"
          aria-label={`${c.label} end`}
          className="field h-8 w-[144px] text-xs"
          value={typeof toVal === "string" ? toVal : ""}
          onChange={(e) => ctx.setFilterValue(componentId, "to", e.target.value || undefined)}
        />
      </div>
    );
  }

  const isSearch = c.kind === "search";
  const inputType =
    c.kind === "number" || c.kind === "slider"
      ? c.kind === "slider"
        ? "range"
        : "number"
      : c.kind === "dateTime"
        ? "datetime-local"
        : c.kind === "textInput"
          ? "text"
          : c.kind;

  return (
    <label className="flex max-w-[320px] flex-col gap-1 text-xs font-medium text-fg-2">
      <span>{c.label}</span>
      {c.kind === "textarea" ? (
        <textarea
          id={id}
          rows={3}
          placeholder={c.placeholder}
          className="field text-sm"
          value={localText}
          onFocus={() => { focusedRef.current = true; }}
          onBlur={() => { focusedRef.current = false; }}
          onChange={(e) => {
            setLocalText(e.target.value);
            setVal(e.target.value || undefined, true);
          }}
        />
      ) : (
        <div className="relative flex items-center">
          {isSearch && <Search size={13} className="pointer-events-none absolute left-2.5 text-fg-3" aria-hidden />}
          <input
            id={id}
            type={inputType}
            placeholder={"placeholder" in c ? c.placeholder : undefined}
            min={"min" in c ? c.min : undefined}
            max={"max" in c ? c.max : undefined}
            step={"step" in c ? c.step : undefined}
            className={cx("field text-sm", isSearch && "pl-8")}
            value={localText}
            onFocus={() => { focusedRef.current = true; }}
            onBlur={() => { focusedRef.current = false; }}
            onChange={(e) => {
              const v = e.target.value;
              setLocalText(v);
              if (c.kind === "number" || c.kind === "slider") {
                const n = Number(v);
                setVal(v === "" || !Number.isFinite(n) ? undefined : n, true);
              } else {
                setVal(v || undefined, true);
              }
            }}
          />
        </div>
      )}
    </label>
  );
}

// ---------------------------------------------------------------------------
// Custom Definitions
// ---------------------------------------------------------------------------

export function CustomPartView({
  ctx,
  componentId,
  component: c,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: StudioCustomComponent;
}) {
  const def = ctx.doc.definitions?.[c.definitionId];
  if (!def) return null;
  const source = c.query ? ctx.getSource(c.query) : undefined;
  const query = c.query ? ctx.doc.queries[c.query] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;
  if (source?.firstLoading) return <SkeletonBar w={220} h={64} />;
  if (source?.error && source.rows.length === 0) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        title={def.name}
      />
    );
  }
  const values = resolveStudioProps(def, c, source?.rows[0]);
  const layout =
    def.layout === "row"
      ? "flex flex-wrap items-start gap-x-6 gap-y-3"
      : def.layout === "grid"
        ? "grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-3"
        : "flex flex-col gap-2.5";

  return (
    <div className="flex flex-col gap-2">
      {source?.error && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          title={def.name}
        />
      )}
      <section
        aria-label={def.name}
        data-app-part="custom"
        data-part-id={componentId}
        className={cx("rounded-xl border border-line bg-surface p-4 shadow-card", layout)}
      >
      {def.parts.map((part: StudioDefinitionPart, i: number) => {
        const val: StudioScalar | undefined = part.prop ? values[part.prop] : undefined;
        const text = val === undefined ? (part.label ?? "") : typeof val === "boolean" ? (val ? "Yes" : "No") : String(val);
        const tone = part.tone ?? "neutral";
        if (part.kind === "heading") return <h3 key={i} className="text-sm font-semibold text-fg">{text}</h3>;
        if (part.kind === "badge") return <span key={i} className={cx("inline-flex h-5 w-fit items-center rounded-full px-2 text-2xs font-medium", TONE_SOFT[tone])}>{text}</span>;
        if (part.kind === "stat") {
          const n = toNum(val);
          return (
            <div key={i} className="flex flex-col">
              {part.label && <span className="text-xs text-fg-2">{part.label}</span>}
              <span className="text-xl font-semibold text-fg tnum">{n !== undefined ? compactStat(n) : text || "—"}</span>
            </div>
          );
        }
        if (part.kind === "divider") return <hr key={i} className="w-full border-0 border-t border-line" />;
        if (part.kind === "spacer") return <div key={i} className="h-3" />;
        return <p key={i} className="text-xs text-fg-2">{text}</p>;
      })}
      </section>
    </div>
  );
}
