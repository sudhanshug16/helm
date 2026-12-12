import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { cx } from "../../components/ui";

export type StudioChartKind = "barChart" | "lineChart" | "areaChart" | "pieChart" | "donutChart";
export type StudioChartTone = "neutral" | "accent" | "success" | "warning" | "danger";
export type StudioChartPoint = { label: string; value: number };

export type StudioChartProps = {
  kind: StudioChartKind;
  label: string;
  points: readonly StudioChartPoint[];
  tone?: StudioChartTone;
};

type CleanPoint = {
  label: string;
  value: number;
  index: number;
};

type ToneTokens = {
  stroke: string;
  fill: string;
  soft: string;
  textClass: string;
  badgeClass: string;
};

const TONE_TOKENS: Record<StudioChartTone, ToneTokens> = {
  neutral: {
    stroke: "var(--c-primary)",
    fill: "var(--c-primary)",
    soft: "color-mix(in srgb, var(--c-fg) 14%, transparent)",
    textClass: "text-fg",
    badgeClass: "bg-field text-fg-2",
  },
  accent: {
    stroke: "var(--c-info)",
    fill: "var(--c-info)",
    soft: "var(--c-info-soft)",
    textClass: "text-info",
    badgeClass: "bg-info-soft text-info",
  },
  success: {
    stroke: "var(--c-ok)",
    fill: "var(--c-ok)",
    soft: "var(--c-ok-soft)",
    textClass: "text-ok",
    badgeClass: "bg-ok-soft text-ok",
  },
  warning: {
    stroke: "var(--c-warn)",
    fill: "var(--c-warn)",
    soft: "var(--c-warn-soft)",
    textClass: "text-warn",
    badgeClass: "bg-warn-soft text-warn",
  },
  danger: {
    stroke: "var(--c-bad)",
    fill: "var(--c-bad)",
    soft: "var(--c-bad-soft)",
    textClass: "text-bad",
    badgeClass: "bg-bad-soft text-bad",
  },
};

const KIND_NAMES: Record<StudioChartKind, string> = {
  barChart: "Bar chart",
  lineChart: "Line chart",
  areaChart: "Area chart",
  pieChart: "Pie chart",
  donutChart: "Donut chart",
};

/** Ordered, theme-aware slice palette rooted in Helm's semantic tokens. */
function slicePalette(tone: StudioChartTone): readonly string[] {
  const lead = TONE_TOKENS[tone].fill;
  const base = [
    lead,
    "var(--c-info)",
    "var(--c-ok)",
    "var(--c-warn)",
    "var(--c-bad)",
    "var(--c-fg-2)",
  ];
  const uniqueBase: string[] = [];
  for (const color of base) {
    if (!uniqueBase.includes(color)) uniqueBase.push(color);
  }
  return [
    ...uniqueBase,
    ...uniqueBase.map((c) => `color-mix(in srgb, ${c} 64%, var(--c-surface))`),
    ...uniqueBase.map((c) => `color-mix(in srgb, ${c} 78%, var(--c-fg-3))`),
  ];
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) || n === 0 ? 0 : n;
}

/** Compact number formatting for axis ticks. */
export function formatCompactNumber(value: number): string {
  const n = normalizeZero(value);
  const abs = Math.abs(n);
  if (abs === 0) return "0";
  if (abs >= 1_000_000_000) return `${trimDecimals(n / 1_000_000_000, 1)}B`;
  if (abs >= 1_000_000) return `${trimDecimals(n / 1_000_000, 1)}M`;
  if (abs >= 10_000) return `${trimDecimals(n / 1_000, 0)}k`;
  if (abs >= 1_000) return `${trimDecimals(n / 1_000, 1)}k`;
  if (abs >= 100) return trimDecimals(n, 0);
  if (abs >= 1) return trimDecimals(n, 2);
  if (abs >= 0.01) return trimDecimals(n, 2);
  return n.toExponential(1);
}

/** Full-precision human-readable formatting for tooltips, legends, and accessible tables. */
export function formatFullNumber(value: number): string {
  const n = normalizeZero(value);
  const abs = Math.abs(n);
  if (abs === 0) return "0";
  if (abs >= 1000) {
    return new Intl.NumberFormat("en-US", {
      maximumFractionDigits: Number.isInteger(n) ? 0 : 2,
    }).format(n);
  }
  if (Number.isInteger(n)) return String(n);
  if (abs >= 1) return trimDecimals(n, 2);
  if (abs >= 0.001) return trimDecimals(n, 4);
  return n.toExponential(2);
}

function trimDecimals(value: number, maxDecimals: number): string {
  const fixed = value.toFixed(maxDecimals);
  if (!fixed.includes(".")) return fixed;
  return fixed.replace(/\.?0+$/, "");
}

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

export type NiceScale = {
  min: number;
  max: number;
  ticks: number[];
};

