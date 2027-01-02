import { useMemo, useState } from "react";
import { Check, ChevronDown, Copy, ExternalLink, FileText, Image as ImageIcon } from "lucide-react";
import {
  appActionId,
  detectMoneyField,
  isActionVisibleForRow,
  readCurrencyFromRecord,
  readField,
  renderConfirmText,
  stripBidiControls,
  studioImageSource,
  validateDataImageUri,
  type AppAction,
  type ComponentId,
  type StudioDetailComponent,
  type StudioDetailField,
  type StudioRow,
} from "@helm/protocol";
import { cx } from "../../../components/ui";
import {
  EMPTY_MARK,
  formatCellText,
  resolveActionArgs,
} from "./format";
import { InlineActionErrorBar, PartErrorCard, RefreshHairline, SkeletonBar, StaleDataStrip } from "./PartErrorCard";
import { CellLink, CellValueDisplay } from "./TablePart";
import type { AppPageContext } from "./types";

const TECHNICAL_DETAIL_FIELD_RE = /^(id|lat|lng|latitude|longitude|.*_id|.*_uuid|.*_key)$/i;
const IMAGE_URL_PATH_RE = /\.(?:jpe?g|png|webp|gif|avif|svg)$/i;

function safeImageUrl(value: unknown, fieldName?: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^data:image\//i.test(trimmed)) {
    const check = validateDataImageUri(trimmed);
    return check.ok ? check.uri : undefined;
  }
  const checked = studioImageSource(trimmed);
  if (!checked) return undefined;
  try {
    const parsed = new URL(checked);
    if (IMAGE_URL_PATH_RE.test(parsed.pathname)) return checked;
    if (fieldName && /(?:photo|image|avatar|picture|pic)_url$/i.test(fieldName)) return checked;
  } catch {
    return undefined;
  }
  return undefined;
}

function DetailImageOrLink({ url, label }: { url: string; label: string }) {
  const [failed, setFailed] = useState(false);
  const cleanLabel = stripBidiControls(label);
  let host = url;
  try {
    host = new URL(url).host || url;
  } catch {
    // data URI or non-standard
  }
  if (failed) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="inline-flex min-h-7 items-center gap-1.5 text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg"
      >
        <ImageIcon size={13} className="shrink-0 text-fg-3" aria-hidden />
        <span>Open {cleanLabel.toLowerCase()}</span>
        <span className="text-xs text-fg-3">({host})</span>
        <ExternalLink size={11} className="shrink-0 text-fg-3" aria-hidden />
      </a>
    );
  }
  return (
    <a href={url} target="_blank" rel="noreferrer" className="group inline-flex flex-col gap-1">
      <img
        src={url}
        alt={cleanLabel}
        loading="lazy"
        onError={() => setFailed(true)}
        className="max-h-44 max-w-full rounded-lg border border-line bg-field object-cover"
      />
    </a>
  );
}

/**
 * Record detail page part:
 * - Prominent record name + quiet status badge + record actions right at the top (sticky bottom bar on narrow screens)
 * - Never leaks raw internal DB `id` pill beside an already human-readable `titleField` (fixes UX fault #16)
 * - Fields organized into clean visual groups (2-column responsive layout, hairline borders, copyable mono fields)
 * - Skeleton only on first load; kept data stays visible and slightly dimmed during refresh
 */

