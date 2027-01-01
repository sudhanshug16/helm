import { useState, type ReactNode } from "react";
import {
  AlertCircle,
  Check,
  Clock,
  Flag,
  KeyRound,
  Lock,
  Plug,
  RefreshCw,
  Sparkles,
  TriangleAlert,
  WifiOff,
  Wrench,
  X,
} from "lucide-react";
import {
  looksTechnicalError,
  toPlainError,
  type AppConnectionMatch,
  type AppSourceErrorKind,
  type ComponentId,
} from "@helm/protocol";
import { cx, Spinner } from "../../../components/ui";
import { cleanPlainError, formatClockTime } from "./format";
import type { AppPageContext, InlineActionError, SourceView } from "./types";

/**
 * Calm, plain-English error, offline, connection-consent, and first-load skeleton components.
 * Zero developer jargon (no pod, MCP, schema, query, repository, studio, draft, publish).
 */

export function SkeletonBar({ w, h = 8, className }: { w: number | string; h?: number; className?: string }) {
  return (
    <span
      className={cx("relative block max-w-full overflow-hidden rounded bg-active", className)}
      style={{ width: w, height: h }}
      aria-hidden
    >
      <span className="absolute inset-0 animate-shimmer bg-[linear-gradient(90deg,transparent,color-mix(in_srgb,var(--c-fg)_6%,transparent),transparent)]" />
    </span>
  );
}

/** Thin 2px indeterminate progress bar pinned inside a part header/top edge during background refresh. */
export function RefreshHairline({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 z-30 h-[2px] overflow-hidden bg-info-soft"
      role="progressbar"
      aria-label="Refreshing"
      data-refresh-hairline
    >
      <div className="h-full w-1/3 animate-indeterminate rounded-full bg-info" />
    </div>
  );
}

/** Sticky top banner shown whenever the app is offline. Stays visible at any scroll position. */
export function OfflineBanner({
  fetchedAt,
  now,
  retrying,
  onRetry,
}: {
  fetchedAt?: string;
  now: number;
  retrying: boolean;
  onRetry: () => void;
}) {
  const from = formatClockTime(fetchedAt, now);
  return (
    <div
      role="status"
      aria-live="polite"
      data-offline-banner
      className="sticky top-0 z-30 flex flex-wrap items-center gap-2 border-b border-line bg-raised/95 px-4 py-2 text-xs text-fg backdrop-blur-sm"
    >
      <WifiOff size={14} className="shrink-0 text-warn" aria-hidden />
      <span className="min-w-0 flex-1 font-medium text-fg">
        You’re offline. {fetchedAt ? `This is from ${from}.` : "Showing what was saved."}
      </span>
      <button
        type="button"
        className="btn h-6 px-2.5 text-xs"
        disabled={retrying}
        onClick={onRetry}
      >
        {retrying ? <Spinner size={12} /> : <RefreshCw size={11} aria-hidden />}
        Try again
      </button>
    </div>
  );
}