function niceStep(rawStep: number): number {
  if (!Number.isFinite(rawStep) || rawStep <= 0) return 1;
  const exponent = Math.floor(Math.log10(rawStep));
  const power = Math.pow(10, exponent);
  const fraction = rawStep / power;
  let niceFraction: number;
  if (fraction <= 1) niceFraction = 1;
  else if (fraction <= 2) niceFraction = 2;
  else if (fraction <= 2.5) niceFraction = 2.5;
  else if (fraction <= 5) niceFraction = 5;
  else niceFraction = 10;
  return niceFraction * power;
}

/** Compute clean axis bounds and ticks without distorting data. */
export function computeNiceScale(values: readonly number[], options: { forceZero: boolean }): NiceScale {
  if (values.length === 0) return { min: 0, max: 1, ticks: [0, 0.5, 1] };

  let dataMin = values[0] as number;
  let dataMax = values[0] as number;
  for (let i = 1; i < values.length; i++) {
    const v = values[i] as number;
    if (v < dataMin) dataMin = v;
    if (v > dataMax) dataMax = v;
  }

  // All zeros: anchor cleanly at 0..1 so baseline is visible.
  if (dataMin === 0 && dataMax === 0) {
    return { min: 0, max: 1, ticks: [0, 0.5, 1] };
  }

  let rawMin = dataMin;
  let rawMax = dataMax;

  if (options.forceZero) {
    rawMin = Math.min(0, rawMin);
    rawMax = Math.max(0, rawMax);
  } else if (rawMin === rawMax) {
    // Single value or flat line: anchor to 0 for comfortable framing.
    if (rawMin > 0) {
      rawMin = 0;
      rawMax = rawMax * 1.25;
    } else {
      rawMin = rawMin * 1.25;
      rawMax = 0;
    }
  } else if (rawMin > 0 && rawMin <= rawMax * 0.3) {
    rawMin = 0;
  } else if (rawMax < 0 && rawMax >= rawMin * 0.3) {
    rawMax = 0;
  } else {
    const pad = (rawMax - rawMin) * 0.1;
    rawMin -= pad;
    rawMax += pad;
    if (dataMin >= 0 && rawMin < 0) rawMin = 0;
    if (dataMax <= 0 && rawMax > 0) rawMax = 0;
  }

  const targetTicks = 4;
  const span = rawMax - rawMin || Math.abs(rawMax) || 1;
  const step = niceStep(span / targetTicks);
  let min = Math.floor(rawMin / step) * step;
  let max = Math.ceil(rawMax / step) * step;

  if (min === max) {
    max = min + step;
  }

  const ticks: number[] = [];
  const count = Math.min(8, Math.round((max - min) / step));
  for (let i = 0; i <= count; i++) {
    const t = normalizeZero(Number((min + i * step).toPrecision(12)));
    ticks.push(t);
  }

  // Ensure 0 is explicitly in ticks when crossing zero.
  if (min < 0 && max > 0 && !ticks.includes(0)) {
    ticks.push(0);
    ticks.sort((a, b) => a - b);
  }

  return { min: normalizeZero(min), max: normalizeZero(max), ticks };
}

function sanitizePoints(points: readonly StudioChartPoint[] | undefined): {
  valid: CleanPoint[];
  invalidCount: number;
  rawCount: number;
} {
  if (!Array.isArray(points)) {
    return { valid: [], invalidCount: 0, rawCount: 0 };
  }
  const valid: CleanPoint[] = [];
  let invalidCount = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || typeof p.value !== "number" || !Number.isFinite(p.value)) {
      invalidCount++;
      continue;
    }
    const trimmed = typeof p.label === "string" ? p.label.trim() : "";
    valid.push({
      label: trimmed.length > 0 ? trimmed : "—",
      value: normalizeZero(p.value),
      index: valid.length,
    });
  }
  return { valid, invalidCount, rawCount: points.length };
}

function selectAxisLabelIndices(count: number, maxLabels: number): Set<number> {
  const result = new Set<number>();
  if (count <= 0) return result;
  if (count <= maxLabels) {
    for (let i = 0; i < count; i++) result.add(i);
    return result;
  }
  result.add(0);
  result.add(count - 1);
  const innerSlots = Math.max(0, maxLabels - 2);
  if (innerSlots > 0) {
    const step = (count - 1) / (innerSlots + 1);
    for (let s = 1; s <= innerSlots; s++) {
      result.add(Math.round(s * step));
    }
  }
  return result;
}

type SliceEntry = {
  id: string;
  label: string;
  value: number;
  share: number;
  color: string;
  pointIndex: number | null;
  groupedCount?: number;
};

const MAX_SLICES = 8;