export function DetailPart({
  ctx,
  componentId,
  component: detail,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: StudioDetailComponent;
}) {
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const queryId = detail.query;
  const query = queryId ? ctx.doc.queries[queryId] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;
  const source = queryId ? ctx.getSource(queryId) : undefined;
  const narrow = ctx.containerWidth > 0 && ctx.containerWidth < 560;

  const record: StudioRow | undefined = source?.rows[0];
  const actions = detail.actions ?? [];
  const actionError = ctx.getAnchorError(`detail:${componentId}`);

  // Show first badge field right beside the record name so status is scannable at a glance (and omit it from the grid below so it never appears twice).
  const statusField = detail.fields.find((f) => f.format === "badge");
  const statusValue = statusField && record ? readField(record, statusField.field) : undefined;
  const shownInHeader = Boolean(statusField && statusValue !== undefined && statusValue !== null && statusValue !== "");

  // Group fields cleanly: human fields in the main card, technical IDs & coordinates collapsed under "More details".
  const { primaryGroups, technicalFields } = useMemo(() => {
    const fields = shownInHeader && statusField
      ? detail.fields.filter((f) => f !== statusField)
      : detail.fields;
    const technical: StudioDetailField[] = [];
    const human: StudioDetailField[] = [];
    for (const f of fields) {
      if (TECHNICAL_DETAIL_FIELD_RE.test(f.field)) technical.push(f);
      else human.push(f);
    }
    if (human.length === 0) {
      return { primaryGroups: [{ title: undefined as string | undefined, fields: technical }], technicalFields: [] as StudioDetailField[] };
    }
    const longFields: StudioDetailField[] = [];
    const regularFields: StudioDetailField[] = [];
    for (const f of human) {
      const val = record ? readField(record, f.field) : undefined;
      const isLong = typeof val === "string" && val.length > 90 && !safeImageUrl(val, f.field);
      if (isLong) longFields.push(f);
      else regularFields.push(f);
    }
    const groups: { title: string | undefined; fields: StudioDetailField[] }[] = [];
    if (regularFields.length > 0) groups.push({ title: undefined, fields: regularFields });
    if (longFields.length > 0) groups.push({ title: "Notes", fields: longFields });
    return { primaryGroups: groups, technicalFields: technical };
  }, [detail.fields, record, shownInHeader, statusField]);

  if (!queryId || !source) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-dashed border-line-2 px-4 py-6 text-sm text-fg-3">
        <FileText size={15} aria-hidden />
        <span>This record view isn’t connected to data yet.</span>
      </div>
    );
  }

  if (source.firstLoading) {
    return <DetailFirstSkeleton />;
  }

  if (source.error && !record) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        {...(detail.errorText ? { fallbackMessage: detail.errorText } : {})}
      />
    );
  }

  if (!record) {
    const missingParam = Boolean(
      query && query.kind === "get" && "param" in query.id &&
      (ctx.params[query.id.param] === undefined || ctx.params[query.id.param] === ""),
    );
    const emptyMessage = missingParam
      ? "Open a record to see its details."
      : ctx.offline && !source.cached
        ? "You’re offline — reconnect to load this record."
        : (detail.emptyText ?? "This record wasn’t found.");
    return (
      <div
        role="status"
        data-app-part="detail"
        data-part-id={componentId}
        className="rounded-xl border border-line bg-surface px-4 py-8 text-center text-sm text-fg-2"
      >
        {emptyMessage}
      </div>
    );
  }

  const rawTitle = detail.titleField ? readField(record, detail.titleField) : undefined;
  const titleText =
    rawTitle !== undefined && rawTitle !== null && rawTitle !== ""
      ? formatCellText(rawTitle, undefined, ctx.now)
      : (() => {
          const fallbackId = readField(record, "id");
          return fallbackId !== undefined && fallbackId !== null ? `Record #${fallbackId}` : "Record";
        })();

  const triggerAction = (act: AppAction, triggerEl: HTMLElement | null) => {
    const actionKey = appActionId({ kind: "detailAction", action: act });
    if (!actionKey) return;
    const args = resolveActionArgs(act.input, {
      params: ctx.params,
      filters: ctx.filters,
      row: record,
    });
    const confirmTitle = act.confirm?.title
      ? renderConfirmText(act.confirm.title, { count: 1, record })
      : `${act.label} — ${titleText}?`;
    const confirmMessage = act.confirm?.message
      ? renderConfirmText(act.confirm.message, { count: 1, record })
      : `This will run “${act.label}” on ${titleText}.`;
    void ctx.runAction({
      actionKey,
      label: act.label,
      targetLabel: titleText,
      anchor: `detail:${componentId}`,
      componentId,
      actionDef: act,
      args,
      row: record,
      confirmHint: {
        title: confirmTitle,
        message: confirmMessage,
        ...(act.confirm?.confirmLabel ? { confirmLabel: act.confirm.confirmLabel } : {}),
        ...(act.tone ? { tone: act.tone } : {}),
      },
      triggerEl,
    });
  };

  const handleCopy = (fieldKey: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedField(fieldKey);
      setTimeout(() => setCopiedField((cur) => (cur === fieldKey ? null : cur)), 1500);
    });
  };

  const visibleActions = actions.filter((act) => isActionVisibleForRow(act, record));

  const renderActionButtons = (fullWidth?: boolean) =>
    visibleActions.map((act, i) => (
      <button
        key={act.id ?? `${act.tool}-${i}`}
        type="button"
        data-detail-action={act.tool}
        className={cx(
          "btn h-8 px-3 text-xs",
          act.tone === "accent"
            ? "btn-primary"
            : act.tone === "danger"
              ? "btn-danger"
              : "",
          fullWidth && "flex-1",
        )}
        onClick={(e) => triggerAction(act, e.currentTarget)}
      >
        {act.label}
      </button>
    ));

  return (
    <section
      aria-label={titleText}
      data-app-part="detail"
      data-part-id={componentId}
      className="relative flex min-w-0 flex-col gap-3.5"
    >
      <RefreshHairline active={source.refreshing} />

      {source.error && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          title={titleText}
        />
      )}

      {/* Record header: Name + status badge + actions beside the name on desktop */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          <h2 className="min-w-0 truncate text-[20px] leading-[26px] font-semibold tracking-[-0.02em] text-fg selectable">
            {titleText}
          </h2>
          {statusValue !== undefined && statusValue !== null && statusValue !== "" && (
            <CellValueDisplay value={statusValue} format="badge" now={ctx.now} />
          )}
        </div>
        {!narrow && visibleActions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2" data-detail-actions="top">
            {renderActionButtons()}
          </div>
        )}
      </header>

      {/* Inline action error right where the user clicked */}
      {actionError && !narrow && (
        <InlineActionErrorBar
          ctx={ctx}
          error={actionError}
          onDismiss={() => ctx.clearAnchorError(actionError.anchor)}
        />
      )}

      {/* Grouped fields */}
      <div
        className={cx(
          "flex flex-col gap-3 transition-opacity duration-150",
          source.refreshing && "opacity-60",
        )}
      >
        {(() => {
          const rowCurrency = readCurrencyFromRecord(record) ?? source.currency;
          const renderFieldRows = (fields: StudioDetailField[], singleCol: boolean) => (
            <dl
              className={cx(
                "grid text-[13px]",
                narrow || singleCol
                  ? "grid-cols-1"
                  : "grid-cols-1 md:grid-cols-2",
              )}
            >
              {fields.map((field, fIdx) => {
                const value = readField(record, field.field);
                const fieldKey = field.id ?? `${field.field}-${fIdx}`;
                const imgUrl = !field.link ? safeImageUrl(value, field.field) : undefined;
                const money = detectMoneyField(field.field, field.label, rowCurrency, {
                  ...(field.currency ? { columnCurrency: field.currency } : {}),
                });
                const numberStyle = money.isMoney
                  ? {
                      fractionDigits: money.fractionDigits,
                      ...(money.currency ? { currency: money.currency } : {}),
                      ...(money.isCents ? { isCents: true, minorDivisor: money.minorDivisor } : {}),
                    }
                  : undefined;
                const formatted = formatCellText(value, field.format ?? (money.isMoney ? "number" : undefined), ctx.now, numberStyle);
                const copyable = field.format === "mono" && formatted !== EMPTY_MARK;
                const isNumeric = field.format === "number" || typeof value === "number";
                const displayLabel = imgUrl
                  ? field.label.replace(/\s+url$/i, "")
                  : money.isCents
                    ? field.label.replace(/\s+(cents|paise|paisa|pence|fils)$/i, "")
                    : field.label;

                return (
                  <div
                    key={fieldKey}
                    className="flex min-w-0 flex-col gap-0.5 border-b border-line px-3.5 py-2.5 last:border-b-0 md:odd:border-r md:odd:border-line"
                  >
                    <dt className="text-[11px] font-medium text-fg-3">
                      {displayLabel}
                    </dt>
                    <dd className="flex min-w-0 items-center gap-1.5 text-fg selectable">
                      <div className="min-w-0 flex-1 break-words">
                        {imgUrl ? (
                          <DetailImageOrLink url={imgUrl} label={displayLabel} />
                        ) : field.link && value !== undefined && value !== null && value !== "" ? (
                          <CellLink
                            ctx={ctx}
                            link={field.link}
                            value={value}
                            {...(field.format ? { format: field.format } : {})}
                            row={record}
                          />
                        ) : (
                          <CellValueDisplay
                            value={value}
                            {...(field.format ? { format: field.format } : money.isMoney ? { format: "number" as const } : {})}
                            {...(numberStyle ? { numberStyle } : {})}
                            now={ctx.now}
                            compact
                            numeric={isNumeric}
                            multiline
                          />
                        )}
                      </div>
                      {copyable && (
                        <button
                          type="button"
                          className="icon-btn size-7 shrink-0"
                          aria-label={`Copy ${displayLabel}`}
                          title="Copy"
                          onClick={() => handleCopy(fieldKey, formatted)}
                        >
                          {copiedField === fieldKey ? (
                            <Check size={12} className="text-ok" />
                          ) : (
                            <Copy size={12} />
                          )}
                        </button>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          );

          return (
            <>
              {primaryGroups.map((group, gIdx) => (
                <div key={group.title ?? gIdx} className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
                  {group.title && (
                    <div className="border-b border-line bg-field px-3.5 py-2 text-[11px] font-semibold tracking-[0.04em] text-fg-3 uppercase">
                      {group.title}
                    </div>
                  )}
                  {renderFieldRows(group.fields, group.title === "Notes")}
                </div>
              ))}
              {technicalFields.length > 0 && (
                <details className="group overflow-hidden rounded-xl border border-line bg-surface shadow-card" data-detail-more>
                  <summary className="flex min-h-7 cursor-pointer list-none items-center justify-between gap-2 bg-field px-3.5 py-2 text-[11px] font-semibold tracking-[0.04em] text-fg-3 uppercase hover:text-fg-2">
                    <span>More details ({technicalFields.length})</span>
                    <ChevronDown size={13} className="transition-transform group-open:rotate-180" aria-hidden />
                  </summary>
                  <div className="border-t border-line">
                    {renderFieldRows(technicalFields, false)}
                  </div>
                </details>
              )}
            </>
          );
        })()}
      </div>

      {/* Narrow (420px): actions pinned cleanly at the foot of the screen */}
      {narrow && visibleActions.length > 0 && (
        <div
          data-detail-actions="foot"
          className="sticky bottom-2 z-20 flex flex-col gap-2"
        >
          {actionError && (
            <InlineActionErrorBar
              ctx={ctx}
              error={actionError}
              onDismiss={() => ctx.clearAnchorError(actionError.anchor)}
            />
          )}
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line-2 bg-raised/95 p-2.5 shadow-pop backdrop-blur-md">
            {renderActionButtons(visibleActions.length <= 2)}
          </div>
        </div>
      )}
    </section>
  );
}

function DetailFirstSkeleton() {
  return (
    <div className="flex flex-col gap-3.5" aria-busy="true" aria-label="Loading record" data-detail-skeleton>
      <div className="flex items-center gap-3">
        <SkeletonBar w={200} h={20} />
        <SkeletonBar w={76} h={20} className="rounded-full" />
      </div>
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-line bg-surface p-4 md:grid-cols-2">
        {[120, 150, 96, 170, 110, 140].map((w, i) => (
          <div key={i} className="flex flex-col gap-1.5">
            <SkeletonBar w={64} h={7} />
            <SkeletonBar w={w} h={10} />
          </div>
        ))}
      </div>
    </div>
  );
}