/** Banner for connection slots that need sign-in, first-time consent, or disambiguation. */
export function ConnectionSlotBanner({
  match,
  onOpenConnections,
  onBindSlot,
}: {
  match: AppConnectionMatch;
  onOpenConnections?: (slot: string) => void;
  onBindSlot?: (slot: string, connectionId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState(match.candidates[0]?.id ?? "");

  if (match.state === "matched") return null;

  const approve = async (connectionId: string) => {
    if (!onBindSlot || !connectionId) return;
    setBusy(true);
    try {
      await onBindSlot(match.slot, connectionId);
    } finally {
      setBusy(false);
    }
  };

  const title =
    match.state === "needs_signin" || match.state === "missing"
      ? `Sign in to ${match.name}`
      : match.state === "ambiguous"
        ? `Choose which ${match.name} connection to use`
        : `Allow this app to read from ${match.name}`;

  const serverLabel = match.url || match.candidates[0]?.url;

  return (
    <div
      role="status"
      data-connection-banner={match.slot}
      className="flex flex-wrap items-center gap-3 rounded-xl border border-line-2 bg-surface px-4 py-3 text-sm shadow-card"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-info-soft text-info">
        {match.state === "needs_signin" || match.state === "missing" ? (
          <KeyRound size={15} aria-hidden />
        ) : (
          <Plug size={15} aria-hidden />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-medium text-fg">{title}</p>
        <p className="mt-0.5 text-xs text-fg-2">
          {match.why}
          {serverLabel ? <span className="ml-1.5 text-fg-3">({serverLabel})</span> : null}
        </p>
      </div>
      <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
        {(match.state === "needs_signin" || match.state === "missing") && onOpenConnections && (
          <button
            type="button"
            className="btn btn-primary h-7 w-full px-3 text-xs sm:w-auto"
            onClick={() => onOpenConnections(match.slot)}
          >
            Sign in to {match.name}
          </button>
        )}
        {match.state === "needs_consent" && match.candidates[0] && onBindSlot && (
          <button
            type="button"
            className="btn btn-primary h-7 px-3 text-xs"
            disabled={busy}
            onClick={() => void approve(match.candidates[0]!.id)}
          >
            {busy && <Spinner size={12} />}
            Allow {match.candidates[0].name}
          </button>
        )}
        {match.state === "ambiguous" && match.candidates.length > 0 && onBindSlot && (
          <>
            <select
              aria-label={`Choose connection for ${match.name}`}
              className="field h-7 w-auto max-w-[200px] text-xs"
              value={chosen}
              onChange={(e) => setChosen(e.target.value)}
            >
              {match.candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary h-7 px-3 text-xs"
              disabled={busy || !chosen}
              onClick={() => void approve(chosen)}
            >
              {busy && <Spinner size={12} />}
              Use connection
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function errorCopy(kind: AppSourceErrorKind, connectionName?: string): { icon: ReactNode; title: string; tone: "neutral" | "warn" | "bad" | "info" } {
  switch (kind) {
    case "not_signed_in":
      return {
        icon: <KeyRound size={15} className="shrink-0 text-info" aria-hidden />,
        title: connectionName ? `Sign in to ${connectionName} to see this` : "Sign in to see this",
        tone: "info",
      };
    case "not_allowed":
      return {
        icon: <Lock size={15} className="shrink-0 text-fg-3" aria-hidden />,
        title: "You don’t have access to this",
        tone: "neutral",
      };
    case "server_away":
      return {
        icon: <WifiOff size={15} className="shrink-0 text-warn" aria-hidden />,
        title: connectionName ? `${connectionName} isn’t answering right now` : "The service isn’t answering right now",
        tone: "warn",
      };
    case "too_slow":
      return {
        icon: <Clock size={15} className="shrink-0 text-warn" aria-hidden />,
        title: "This took too long to load",
        tone: "warn",
      };
    case "changed":
      return {
        icon: <Wrench size={15} className="shrink-0 text-warn" aria-hidden />,
        title: "Needs update",
        tone: "warn",
      };
    case "broken":
    default:
      return {
        icon: <TriangleAlert size={15} className="shrink-0 text-bad" aria-hidden />,
        title: "Couldn’t load this part",
        tone: "bad",
      };
  }
}

/**
 * Per-part error card shown in place when a part has no kept rows to fall back on.
 * Offers clear plain-English recovery: Sign in, Try again, Fix with Helm, and Tell the owner (company apps).
 */
export function PartErrorCard({
  ctx,
  source,
  componentId,
  connectionSlot,
  title,
  fallbackMessage,
}: {
  ctx: AppPageContext;
  source: SourceView;
  componentId: ComponentId;
  connectionSlot?: string;
  title?: string;
  fallbackMessage?: string;
}) {
  const [flagState, setFlagState] = useState<false | "sent" | "waiting" | "no_hub">(false);
  const [flagging, setFlagging] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  const err = source.error;
  if (!err) return null;

  const connMatch = connectionSlot
    ? ctx.pageResult?.connections?.find((c) => c.slot === connectionSlot)
    : undefined;
  const waitingConsent = connMatch?.state === "needs_consent" || connMatch?.state === "ambiguous";
  if (waitingConsent) {
    return (
      <div
        data-part-waiting-consent={connectionSlot}
        data-part-id={componentId}
        aria-label={title ? `${title} — waiting for access` : "Waiting for access"}
        className="min-h-[76px] rounded-xl border border-line bg-surface/40"
      />
    );
  }

  const connName = connectionSlot ? (ctx.doc.connections?.[connectionSlot]?.name ?? connectionSlot) : undefined;
  const meta = errorCopy(err.kind, connName);
  const plain = toPlainError(err.message, {
    ...(connName ? { subject: connName } : {}),
    kind: err.kind,
    ...(err.details ? { details: err.details } : {}),
    ...(err.schemaDiff ? { schemaDiff: err.schemaDiff } : {}),
    fallback: fallbackMessage ?? "Something went wrong. Try again.",
  });
  const detail = plain.message;
  const technicalDetails = plain.details;
  const visibleSchemaDiff = err.schemaDiff && !looksTechnicalError(err.schemaDiff) ? cleanPlainError(err.schemaDiff) : undefined;
  const showTellOwner = err.canTellOwner || ctx.isCompanyApp;
  const showFixWithHelm = (err.canFixWithHelm || err.kind === "changed" || err.kind === "broken") && Boolean(ctx.onAskHelmToFix);

  const handleRetry = async () => {
    setRetrying(true);
    try {
      await ctx.refresh(true);
    } finally {
      setRetrying(false);
    }
  };

  const handleTellOwner = async () => {
    if (flagState || flagging) return;
    setFlagging(true);
    try {
      const res = await ctx.onFlagIssue({
        title: `${title ?? "App part"}: ${meta.title}`,
        detail: err.schemaDiff ? `${detail}\n\nWhat changed: ${err.schemaDiff}` : detail,
        sourceId: source.queryId,
        componentId,
      });
      if (res === true) setFlagState("sent");
      else if (res) setFlagState(res);
    } finally {
      setFlagging(false);
    }
  };

  const borderClass =
    meta.tone === "bad"
      ? "border-[color-mix(in_srgb,var(--c-bad)_26%,transparent)] bg-bad-soft/60"
      : meta.tone === "info"
        ? "border-[color-mix(in_srgb,var(--c-info)_26%,transparent)] bg-info-soft/50"
        : meta.tone === "neutral"
          ? "border-line bg-surface shadow-card"
          : "border-[color-mix(in_srgb,var(--c-warn)_26%,transparent)] bg-warn-soft/50";

  return (
    <div
      role={err.kind === "broken" ? "alert" : "status"}
      data-part-error={err.kind}
      data-part-id={componentId}
      className={cx("flex flex-col gap-2.5 rounded-xl border px-4 py-3.5 text-sm", borderClass)}
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5">{meta.icon}</span>
        <div className="min-w-0 flex-1">
          <p className="font-medium text-fg">
            {title ? `${title} — ` : ""}
            {meta.title}
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-fg-2">{detail}</p>
          {visibleSchemaDiff && visibleSchemaDiff !== detail && (
            <p className="mt-1.5 rounded-md bg-surface/80 px-2.5 py-1.5 text-xs text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line)]">
              {visibleSchemaDiff}
            </p>
          )}
          {showDetails && technicalDetails && (
            <pre
              data-error-details
              className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-surface/85 px-2.5 py-1.5 font-mono text-[11px] text-fg-3 shadow-[inset_0_0_0_1px_var(--c-line)]"
            >
              {technicalDetails}
            </pre>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pl-6">
        {err.kind === "not_signed_in" && ctx.onOpenConnections && (
          <button
            type="button"
            className="btn btn-primary h-7 px-3 text-xs"
            onClick={() => ctx.onOpenConnections?.(connectionSlot)}
          >
            Sign in{connName ? ` to ${connName}` : ""}
          </button>
        )}
        {err.canRetry && err.kind !== "not_allowed" && (
          <button
            type="button"
            className="btn h-7 px-2.5 text-xs"
            disabled={retrying}
            onClick={() => void handleRetry()}
          >
            {retrying ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden />}
            Try again
          </button>
        )}
        {showFixWithHelm && (
          <button
            type="button"
            className={cx("btn h-7 px-2.5 text-xs", err.kind === "changed" && "btn-primary")}
            onClick={() =>
              ctx.onAskHelmToFix?.({
                componentId,
                queryId: source.queryId,
                message: detail,
                ...(err.schemaDiff ? { schemaDiff: err.schemaDiff } : {}),
              })
            }
          >
            <Sparkles size={12} aria-hidden />
            Ask Helm to fix it
          </button>
        )}
        {showTellOwner && (
          <button
            type="button"
            className="btn btn-ghost h-7 px-2.5 text-xs"
            disabled={flagging || Boolean(flagState)}
            onClick={() => void handleTellOwner()}
          >
            {flagState === "sent" ? (
              <Check size={12} className="text-ok" aria-hidden />
            ) : flagState === "waiting" ? (
              <Clock size={12} className="text-warn" aria-hidden />
            ) : flagState === "no_hub" ? (
              <Check size={12} className="text-fg-3" aria-hidden />
            ) : (
              <Flag size={12} aria-hidden />
            )}
            {flagState === "sent"
              ? "Sent to owner"
              : flagState === "waiting"
                ? "Waiting for Hub"
                : flagState === "no_hub"
                  ? "Saved locally"
                  : "Tell the owner"}
          </button>
        )}
        {technicalDetails && (
          <button
            type="button"
            className="btn btn-ghost h-7 px-2 text-xs text-fg-3"
            aria-expanded={showDetails}
            onClick={() => setShowDetails((v) => !v)}
          >
            {showDetails ? "Hide details" : "Details"}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Compact strip shown above kept/cached data when a refresh failed.
 * Keeps the last good answer visible and readable while offering recovery right in place.
 */
export function StaleDataStrip({
  ctx,
  source,
  componentId,
  connectionSlot,
  title,
}: {
  ctx: AppPageContext;
  source: SourceView;
  componentId: ComponentId;
  connectionSlot?: string;
  title?: string;
}) {
  const [flagState, setFlagState] = useState<false | "sent" | "waiting" | "no_hub">(false);
  const [retrying, setRetrying] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const err = source.error;
  if (!err) return null;

  const connMatch = connectionSlot
    ? ctx.pageResult?.connections?.find((c) => c.slot === connectionSlot)
    : undefined;
  if (connMatch?.state === "needs_consent" || connMatch?.state === "ambiguous") return null;

  const connName = connectionSlot ? (ctx.doc.connections?.[connectionSlot]?.name ?? connectionSlot) : undefined;
  const from = source.fetchedAt ? formatClockTime(source.fetchedAt, ctx.now) : undefined;
  const plain = toPlainError(err.message, {
    ...(connName ? { subject: connName } : {}),
    kind: err.kind,
    ...(err.details ? { details: err.details } : {}),
    ...(err.schemaDiff ? { schemaDiff: err.schemaDiff } : {}),
    fallback: err.kind === "changed" ? "Needs update" : "Couldn’t refresh",
  });
  const label = plain.message;
  const technicalDetails = plain.details;

  return (
    <div
      role="status"
      data-stale-strip={componentId}
      className="flex flex-col gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--c-warn)_28%,transparent)] bg-warn-soft/55 px-3 py-1.5 text-xs text-fg"
    >
      <div className="flex flex-wrap items-center gap-2">
        <AlertCircle size={13} className="shrink-0 text-warn" aria-hidden />
        <span className="min-w-0 flex-1 text-fg-2">
          <strong className="font-medium text-fg">{from ? `Saved from ${from}` : "Saved view"}</strong>
          {" · "}
          {label}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {err.kind === "not_signed_in" && ctx.onOpenConnections && (
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={() => ctx.onOpenConnections?.(connectionSlot)}
            >
              Sign in
            </button>
          )}
          {err.canRetry && (
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              disabled={retrying}
              onClick={async () => {
                setRetrying(true);
                try {
                  await ctx.refresh(true);
                } finally {
                  setRetrying(false);
                }
              }}
            >
              {retrying ? <Spinner size={10} /> : <RefreshCw size={10} aria-hidden />}
              Try again
            </button>
          )}
          {(err.kind === "changed" || err.canFixWithHelm) && ctx.onAskHelmToFix && (
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={() =>
                ctx.onAskHelmToFix?.({
                  componentId,
                  queryId: source.queryId,
                  message: label,
                  ...(err.schemaDiff ? { schemaDiff: err.schemaDiff } : {}),
                })
              }
            >
              <Sparkles size={10} aria-hidden />
              Ask Helm to fix it
            </button>
          )}
          {(err.canTellOwner || ctx.isCompanyApp) && (
            <button
              type="button"
              className="btn btn-ghost h-6 px-2 text-2xs"
              disabled={Boolean(flagState)}
              onClick={async () => {
                const res = await ctx.onFlagIssue({
                  title: `${title ?? "App part"}: refresh failed`,
                  detail: label,
                  sourceId: source.queryId,
                  componentId,
                });
                if (res === true) setFlagState("sent");
                else if (res) setFlagState(res);
              }}
            >
              {flagState === "sent"
                ? "Sent to owner"
                : flagState === "waiting"
                  ? "Waiting for Hub"
                  : flagState === "no_hub"
                    ? "Saved locally"
                    : "Tell the owner"}
            </button>
          )}
          {technicalDetails && (
            <button
              type="button"
              className="btn btn-ghost h-6 px-2 text-2xs text-fg-3"
              aria-expanded={showDetails}
              onClick={() => setShowDetails((v) => !v)}
            >
              {showDetails ? "Hide details" : "Details"}
            </button>
          )}
        </div>
      </div>
      {showDetails && technicalDetails && (
        <pre
          data-error-details
          className="overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-surface/85 px-2 py-1 font-mono text-[11px] text-fg-3 shadow-[inset_0_0_0_1px_var(--c-line)]"
        >
          {technicalDetails}
        </pre>
      )}
    </div>
  );
}

/**
 * Action error anchored right where the user clicked (never scrolled off-screen!).
 * Includes Try again (when safe), Refresh to check (when uncertain), Ask Helm to fix it, and Tell the owner.
 */
export function InlineActionErrorBar({
  ctx,
  error,
  onDismiss,
}: {
  ctx: AppPageContext;
  error: InlineActionError;
  onDismiss: () => void;
}) {
  const [flagState, setFlagState] = useState<false | "sent" | "waiting" | "no_hub">(false);
  const [showDetails, setShowDetails] = useState(false);
  const plain = toPlainError(error.message, {
    fallback: error.uncertain ? "Check the page before trying again." : "Something went wrong. Try again.",
  });

  return (
    <div
      role="alert"
      data-action-error={error.anchor}
      className={cx(
        "flex flex-col gap-1.5 rounded-lg border px-3 py-2 text-xs animate-rise-in",
        error.uncertain
          ? "border-[color-mix(in_srgb,var(--c-warn)_35%,transparent)] bg-warn-soft/70 text-fg"
          : "border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft/75 text-fg",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <TriangleAlert
          size={14}
          className={cx("shrink-0", error.uncertain ? "text-warn" : "text-bad")}
          aria-hidden
        />
        <span className="min-w-0 flex-1 leading-relaxed text-fg">
          {error.uncertain ? (
            <>
              <strong className="font-medium">We don’t know whether it worked.</strong>{" "}
              <span className="text-fg-2">{plain.message}</span>
            </>
          ) : (
            plain.message
          )}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {error.uncertain ? (
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={() => {
                onDismiss();
                void ctx.refresh(true);
              }}
            >
              <RefreshCw size={10} aria-hidden />
              Refresh to check
            </button>
          ) : (
            error.retry && (
              <button
                type="button"
                className="btn h-6 px-2 text-2xs"
                onClick={() => {
                  onDismiss();
                  error.retry?.();
                }}
              >
                <RefreshCw size={10} aria-hidden />
                Try again
              </button>
            )
          )}
          {ctx.onAskHelmToFix && (
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={() =>
                ctx.onAskHelmToFix?.({
                  ...(error.componentId ? { componentId: error.componentId } : {}),
                  ...(error.sourceId ? { queryId: error.sourceId } : {}),
                  message: plain.message,
                })
              }
            >
              <Sparkles size={10} aria-hidden />
              Ask Helm to fix it
            </button>
          )}
          {ctx.isCompanyApp && (
            <button
              type="button"
              className="btn btn-ghost h-6 px-2 text-2xs"
              disabled={Boolean(flagState)}
              onClick={async () => {
                const res = await ctx.onFlagIssue({
                  title: "Action failed",
                  detail: plain.message,
                  ...(error.componentId ? { componentId: error.componentId } : {}),
                  ...(error.sourceId ? { sourceId: error.sourceId } : {}),
                });
                if (res === true) setFlagState("sent");
                else if (res) setFlagState(res);
              }}
            >
              {flagState === "sent"
                ? "Sent to owner"
                : flagState === "waiting"
                  ? "Waiting for Hub"
                  : flagState === "no_hub"
                    ? "Saved locally"
                    : "Tell the owner"}
            </button>
          )}
          {plain.details && (
            <button
              type="button"
              className="btn btn-ghost h-6 px-2 text-2xs text-fg-3"
              aria-expanded={showDetails}
              onClick={() => setShowDetails((v) => !v)}
            >
              {showDetails ? "Hide details" : "Details"}
            </button>
          )}
          <button type="button" className="icon-btn size-5" aria-label="Dismiss error" onClick={onDismiss}>
            <X size={12} />
          </button>
        </div>
      </div>
      {showDetails && plain.details && (
        <pre
          data-error-details
          className="overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-surface/85 px-2 py-1 font-mono text-[11px] text-fg-3 shadow-[inset_0_0_0_1px_var(--c-line)]"
        >
          {plain.details}
        </pre>
      )}
    </div>
  );
}