function buildSlices(positivePoints: readonly CleanPoint[], tone: StudioChartTone): {
  slices: SliceEntry[];
  total: number;
} {
  const total = positivePoints.reduce((sum, p) => sum + p.value, 0);
  if (total <= 0) return { slices: [], total: 0 };
  const palette = slicePalette(tone);

  let ordered: { label: string; value: number; pointIndex: number | null; groupedCount?: number }[];
  if (positivePoints.length <= MAX_SLICES) {
    ordered = positivePoints.map((p) => ({ label: p.label, value: p.value, pointIndex: p.index }));
  } else {
    const sorted = [...positivePoints].sort((a, b) => b.value - a.value);
    const head = sorted.slice(0, MAX_SLICES - 1);
    const tail = sorted.slice(MAX_SLICES - 1);
    const otherValue = tail.reduce((sum, p) => sum + p.value, 0);
    ordered = [
      ...head.map((p) => ({ label: p.label, value: p.value, pointIndex: p.index })),
      { label: `Other (${tail.length})`, value: otherValue, pointIndex: null, groupedCount: tail.length },
    ];
  }

  const slices: SliceEntry[] = ordered.map((item, i) => ({
    id: `${i}-${item.label}`,
    label: item.label,
    value: item.value,
    share: item.value / total,
    color: palette[i % palette.length] as string,
    pointIndex: item.pointIndex,
    ...(item.groupedCount !== undefined ? { groupedCount: item.groupedCount } : {}),
  }));

  return { slices, total };
}

function polarToCartesian(cxPos: number, cyPos: number, radius: number, angleRad: number): { x: number; y: number } {
  return {
    x: cxPos + radius * Math.cos(angleRad),
    y: cyPos + radius * Math.sin(angleRad),
  };
}

