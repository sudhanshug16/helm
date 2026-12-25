import { useEffect, useRef, useState } from "react";
import { formatTokenCount } from "../lib/presentation";

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export interface ContextUsage {
  input: number;
  cached: number;
  output: number;
  total: number;
  limit?: number;
}

export const DEFAULT_CONTEXT_LIMIT = 200_000;

export type ContextRingTone = "info" | "warn" | "bad";

export function contextRingMetrics(usage: ContextUsage): {
  limit: number;
  rawPercent: number;
  arcPercent: number;
  percentLabel: string;
  tone: ContextRingTone;
  toneTextClass: string;
  toneBgClass: string;
} {
  const limit = usage.limit && usage.limit > 0 ? usage.limit : DEFAULT_CONTEXT_LIMIT;
  const rawPercent = Math.max(0, (usage.total / limit) * 100);
  const arcPercent = usage.total > 0 ? Math.min(100, Math.max(1, rawPercent)) : 0;
  const percentLabel = rawPercent > 0 && rawPercent < 1 ? "<1%" : `${Math.min(100, Math.round(rawPercent))}%`;
  const tone: ContextRingTone = rawPercent > 85 ? "bad" : rawPercent >= 65 ? "warn" : "info";
  const toneTextClass = tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn" : "text-info";
  const toneBgClass = tone === "bad" ? "bg-bad" : tone === "warn" ? "bg-warn" : "bg-info";
  return { limit, rawPercent, arcPercent, percentLabel, tone, toneTextClass, toneBgClass };
}

const SIZE = 20;
const STROKE = 2.2;
const RADIUS = (SIZE - STROKE) / 2 - 1.4;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * Compact 20px circular context window gauge for the composer footer.
 * Hidden until tokens > 0; clicking opens a token breakdown popover.
 */
export function ContextRingGauge({ usage }: { usage?: ContextUsage }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (!usage || usage.total <= 0) return null;

  const { limit, arcPercent, percentLabel, tone, toneTextClass, toneBgClass } = contextRingMetrics(usage);
  const dashOffset = CIRCUMFERENCE * (1 - arcPercent / 100);

  return (
    <div ref={rootRef} className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        data-context-ring
        data-context-tone={tone}
        aria-label={`Context usage: ${percentLabel} (${formatTokenCount(usage.total)} of ${formatTokenCount(limit)} tokens)`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`Context window: ${formatTokenCount(usage.total)} / ${formatTokenCount(limit)} (${percentLabel})`}
        onClick={() => setOpen((prev) => !prev)}
        className={cx("icon-btn size-8 rounded-full", toneTextClass, open && "bg-active")}
      >
        <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden className="shrink-0">
          <circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={STROKE}
            opacity={0.18}
          />
          <circle
            data-context-ring-arc
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={STROKE}
            strokeLinecap="round"
            strokeDasharray={CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
          />
        </svg>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Context window usage"
          data-context-ring-popover
          className="absolute right-0 bottom-full z-30 mb-2 w-[228px] rounded-xl border border-line-2 bg-raised p-3 shadow-pop animate-pop-in"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">Context window</span>
            <span className={cx("text-xs font-semibold tnum", toneTextClass)}>{percentLabel}</span>
          </div>

          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-field">
            <div className={cx("h-full rounded-full transition-[width] duration-200", toneBgClass)} style={{ width: `${arcPercent}%` }} />
          </div>

          <dl className="mt-2.5 flex flex-col gap-1 text-xs">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-fg-3">Input</dt>
              <dd className="font-medium text-fg tnum">{formatTokenCount(usage.input)}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-fg-3">Cached</dt>
              <dd className="font-medium text-fg tnum">{formatTokenCount(usage.cached)}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-fg-3">Output</dt>
              <dd className="font-medium text-fg tnum">{formatTokenCount(usage.output)}</dd>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2 border-t border-line pt-1.5">
              <dt className="font-medium text-fg-2">Total</dt>
              <dd className="font-semibold text-fg tnum">
                {formatTokenCount(usage.total)} / {formatTokenCount(limit)}
              </dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}
