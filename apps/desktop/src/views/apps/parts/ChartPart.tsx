import { useId, useMemo, useState } from "react";
import { readField, type ComponentId, type StudioRow, type StudioTone } from "@helm/protocol";
import { cx } from "../../../components/ui";
import { formatNumber } from "./format";
import { PartErrorCard, RefreshHairline, SkeletonBar, StaleDataStrip } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Self-contained SVG charts (`barChart`, `lineChart`, `areaChart`, `pieChart`, `donutChart`).
 * Crisp Linear/Airtable styling: subtle gridlines, compact axis ticks, tabular numerals,
 * hover & keyboard focus inspection, accessible summary, stale-while-revalidate dimming.
 */

export type ChartKind = "barChart" | "lineChart" | "areaChart" | "pieChart" | "donutChart";

interface ChartPoint {
  label: string;
  value: number;
}

const TONE_COLOR: Record<StudioTone, { stroke: string; fill: string; soft: string }> = {
  neutral: { stroke: "var(--c-primary)", fill: "var(--c-primary)", soft: "color-mix(in srgb, var(--c-fg) 14%, transparent)" },
  accent: { stroke: "var(--c-info)", fill: "var(--c-info)", soft: "var(--c-info-soft)" },
  success: { stroke: "var(--c-ok)", fill: "var(--c-ok)", soft: "var(--c-ok-soft)" },
  warning: { stroke: "var(--c-warn)", fill: "var(--c-warn)", soft: "var(--c-warn-soft)" },
  danger: { stroke: "var(--c-bad)", fill: "var(--c-bad)", soft: "var(--c-bad-soft)" },
};

const PALETTE = [
  "var(--c-info)",
  "var(--c-ok)",
  "var(--c-warn)",
  "var(--c-bad)",
  "var(--c-primary)",
  "var(--c-fg-2)",
];

function compactAxisNum(n: number): string {
  const abs = Math.abs(n);
  if (abs === 0) return "0";
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function extractPoints(rows: readonly StudioRow[], labelField?: string, valueField?: string): ChartPoint[] {
  if (!valueField) return [];
  const pts: ChartPoint[] = [];
  rows.forEach((row, i) => {
    if (pts.length >= 60) return;
    const rawVal = readField(row, valueField);
    const num = typeof rawVal === "number" ? rawVal : typeof rawVal === "string" && rawVal.trim() !== "" ? Number(rawVal) : Number.NaN;
    if (!Number.isFinite(num)) return;
    const rawLabel = labelField ? readField(row, labelField) : undefined;
    const label = rawLabel !== undefined && rawLabel !== null && rawLabel !== "" ? String(rawLabel).slice(0, 48) : `Item ${i + 1}`;
    pts.push({ label, value: num });
  });
  return pts;
}

export function ChartPart({
  ctx,
  componentId,
  kind,
  label,
  queryId,
  labelField,
  valueField,
  tone = "accent",
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  kind: ChartKind;
  label: string;
  queryId?: AppPageContext["doc"]["queries"] extends Record<infer K, unknown> ? K : never;
  labelField?: string;
  valueField?: string;
  tone?: StudioTone;
}) {
  const gradId = useId();
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  const source = queryId ? ctx.getSource(queryId) : undefined;
  const query = queryId ? ctx.doc.queries[queryId] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;
  const rows = source?.rows ?? [];

  const points = useMemo(() => extractPoints(rows, labelField, valueField), [rows, labelField, valueField]);
  const total = useMemo(() => points.reduce((s, p) => s + p.value, 0), [points]);
  const colors = TONE_COLOR[tone];

  if (!queryId || !source) {
    return (
      <div className="rounded-xl border border-dashed border-line-2 px-4 py-6 text-center text-xs text-fg-3">
        {label}: not connected to data yet.
      </div>
    );
  }

  if (source.firstLoading) {
    return (
      <section aria-label={label} className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-card" aria-busy="true">
        <SkeletonBar w={130} h={10} />
        <div className="flex h-[180px] items-end gap-3 pt-4">
          {[55, 85, 65, 95, 72, 88].map((pct, i) => (
            <div key={i} className="flex-1 rounded-t bg-active" style={{ height: `${pct}%` }} />
          ))}
        </div>
      </section>
    );
  }

  if (source.error && rows.length === 0) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        title={label}
      />
    );
  }

  const activePoint = activeIdx !== null ? points[activeIdx] : undefined;

  return (
    <section
      aria-label={label}
      data-app-part="chart"
      data-chart-kind={kind}
      data-part-id={componentId}
      className="relative flex min-w-0 flex-col gap-3 overflow-hidden rounded-xl border border-line bg-surface p-4 shadow-card"
    >
      <RefreshHairline active={source.refreshing} />

      {source.error && rows.length > 0 && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          title={label}
        />
      )}

      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{label}</h3>
        <div className="flex items-baseline gap-2 text-xs tnum">
          {activePoint ? (
            <span className="rounded-md bg-field px-2 py-0.5 text-fg shadow-[inset_0_0_0_1px_var(--c-line)]">
              <span className="text-fg-2">{activePoint.label}:</span>{" "}
              <strong className="font-semibold">{formatNumber(activePoint.value)}</strong>
            </span>
          ) : points.length > 0 ? (
            <span className="text-fg-3">
              Total <strong className="font-medium text-fg-2">{formatNumber(total)}</strong>
            </span>
          ) : null}
        </div>
      </header>

      {points.length === 0 ? (
        <p className="py-10 text-center text-xs text-fg-3">
          {ctx.offline && !source.cached ? "You’re offline — reconnect to load this chart." : "No numbers to plot yet."}
        </p>
      ) : kind === "pieChart" || kind === "donutChart" ? (
        <PieOrDonut
          points={points}
          donut={kind === "donutChart"}
          activeIdx={activeIdx}
          onHover={setActiveIdx}
          refreshing={source.refreshing}
        />
      ) : (
        <CartesianChart
          kind={kind}
          points={points}
          colors={colors}
          gradId={gradId}
          activeIdx={activeIdx}
          onHover={setActiveIdx}
          refreshing={source.refreshing}
        />
      )}
    </section>
  );
}