function describeArcSlice(
  cxPos: number,
  cyPos: number,
  outerR: number,
  innerR: number,
  startAngle: number,
  endAngle: number,
): string {
  const largeArc = endAngle - startAngle > Math.PI ? 1 : 0;
  const startOuter = polarToCartesian(cxPos, cyPos, outerR, startAngle);
  const endOuter = polarToCartesian(cxPos, cyPos, outerR, endAngle);

  if (innerR <= 0) {
    return [
      `M ${cxPos.toFixed(2)} ${cyPos.toFixed(2)}`,
      `L ${startOuter.x.toFixed(2)} ${startOuter.y.toFixed(2)}`,
      `A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${endOuter.x.toFixed(2)} ${endOuter.y.toFixed(2)}`,
      "Z",
    ].join(" ");
  }

  const startInner = polarToCartesian(cxPos, cyPos, innerR, endAngle);
  const endInner = polarToCartesian(cxPos, cyPos, innerR, startAngle);
  return [
    `M ${startOuter.x.toFixed(2)} ${startOuter.y.toFixed(2)}`,
    `A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${endOuter.x.toFixed(2)} ${endOuter.y.toFixed(2)}`,
    `L ${startInner.x.toFixed(2)} ${startInner.y.toFixed(2)}`,
    `A ${innerR.toFixed(2)} ${innerR.toFixed(2)} 0 ${largeArc} 0 ${endInner.x.toFixed(2)} ${endInner.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function formatTrendDelta(first: number, last: number): { text: string; direction: "up" | "down" | "flat" } {
  const diff = normalizeZero(last - first);
  if (diff === 0) return { text: "0%", direction: "flat" };
  const direction = diff > 0 ? "up" : "down";
  if (first !== 0) {
    const pct = (diff / Math.abs(first)) * 100;
    const sign = pct > 0 ? "+" : "";
    return { text: `${sign}${trimDecimals(pct, 1)}%`, direction };
  }
  const sign = diff > 0 ? "+" : "";
  return { text: `${sign}${formatCompactNumber(diff)}`, direction };
}

export function StudioChart({ kind, label, points, tone = "accent" }: StudioChartProps) {
  const reactId = useId().replace(/:/g, "");
  const titleId = `studio-chart-title-${reactId}`;
  const descId = `studio-chart-desc-${reactId}`;
  const gradientId = `studio-chart-grad-${reactId}`;

  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const tokens = TONE_TOKENS[tone] ?? TONE_TOKENS.accent;

  const { valid, invalidCount, rawCount } = useMemo(() => sanitizePoints(points), [points]);

  const stats = useMemo(() => {
    if (valid.length === 0) return null;
    let min = valid[0]!.value;
    let max = valid[0]!.value;
    let sum = 0;
    for (const p of valid) {
      if (p.value < min) min = p.value;
      if (p.value > max) max = p.value;
      sum += p.value;
    }
    const first = valid[0]!;
    const last = valid[valid.length - 1]!;
    return {
      min,
      max,
      sum: normalizeZero(sum),
      first,
      last,
      allZero: min === 0 && max === 0,
      hasNegative: min < 0,
    };
  }, [valid]);

  const isRadial = kind === "pieChart" || kind === "donutChart";
  const positivePoints = useMemo(() => valid.filter((p) => p.value > 0), [valid]);
  const nonPositiveCount = valid.length - positivePoints.length;

  const radialData = useMemo(
    () => (isRadial ? buildSlices(positivePoints, tone) : { slices: [] as SliceEntry[], total: 0 }),
    [isRadial, positivePoints, tone],
  );

  // Clamp activeIndex if data length shrinks.
  const maxInteractive = isRadial ? radialData.slices.length : valid.length;
  const safeActive = activeIndex !== null && activeIndex >= 0 && activeIndex < maxInteractive ? activeIndex : null;

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (maxInteractive === 0) return;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev === null ? 0 : (prev + 1) % maxInteractive));
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev === null ? maxInteractive - 1 : (prev - 1 + maxInteractive) % maxInteractive));
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(maxInteractive - 1);
    } else if (event.key === "Escape") {
      setActiveIndex(null);
    }
  };

  // Summary / active point readout in the header.
  const activeReadout = useMemo(() => {
    if (safeActive === null) return null;
    if (isRadial) {
      const slice = radialData.slices[safeActive];
      if (!slice) return null;
      return {
        label: slice.label,
        value: formatFullNumber(slice.value),
        meta: `${trimDecimals(slice.share * 100, 1)}%`,
      };
    }
    const point = valid[safeActive];
    if (!point) return null;
    return {
      label: point.label,
      value: formatFullNumber(point.value),
      meta: valid.length > 1 ? `${safeActive + 1}/${valid.length}` : undefined,
    };
  }, [safeActive, isRadial, radialData.slices, valid]);

  const summaryText = useMemo(() => {
    if (rawCount === 0) return `${KIND_NAMES[kind]} for ${label}. No data available.`;
    if (valid.length === 0) return `${KIND_NAMES[kind]} for ${label}. No valid numeric values.`;
    if (!stats) return `${KIND_NAMES[kind]} for ${label}.`;
    if (isRadial) {
      if (radialData.total <= 0) {
        return `${KIND_NAMES[kind]} for ${label}. ${valid.length} ${valid.length === 1 ? "item" : "items"}, no positive values to plot.`;
      }
      return `${KIND_NAMES[kind]} for ${label}. ${positivePoints.length} positive ${positivePoints.length === 1 ? "slice" : "slices"}, total ${formatFullNumber(radialData.total)}.`;
    }
    return `${KIND_NAMES[kind]} for ${label}. ${valid.length} ${valid.length === 1 ? "point" : "points"}, ranging from ${formatFullNumber(stats.min)} to ${formatFullNumber(stats.max)}.`;
  }, [kind, label, rawCount, valid.length, stats, isRadial, radialData.total, positivePoints.length]);

  const trend = useMemo(() => {
    if (!stats || valid.length < 2 || (kind !== "lineChart" && kind !== "areaChart")) return null;
    return formatTrendDelta(stats.first.value, stats.last.value);
  }, [stats, valid.length, kind]);

  // Empty or all-invalid states.
  if (rawCount === 0 || valid.length === 0) {
    const isInvalidOnly = rawCount > 0 && valid.length === 0;
    return (
      <figure
        role="figure"
        aria-label={label}
        data-studio-chart={kind}
        data-tone={tone}
        data-state={isInvalidOnly ? "invalid" : "empty"}
        className="@container flex flex-col gap-2 rounded-[10px] border border-line bg-surface px-3.5 py-3 shadow-card"
      >
        <div className="flex items-baseline justify-between gap-2">
          <figcaption className="truncate text-[12.5px] font-medium text-fg">{label}</figcaption>
          <span className="shrink-0 text-2xs text-fg-3">{KIND_NAMES[kind]}</span>
        </div>
        <div
          role="status"
          className="flex min-h-[120px] flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-line bg-field px-3 py-6 text-center"
        >
          <p className="text-xs font-medium text-fg-2">
            {isInvalidOnly ? "No valid numeric values" : "No data to display"}
          </p>
          <p className="text-2xs text-fg-3">
            {isInvalidOnly
              ? `${invalidCount} ${invalidCount === 1 ? "value was" : "values were"} non-numeric or missing.`
              : "Connect a query or add data points to render this chart."}
          </p>
        </div>
      </figure>
    );
  }

  return (
    <figure
      role="figure"
      aria-label={label}
      data-studio-chart={kind}
      data-tone={tone}
      data-points={valid.length}
      tabIndex={maxInteractive > 0 ? 0 : undefined}
      onKeyDown={handleKeyDown}
      onMouseLeave={() => setActiveIndex(null)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setActiveIndex(null);
        }
      }}
      className="@container group/chart flex flex-col gap-2.5 rounded-[10px] border border-line bg-surface px-3.5 py-3 shadow-card outline-none focus-visible:border-line-2 focus-visible:shadow-[0_0_0_2px_var(--c-line-2)]"
    >
      {/* Header: title + live readout or compact summary */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <figcaption className="min-w-0 truncate text-[12.5px] font-medium text-fg">{label}</figcaption>
        <div className="flex shrink-0 items-center gap-1.5 text-xs tnum" aria-live="polite">
          {activeReadout ? (
            <span
              data-chart-tooltip
              className="inline-flex items-center gap-1.5 rounded-md border border-line bg-raised px-2 py-0.5 text-2xs text-fg shadow-card"
            >
              <span className="max-w-[140px] truncate text-fg-2">{activeReadout.label}</span>
              <strong className="font-semibold text-fg">{activeReadout.value}</strong>
              {activeReadout.meta && <span className="text-fg-3">{activeReadout.meta}</span>}
            </span>
          ) : isRadial && radialData.total > 0 ? (
            <span className="text-2xs text-fg-3">
              Total <strong className="font-medium text-fg">{formatFullNumber(radialData.total)}</strong>
            </span>
          ) : trend ? (
            <span className="inline-flex items-center gap-1.5">
              <strong className="text-xs font-semibold text-fg">{formatFullNumber(stats!.last.value)}</strong>
              <span
                className={cx(
                  "inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-2xs font-medium",
                  trend.direction === "up"
                    ? "bg-ok-soft text-ok"
                    : trend.direction === "down"
                      ? "bg-bad-soft text-bad"
                      : tokens.badgeClass,
                )}
              >
                {trend.text}
              </span>
            </span>
          ) : stats ? (
            <span className="text-2xs text-fg-3">
              {valid.length === 1 ? (
                <strong className="font-medium text-fg">{formatFullNumber(stats.first.value)}</strong>
              ) : (
                <>
                  Peak <strong className="font-medium text-fg">{formatFullNumber(stats.max)}</strong>
                </>
              )}
            </span>
          ) : null}
        </div>
      </div>

      {/* Chart body */}
      {isRadial ? (
        <RadialChartBody
          kind={kind}
          label={label}
          titleId={titleId}
          descId={descId}
          summaryText={summaryText}
          slices={radialData.slices}
          total={radialData.total}
          hasNegative={stats?.hasNegative ?? false}
          allZero={stats?.allZero ?? false}
          activeIndex={safeActive}
          onActivate={setActiveIndex}
        />
      ) : (
        <CartesianChartBody
          kind={kind}
          label={label}
          titleId={titleId}
          descId={descId}
          gradientId={gradientId}
          summaryText={summaryText}
          points={valid}
          tokens={tokens}
          activeIndex={safeActive}
          onActivate={setActiveIndex}
        />
      )}

      {/* Subtle data-integrity footer notes when needed */}
      {(invalidCount > 0 || (isRadial && nonPositiveCount > 0 && radialData.total > 0) || (stats?.allZero && !isRadial)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-1.5 text-2xs text-fg-3">
          {stats?.allZero && !isRadial && <span>All values are 0</span>}
          {isRadial && nonPositiveCount > 0 && radialData.total > 0 && (
            <span>
              {nonPositiveCount} non-positive {nonPositiveCount === 1 ? "value" : "values"} not shown in slices
            </span>
          )}
          {invalidCount > 0 && (
            <span>
              {invalidCount} invalid {invalidCount === 1 ? "value" : "values"} omitted
            </span>
          )}
        </div>
      )}

      {/* Screen-reader accessible data table */}
      <table className="sr-only" aria-label={`${label} data`}>
        <thead>
          <tr>
            <th scope="col">Label</th>
            <th scope="col">Value</th>
            {isRadial && radialData.total > 0 && <th scope="col">Share</th>}
          </tr>
        </thead>
        <tbody>
          {valid.map((p) => (
            <tr key={p.index}>
              <td>{p.label}</td>
              <td>{formatFullNumber(p.value)}</td>
              {isRadial && radialData.total > 0 && (
                <td>{p.value > 0 ? `${trimDecimals((p.value / radialData.total) * 100, 1)}%` : "—"}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

// ---------------------------------------------------------------------------
// Cartesian charts: barChart, lineChart, areaChart
// ---------------------------------------------------------------------------

function CartesianChartBody({
  kind,
  label,
  titleId,
  descId,
  gradientId,
  summaryText,
  points,
  tokens,
  activeIndex,
  onActivate,
}: {
  kind: "barChart" | "lineChart" | "areaChart";
  label: string;
  titleId: string;
  descId: string;
  gradientId: string;
  summaryText: string;
  points: readonly CleanPoint[];
  tokens: ToneTokens;
  activeIndex: number | null;
  onActivate: (index: number | null) => void;
}) {
  const width = 480;
  const height = 196;
  const padTop = 12;
  const padRight = 12;
  const padBottom = 28;
  const scale = useMemo(
    () =>
      computeNiceScale(
        points.map((p) => p.value),
        { forceZero: kind === "barChart" || kind === "areaChart" },
      ),
    [points, kind],
  );

  // Tight line-chart scales can round every tick to the same compact value.
  const compactTicks = scale.ticks.map(formatCompactNumber);
  const tickLabels = new Set(compactTicks).size === compactTicks.length ? compactTicks : scale.ticks.map(String);
  const padLeft = Math.max(44, ...tickLabels.map((tick) => tick.length * 6 + 10));
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const range = scale.max - scale.min || 1;
  const yOf = (value: number) => padTop + ((scale.max - value) / range) * plotH;
  const hasZeroInRange = scale.min <= 0 && scale.max >= 0;
  const yZero = hasZeroInRange ? yOf(0) : yOf(scale.min);

  const n = points.length;
  const xStep = kind === "barChart" ? plotW / Math.max(1, n) : n > 1 ? plotW / (n - 1) : 0;
  const xOf = (index: number) => {
    if (n === 1) return padLeft + plotW / 2;
    if (kind === "barChart") return padLeft + (index + 0.5) * xStep;
    return padLeft + index * xStep;
  };

  const maxXLabels = n <= 6 ? n : 6;
  const visibleXLabels = useMemo(() => selectAxisLabelIndices(n, maxXLabels), [n, maxXLabels]);
  const maxLabelChars = n <= 4 ? 16 : n <= 8 ? 11 : 9;

  // Geometry for line / area charts.
  const coords = useMemo(
    () => points.map((p, i) => ({ x: xOf(i), y: yOf(p.value), point: p })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [points, scale.min, scale.max, kind, padLeft],
  );

  const linePath = useMemo(() => {
    if (coords.length === 0) return "";
    return coords.map((c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(2)} ${c.y.toFixed(2)}`).join(" ");
  }, [coords]);

  const areaPath = useMemo(() => {
    if (kind !== "areaChart" || coords.length < 2) return "";
    const first = coords[0]!;
    const last = coords[coords.length - 1]!;
    return `${linePath} L ${last.x.toFixed(2)} ${yZero.toFixed(2)} L ${first.x.toFixed(2)} ${yZero.toFixed(2)} Z`;
  }, [kind, coords, linePath, yZero]);

  const barWidth = kind === "barChart" ? Math.max(2, Math.min(44, xStep * (n > 40 ? 0.78 : 0.64))) : 0;
  const barRadius = barWidth >= 8 ? 3 : barWidth >= 4 ? 1.5 : 0;
  const showStaticDots = kind !== "barChart" && n <= 24;

  return (
    <div className="w-full overflow-hidden">
      <svg
        role="img"
        aria-labelledby={titleId}
        aria-describedby={descId}
        viewBox={`0 0 ${width} ${height}`}
        className="block h-auto max-h-[224px] w-full select-none"
      >
        <title id={titleId}>{label}</title>
        <desc id={descId}>{summaryText}</desc>

        {kind === "areaChart" && (
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={tokens.fill} stopOpacity={0.28} />
              <stop offset="100%" stopColor={tokens.fill} stopOpacity={0.02} />
            </linearGradient>
          </defs>
        )}

        {/* Horizontal gridlines & Y-axis tick labels */}
        <g aria-hidden="true">
          {scale.ticks.map((tick, index) => {
            const y = yOf(tick);
            const isZero = tick === 0;
            return (
              <g key={tick}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={y}
                  y2={y}
                  stroke={isZero ? "var(--c-line-2)" : "var(--c-line)"}
                  strokeWidth={isZero ? 1.15 : 1}
                  strokeDasharray={isZero ? undefined : "2 3"}
                />
                <text
                  x={padLeft - 7}
                  y={y}
                  textAnchor="end"
                  dominantBaseline="central"
                  fill="var(--c-fg-3)"
                  fontSize="10"
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {tickLabels[index]}
                </text>
              </g>
            );
          })}
        </g>

        {/* Active vertical guide for line / area */}
        {kind !== "barChart" && activeIndex !== null && coords[activeIndex] && (
          <line
            x1={coords[activeIndex]!.x}
            x2={coords[activeIndex]!.x}
            y1={padTop}
            y2={padTop + plotH}
            stroke="var(--c-line-2)"
            strokeWidth={1}
            strokeDasharray="3 3"
            pointerEvents="none"
          />
        )}

        {/* Bar marks */}
        {kind === "barChart" &&
          coords.map((c, i) => {
            const isNegative = c.point.value < 0;
            const rawH = Math.abs(c.y - yZero);
            const isZeroVal = c.point.value === 0;
            const barH = isZeroVal ? 2 : Math.max(1.5, rawH);
            const y = isZeroVal ? yZero - 1 : isNegative ? yZero : yZero - barH;
            const x = c.x - barWidth / 2;
            const isActive = activeIndex === i;
            const dimmed = activeIndex !== null && !isActive;

            return (
              <g
                key={i}
                data-chart-point={i}
                onMouseEnter={() => onActivate(i)}
                className="cursor-pointer"
              >
                <title>{`${c.point.label}: ${formatFullNumber(c.point.value)}`}</title>
                {/* Invisible full-column hit target for effortless hovering on dense datasets */}
                <rect
                  x={padLeft + i * xStep}
                  y={padTop}
                  width={Math.max(2, xStep)}
                  height={plotH}
                  fill="transparent"
                />
                <rect
                  x={x}
                  y={y}
                  width={barWidth}
                  height={barH}
                  rx={barRadius}
                  ry={barRadius}
                  fill={isNegative ? `color-mix(in srgb, ${tokens.fill} 72%, var(--c-bad))` : tokens.fill}
                  fillOpacity={isZeroVal ? 0.35 : dimmed ? 0.42 : isActive ? 1 : 0.86}
                />
              </g>
            );
          })}

        {/* Area fill */}
        {kind === "areaChart" && areaPath && (
          <path d={areaPath} fill={`url(#${gradientId})`} pointerEvents="none" />
        )}

        {/* Line stroke */}
        {kind !== "barChart" && coords.length >= 2 && (
          <path
            d={linePath}
            fill="none"
            stroke={tokens.stroke}
            strokeWidth={n > 50 ? 1.6 : 2}
            strokeLinejoin="round"
            strokeLinecap="round"
            pointerEvents="none"
          />
        )}

        {/* Line / area points & hit targets */}
        {kind !== "barChart" &&
          coords.map((c, i) => {
            const isActive = activeIndex === i;
            const isSingle = n === 1;
            const hitLeft = i === 0 ? padLeft : (coords[i - 1]!.x + c.x) / 2;
            const hitRight = i === n - 1 ? width - padRight : (c.x + coords[i + 1]!.x) / 2;
            const hitW = Math.max(4, hitRight - hitLeft);

            return (
              <g
                key={i}
                data-chart-point={i}
                onMouseEnter={() => onActivate(i)}
                className="cursor-pointer"
              >
                <title>{`${c.point.label}: ${formatFullNumber(c.point.value)}`}</title>
                <rect x={hitLeft} y={padTop} width={hitW} height={plotH} fill="transparent" />
                {(isActive || isSingle) && (
                  <circle
                    cx={c.x}
                    cy={c.y}
                    r={isSingle ? 7 : 6}
                    fill={tokens.soft}
                    pointerEvents="none"
                  />
                )}
                {(showStaticDots || isActive || isSingle) && (
                  <circle
                    cx={c.x}
                    cy={c.y}
                    r={isActive || isSingle ? 3.5 : 2.25}
                    fill={isActive || isSingle ? tokens.fill : "var(--c-surface)"}
                    stroke={tokens.stroke}
                    strokeWidth={isActive || isSingle ? 1.5 : 1.6}
                    pointerEvents="none"
                  />
                )}
              </g>
            );
          })}

        {/* X-axis labels */}
        <g aria-hidden="true">
          {coords.map((c, i) => {
            if (!visibleXLabels.has(i)) return null;
            const anchor =
              n === 1 ? "middle" : i === 0 && kind !== "barChart" ? "start" : i === n - 1 && kind !== "barChart" ? "end" : "middle";
            return (
              <text
                key={i}
                x={c.x}
                y={height - 8}
                textAnchor={anchor}
                fill={activeIndex === i ? "var(--c-fg)" : "var(--c-fg-3)"}
                fontSize="10"
                fontWeight={activeIndex === i ? 500 : 400}
              >
                {truncateLabel(c.point.label, maxLabelChars)}
              </text>
            );
          })}
        </g>
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Radial charts: pieChart, donutChart
// ---------------------------------------------------------------------------

function RadialChartBody({
  kind,
  label,
  titleId,
  descId,
  summaryText,
  slices,
  total,
  hasNegative,
  allZero,
  activeIndex,
  onActivate,
}: {
  kind: "pieChart" | "donutChart";
  label: string;
  titleId: string;
  descId: string;
  summaryText: string;
  slices: readonly SliceEntry[];
  total: number;
  hasNegative: boolean;
  allZero: boolean;
  activeIndex: number | null;
  onActivate: (index: number | null) => void;
}) {
  const isDonut = kind === "donutChart";
  const size = 160;
  const cxPos = size / 2;
  const cyPos = size / 2;
  const outerR = 68;
  const innerR = isDonut ? 44 : 0;

  if (total <= 0 || slices.length === 0) {
    return (
      <div
        role="status"
        className="flex min-h-[120px] flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-line bg-field px-3 py-5 text-center"
      >
        <p className="text-xs font-medium text-fg-2">
          {allZero ? "All values are 0" : hasNegative ? "Requires positive values" : "No positive values to display"}
        </p>
        <p className="text-2xs text-fg-3">
          {allZero
            ? "Proportions appear once at least one value is above 0."
            : "Pie and donut charts display positive parts of a whole."}
        </p>
      </div>
    );
  }

  const activeSlice = activeIndex !== null ? slices[activeIndex] ?? null : null;

  // Compute angles starting from 12 o'clock (-π/2).
  const arcs: { slice: SliceEntry; start: number; end: number; fullCircle: boolean }[] = [];
  let cursor = -Math.PI / 2;
  for (const slice of slices) {
    const sweep = slice.share * Math.PI * 2;
    const fullCircle = slices.length === 1 || slice.share >= 0.99999;
    arcs.push({ slice, start: cursor, end: cursor + sweep, fullCircle });
    cursor += sweep;
  }

  return (
    <div className="flex items-center gap-4 @max-[380px]:flex-col @max-[380px]:items-stretch">
      <div className="mx-auto shrink-0">
        <svg
          role="img"
          aria-labelledby={titleId}
          aria-describedby={descId}
          viewBox={`0 0 ${size} ${size}`}
          className="block size-[144px] select-none @max-[380px]:mx-auto"
        >
          <title id={titleId}>{label}</title>
          <desc id={descId}>{summaryText}</desc>

          {arcs.map(({ slice, start, end, fullCircle }, i) => {
            const isActive = activeIndex === i;
            const dimmed = activeIndex !== null && !isActive;
            const rOut = isActive ? outerR + 3 : outerR;
            const pctText = `${trimDecimals(slice.share * 100, 1)}%`;

            if (fullCircle) {
              return (
                <g
                  key={slice.id}
                  data-chart-point={i}
                  onMouseEnter={() => onActivate(i)}
                  className="cursor-pointer"
                >
                  <title>{`${slice.label}: ${formatFullNumber(slice.value)} (${pctText})`}</title>
                  {isDonut ? (
                    <circle
                      cx={cxPos}
                      cy={cyPos}
                      r={(rOut + innerR) / 2}
                      fill="none"
                      stroke={slice.color}
                      strokeWidth={rOut - innerR}
                      strokeOpacity={dimmed ? 0.35 : 0.92}
                    />
                  ) : (
                    <circle
                      cx={cxPos}
                      cy={cyPos}
                      r={rOut}
                      fill={slice.color}
                      fillOpacity={dimmed ? 0.35 : 0.92}
                    />
                  )}
                </g>
              );
            }

            return (
              <g
                key={slice.id}
                data-chart-point={i}
                onMouseEnter={() => onActivate(i)}
                className="cursor-pointer"
              >
                <title>{`${slice.label}: ${formatFullNumber(slice.value)} (${pctText})`}</title>
                <path
                  d={describeArcSlice(cxPos, cyPos, rOut, innerR, start, end)}
                  fill={slice.color}
                  fillOpacity={dimmed ? 0.35 : isActive ? 1 : 0.9}
                  stroke="var(--c-surface)"
                  strokeWidth={1.5}
                  strokeLinejoin="round"
                />
              </g>
            );
          })}

          {isDonut && (
            <g aria-hidden="true" pointerEvents="none">
              <text
                x={cxPos}
                y={cyPos - 4}
                textAnchor="middle"
                dominantBaseline="central"
                fill="var(--c-fg)"
                fontSize="14"
                fontWeight="600"
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {activeSlice ? `${trimDecimals(activeSlice.share * 100, 1)}%` : formatCompactNumber(total)}
              </text>
              <text
                x={cxPos}
                y={cyPos + 13}
                textAnchor="middle"
                dominantBaseline="central"
                fill="var(--c-fg-3)"
                fontSize="9.5"
              >
                {activeSlice ? truncateLabel(activeSlice.label, 12) : "Total"}
              </text>
            </g>
          )}
        </svg>
      </div>

      {/* Compact legend */}
      <ul className="flex min-w-0 flex-1 flex-col gap-1" aria-label={`${label} legend`}>
        {slices.map((slice, i) => {
          const isActive = activeIndex === i;
          return (
            <li
              key={slice.id}
              onMouseEnter={() => onActivate(i)}
              className={cx(
                "flex items-center justify-between gap-2 rounded-md px-1.5 py-0.5 text-xs transition-colors",
                isActive ? "bg-hover text-fg" : "text-fg-2",
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-[2px]"
                  style={{ backgroundColor: slice.color }}
                />
                <span className="truncate">{slice.label}</span>
              </span>
              <span className="flex shrink-0 items-baseline gap-1.5 tnum">
                <span className="font-medium text-fg">{formatCompactNumber(slice.value)}</span>
                <span className="w-[38px] text-right text-2xs text-fg-3">
                  {trimDecimals(slice.share * 100, 1)}%
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
