import { useEffect, useRef } from "react";
import { AlertTriangle, FlaskConical, RefreshCw, ShieldCheck, X } from "lucide-react";
import { detectMoneyField, formatDisplayNumber, readCurrencyFromRecord, type AppsActionResult } from "@helm/protocol";
import { cx, Spinner } from "../../../components/ui";
import { plainIdentifier } from "./format";

/**
 * Confirmation dialog shown before sending any non-read-only action.
 *
 * Contract requirements:
 * - Names the record(s) clearly ("Message Maya about order ORD-1004?").
 * - Always displays Helm's own unforgeable summary (connection, action/tool, resolved arguments)
 *   beside the app's own confirmation words.
 * - Handles Changing mode ("Trying out: nothing is sent").
 * - Handles uncertain replies ("We don't know whether it worked") without silently re-sending.
 * - Full-height sheet on narrow (420px) viewports, centered modal on desktop.
 * - Universal Escape dismissal (even if focus drifted) and focus restoration to trigger.
 */

export interface PendingConfirmation {
  title: string;
  message?: string;
  confirmLabel: string;
  /** Human label of the action (e.g. "Mark ready") rather than the raw tool slug. */
  actionLabel?: string;
  /** Human label of the target record (e.g. "LD-100001 · 117 Maple Ave") rather than raw `order_id: 1`. */
  targetLabel?: string;
  tone: "neutral" | "accent" | "danger";
  summary: NonNullable<AppsActionResult["summary"]>;
  dryRun?: boolean;
  fromCodePart?: boolean;
  busy?: boolean;
  uncertainMessage?: string;
  errorMessage?: string;
  triggerEl?: HTMLElement | null;
}

function formatSummaryArgValue(key: string, value: unknown, rowCurrency?: string): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") {
    const money = detectMoneyField(key, "", rowCurrency);
    if (money.isMoney) {
      return formatDisplayNumber(value, {
        fractionDigits: money.fractionDigits,
        ...(money.currency ? { currency: money.currency } : {}),
        ...(money.isCents ? { isCents: true, minorDivisor: money.minorDivisor } : {}),
      });
    }
    return value.toLocaleString();
  }
  if (typeof value === "string") return value.length > 180 ? `${value.slice(0, 177)}…` : value;
  if (Array.isArray(value)) {
    if (value.length === 0) return "None";
    if (value.length <= 5) return value.map((v) => formatSummaryArgValue("", v, rowCurrency)).join(", ");
    return `${value.slice(0, 4).map((v) => formatSummaryArgValue("", v, rowCurrency)).join(", ")} (+${value.length - 4} more)`;
  }
  try {
    const json = JSON.stringify(value);
    return json.length > 180 ? `${json.slice(0, 177)}…` : json;
  } catch {
    return String(value);
  }
}