function CartesianChart({
  kind,
  points,
  colors,
  gradId,
  activeIdx,
  onHover,
  refreshing,
}: {
  kind: "barChart" | "lineChart" | "areaChart";
  points: readonly ChartPoint[];
  colors: { stroke: string; fill: string; soft: string };
  gradId: string;
  activeIdx: number | null;
  onHover: (idx: number | null) => void;
  refreshing: boolean;
}) {
  const W = 560;
  const H = 210;
  const padL = 44;
  const padR = 14;
  const padT = 14;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxVal = Math.max(...points.map((p) => p.value), 0);
  const minVal = Math.min(...points.map((p) => p.value), 0);
  const span = maxVal - minVal || 1;
  const yOf = (v: number) => padT + plotH - ((v - minVal) / span) * plotH;
  const baselineY = yOf(Math.max(0, minVal));

  const ticks = [minVal, minVal + span * 0.5, maxVal];
  const labelStride = Math.max(1, Math.ceil(points.length / 8));

  const xOf = (i: number) =>
    kind === "barChart"
      ? padL + ((i + 0.5) / points.length) * plotW
      : points.length === 1
        ? padL + plotW / 2
        : padL + (i / (points.length - 1)) * plotW;

  const barW = Math.max(6, Math.min(36, (plotW / points.length) * 0.62));
  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(" ");
  const areaPath =
    points.length > 0
      ? `${linePath} L${xOf(points.length - 1).toFixed(1)},${baselineY.toFixed(1)} L${xOf(0).toFixed(1)},${baselineY.toFixed(1)} Z`
      : "";

  return (
    <div className={cx("w-full transition-opacity duration-150", refreshing && "opacity-60")}>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full overflow-visible" role="img" aria-label="Chart">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={colors.fill} stopOpacity="0.28" />
            <stop offset="100%" stopColor={colors.fill} stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {/* Horizontal gridlines + Y ticks */}
        {ticks.map((t, i) => {
          const y = yOf(t);
          return (
            <g key={i}>
              <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="var(--c-line)" strokeDasharray={i === 0 ? undefined : "3 3"} />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--c-fg-3)" className="tnum">
                {compactAxisNum(t)}
              </text>
            </g>
          );
        })}

        {/* Series */}
        {kind === "barChart" ? (
          points.map((p, i) => {
            const x = xOf(i) - barW / 2;
            const y = Math.min(yOf(p.value), baselineY);
            const h = Math.max(2, Math.abs(baselineY - yOf(p.value)));
            const focused = activeIdx === i;
            return (
              <rect
                key={i}
                x={x}
                y={y}
                width={barW}
                height={h}
                rx={3}
                fill={colors.fill}
                fillOpacity={activeIdx === null || focused ? 0.88 : 0.38}
                tabIndex={0}
                aria-label={`${p.label}: ${formatNumber(p.value)}`}
                onMouseEnter={() => onHover(i)}
                onMouseLeave={() => onHover(null)}
                onFocus={() => onHover(i)}
                onBlur={() => onHover(null)}
                className="cursor-pointer outline-none transition-opacity"
              />
            );
          })
        ) : (
          <>
            {kind === "areaChart" && <path d={areaPath} fill={`url(#${gradId})`} />}
            <path d={linePath} fill="none" stroke={colors.stroke} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {points.map((p, i) => {
              const cxPos = xOf(i);
              const cyPos = yOf(p.value);
              const focused = activeIdx === i;
              return (
                <g key={i}>
                  <circle
                    cx={cxPos}
                    cy={cyPos}
                    r={focused ? 5 : 3}
                    fill={focused ? colors.stroke : "var(--c-surface)"}
                    stroke={colors.stroke}
                    strokeWidth={2}
                    tabIndex={0}
                    aria-label={`${p.label}: ${formatNumber(p.value)}`}
                    onMouseEnter={() => onHover(i)}
                    onMouseLeave={() => onHover(null)}
                    onFocus={() => onHover(i)}
                    onBlur={() => onHover(null)}
                    className="cursor-pointer outline-none"
                  />
                </g>
              );
            })}
          </>
        )}

        {/* X-axis labels */}
        {points.map((p, i) => {
          if (i % labelStride !== 0 && i !== points.length - 1) return null;
          const short = p.label.length > 12 ? `${p.label.slice(0, 11)}…` : p.label;
          return (
            <text
              key={i}
              x={xOf(i)}
              y={H - 8}
              textAnchor="middle"
              fontSize="10"
              fill={activeIdx === i ? "var(--c-fg)" : "var(--c-fg-3)"}
            >
              {short}
            </text>
          );
        })}
      </svg>
    </div>
  );
}

function PieOrDonut({
  points,
  donut,
  activeIdx,
  onHover,
  refreshing,
}: {
  points: readonly ChartPoint[];
  donut: boolean;
  activeIdx: number | null;
  onHover: (idx: number | null) => void;
  refreshing: boolean;
}) {
  const positives = points.filter((p) => p.value > 0);
  const sum = positives.reduce((s, p) => s + p.value, 0) || 1;
  const cxPos = 90;
  const cyPos = 90;
  const rOuter = 74;
  const rInner = donut ? 46 : 0;

  let angle = -Math.PI / 2;
  const slices = positives.map((p, i) => {
    const sweep = (p.value / sum) * Math.PI * 2;
    const start = angle;
    const end = angle + sweep;
    angle = end;
    const largeArc = sweep > Math.PI ? 1 : 0;
    const x1 = cxPos + rOuter * Math.cos(start);
    const y1 = cyPos + rOuter * Math.sin(start);
    const x2 = cxPos + rOuter * Math.cos(end);
    const y2 = cyPos + rOuter * Math.sin(end);
    const d = donut
      ? [
          `M ${x1} ${y1}`,
          `A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${x2} ${y2}`,
          `L ${cxPos + rInner * Math.cos(end)} ${cyPos + rInner * Math.sin(end)}`,
          `A ${rInner} ${rInner} 0 ${largeArc} 0 ${cxPos + rInner * Math.cos(start)} ${cyPos + rInner * Math.sin(start)}`,
          "Z",
        ].join(" ")
      : `M ${cxPos} ${cyPos} L ${x1} ${y1} A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${x2} ${y2} Z`;
    return { point: p, d, color: PALETTE[i % PALETTE.length]!, pct: Math.round((p.value / sum) * 100), idx: i };
  });

  const active = activeIdx !== null ? slices[activeIdx] : undefined;

  return (
    <div className={cx("flex flex-wrap items-center gap-5 transition-opacity duration-150", refreshing && "opacity-60")}>
      <svg viewBox="0 0 180 180" className="size-[168px] shrink-0" role="img" aria-label={donut ? "Donut chart" : "Pie chart"}>
        {slices.map((s) => (
          <path
            key={s.idx}
            d={s.d}
            fill={s.color}
            fillOpacity={activeIdx === null || activeIdx === s.idx ? 0.9 : 0.35}
            stroke="var(--c-surface)"
            strokeWidth={1.5}
            tabIndex={0}
            aria-label={`${s.point.label}: ${formatNumber(s.point.value)} (${s.pct}%)`}
            onMouseEnter={() => onHover(s.idx)}
            onMouseLeave={() => onHover(null)}
            onFocus={() => onHover(s.idx)}
            onBlur={() => onHover(null)}
            className="cursor-pointer outline-none transition-opacity"
          />
        ))}
        {donut && (
          <g textAnchor="middle">
            <text x={cxPos} y={cyPos - 2} fontSize="16" fontWeight="600" fill="var(--c-fg)" className="tnum">
              {active ? formatNumber(active.point.value) : formatNumber(sum)}
            </text>
            <text x={cxPos} y={cyPos + 14} fontSize="10" fill="var(--c-fg-3)">
              {active ? `${active.pct}%` : "Total"}
            </text>
          </g>
        )}
      </svg>

      <ul className="flex min-w-[160px] flex-1 flex-col gap-1.5 text-xs">
        {slices.slice(0, 8).map((s) => (
          <li key={s.idx}>
            <button
              type="button"
              onMouseEnter={() => onHover(s.idx)}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover(s.idx)}
              onBlur={() => onHover(null)}
              className={cx(
                "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors",
                activeIdx === s.idx ? "bg-hover text-fg" : "text-fg-2 hover:bg-hover/60",
              )}
            >
              <span className="size-2.5 shrink-0 rounded-sm" style={{ background: s.color }} aria-hidden />
              <span className="min-w-0 flex-1 truncate">{s.point.label}</span>
              <span className="font-medium text-fg tnum">{formatNumber(s.point.value)}</span>
              <span className="w-8 text-right text-2xs text-fg-3 tnum">{s.pct}%</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