export function ConfirmActionSheet({
  pending,
  narrow,
  onConfirm,
  onCancel,
  onRefreshToCheck,
}: {
  pending: PendingConfirmation;
  narrow: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onRefreshToCheck: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    previousFocus.current =
      pending.triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    // Focus primary confirm or close control cleanly on open.
    const raf = requestAnimationFrame(() => confirmRef.current?.focus({ preventScroll: true }));

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!pending.busy) onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown, true);
      previousFocus.current?.focus({ preventScroll: true });
    };
  }, [onCancel, pending.busy, pending.triggerEl]);

  const argEntries = Object.entries(pending.summary.args ?? {}).filter(([, v]) => v !== undefined);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="helm-confirm-title"
      data-confirm-sheet
      className={cx(
        "fixed inset-0 z-50 flex bg-scrim backdrop-blur-[3px] animate-fade-in",
        narrow ? "items-stretch justify-stretch p-0" : "items-center justify-center p-4",
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !pending.busy) onCancel();
      }}
    >
      <div
        className={cx(
          "flex flex-col overflow-hidden border border-line-2 bg-raised text-fg shadow-pop animate-pop-in",
          narrow ? "h-full w-full rounded-none border-0" : "max-h-[min(680px,calc(100vh-32px))] w-full max-w-[500px] rounded-xl",
        )}
      >
        {/* Header */}
        <header className="flex items-start gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 id="helm-confirm-title" className="text-[15px] font-semibold tracking-[-0.01em] text-fg">
              {pending.title}
            </h2>
            {pending.message && (() => {
              // When Helm's own summary box is shown below, omit the duplicate trailing
              // `Runs "tool" on Connection (...).` suffix so the plain sentence leads cleanly
              // and the technical tool name stays small and last inside the summary box.
              const cleaned = pending.summary
                ? pending.message.replace(/\s*Runs "[^"]+" on [^.]+(?:\([^)]*\))?\.?\s*$/, "").trim()
                : pending.message;
              return cleaned ? <p className="mt-1 text-sm leading-relaxed text-fg-2">{cleaned}</p> : null;
            })()}
          </div>
          <button
            type="button"
            className="icon-btn -mr-1.5 -mt-0.5"
            aria-label="Close"
            disabled={pending.busy}
            onClick={onCancel}
          >
            <X size={15} />
          </button>
        </header>

        {/* Body */}
        <div className="flex flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
          {pending.dryRun && (
            <div
              role="status"
              data-dry-run-notice
              className="flex items-center gap-2 rounded-lg border border-[color-mix(in_srgb,var(--c-info)_28%,transparent)] bg-info-soft/60 px-3 py-2 text-xs text-fg"
            >
              <FlaskConical size={14} className="shrink-0 text-info" aria-hidden />
              <span>
                <strong className="font-medium">Trying out: nothing is sent.</strong> You can see what would be sent without changing real data.
              </span>
            </div>
          )}

          {/* Helm's own unforgeable summary */}
          <section
            aria-label="What Helm will send"
            data-helm-action-summary
            data-unforgeable-summary
            className="rounded-xl border border-line bg-field p-3.5"
          >
            <div className="mb-2.5 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.04em] text-fg-2 uppercase">
              <ShieldCheck size={13} className="text-ok" aria-hidden />
              <span>What Helm will send</span>
              {pending.fromCodePart && (
                <span className="ml-auto rounded bg-active px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-fg-2 normal-case">
                  From custom view
                </span>
              )}
            </div>

            <p className="mb-2.5 text-xs leading-relaxed text-fg">
              <strong className="font-medium">{pending.actionLabel || pending.confirmLabel || plainIdentifier(pending.summary.tool)}</strong> via{" "}
              <strong className="font-medium">{pending.summary.connection}</strong>
            </p>

            {(pending.targetLabel || argEntries.length > 0) && (
              <dl className="grid grid-cols-[minmax(88px,120px)_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
                {pending.targetLabel && (
                  <div className="contents">
                    <dt className="truncate text-fg-3">Record</dt>
                    <dd className="min-w-0 break-words font-medium text-fg selectable">{pending.targetLabel}</dd>
                  </div>
                )}
                {argEntries
                  .filter(([key]) => !(pending.targetLabel && /^(id|record_id|order_id|item_id|customer_id)$/.test(key.toLowerCase())))
                  .map(([key, value]) => {
                    const rowCurrency = readCurrencyFromRecord(pending.summary.args);
                    const money = detectMoneyField(key, "", rowCurrency);
                    const displayKey = money.isCents ? plainIdentifier(key.replace(/_?(cents|paise|paisa|pence|fils)$/i, "")) : plainIdentifier(key);
                    return (
                      <div key={key} className="contents">
                        <dt className="truncate text-fg-3" title={key}>
                          {displayKey}
                        </dt>
                        <dd className="min-w-0 break-words text-fg selectable">{formatSummaryArgValue(key, value, rowCurrency)}</dd>
                      </div>
                    );
                  })}
              </dl>
            )}

            <p className="mt-2.5 border-t border-line pt-2 font-mono text-[11px] text-fg-3 selectable">
              {pending.summary.connection} · {pending.summary.tool}
            </p>
          </section>

          {pending.uncertainMessage && (
            <div
              role="alert"
              data-uncertain-alert
              className="flex items-start gap-2.5 rounded-lg border border-[color-mix(in_srgb,var(--c-warn)_32%,transparent)] bg-warn-soft/70 px-3.5 py-2.5 text-xs text-fg"
            >
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium">We don’t know whether it worked</p>
                <p className="mt-0.5 text-fg-2">
                  {pending.uncertainMessage} Refresh the page to check before trying again so nothing runs twice.
                </p>
              </div>
            </div>
          )}

          {pending.errorMessage && !pending.uncertainMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft/70 px-3 py-2 text-xs text-fg"
            >
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-bad" aria-hidden />
              <span className="min-w-0 flex-1">{pending.errorMessage}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <footer className="flex items-center justify-end gap-2 border-t border-line bg-surface/60 px-5 py-3">
          {pending.uncertainMessage ? (
            <>
              <button type="button" className="btn h-8 px-3" onClick={onCancel}>
                Close
              </button>
              <button
                ref={confirmRef}
                type="button"
                className="btn btn-primary h-8 px-3.5"
                onClick={onRefreshToCheck}
              >
                <RefreshCw size={13} aria-hidden />
                Refresh to check
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn h-8 px-3" disabled={pending.busy} onClick={onCancel}>
                Cancel
              </button>
              <button
                ref={confirmRef}
                type="button"
                data-confirm-submit
                className={cx(
                  "btn h-8 px-3.5",
                  pending.tone === "danger"
                    ? "border-[color-mix(in_srgb,var(--c-bad)_45%,transparent)] bg-bad-soft font-medium text-bad hover:bg-bad hover:text-white"
                    : "btn-primary",
                )}
                disabled={pending.busy}
                onClick={onConfirm}
              >
                {pending.busy && <Spinner size={13} />}
                {pending.dryRun ? "Try it (won’t send)" : pending.confirmLabel}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
