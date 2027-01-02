import { useState } from "react";
import { HelpCircle, History, RotateCcw, Sparkles, X } from "lucide-react";
import { stripBidiControls, type AppNewsBannerDto, type AppOrigin, type Conflict } from "@helm/protocol";
import { cx, Spinner } from "../../components/ui";
import { describeConflictValue, mapConflictChoice } from "./app-helpers";

export interface NewsAndConflictsProps {
  news: AppNewsBannerDto | null;
  origin?: AppOrigin | null;
  conflicts: readonly Conflict[];
  /** Shown when a recently updated app errors on first open. */
  showPostUpdateRollback?: boolean;
  onSeeNews(): void;
  onGoBackBeforeUpdate(): Promise<void>;
  onUpdateFromRollback?(): Promise<void>;
  onDismissNews(): Promise<void>;
  onResolveConflict(conflictId: string, choice: "mine" | "theirs" | "both"): Promise<void>;
}

export function NewsAndConflicts({
  news,
  origin,
  conflicts,
  showPostUpdateRollback,
  onSeeNews,
  onGoBackBeforeUpdate,
  onUpdateFromRollback,
  onDismissNews,
  onResolveConflict,
}: NewsAndConflictsProps) {
  const [busyKey, setBusyKey] = useState<string>();
  const [error, setError] = useState<string>();

  const showNews = Boolean(news && !news.dismissedAt);
  const heldBackR = origin?.heldBackFromRelease;
  const offeredR = origin?.offeredRelease;
  if (!showNews && heldBackR === undefined && conflicts.length === 0 && !showPostUpdateRollback) return null;

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    setError(undefined);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save that choice. Try again.");
    } finally {
      setBusyKey(undefined);
    }
  };

  return (
    <div className="flex flex-col gap-2" data-app-updates>
      {/* One quiet news line */}
      {showNews && news && (
        <div
          role="status"
          data-app-news-banner
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-info/25 bg-info-soft/70 px-3.5 py-2 text-xs text-fg"
        >
          <Sparkles size={13} className="shrink-0 text-info" />
          <span className="min-w-0 flex-1 leading-relaxed">{stripBidiControls(news.words)}</span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onSeeNews}
              className="inline-flex h-7 items-center rounded-md px-2 font-medium text-fg hover:bg-hover"
            >
              See
            </button>
            <span className="text-fg-3" aria-hidden>·</span>
            <button
              type="button"
              disabled={busyKey === "rollback"}
              onClick={() => void run("rollback", onGoBackBeforeUpdate)}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 font-medium text-fg hover:bg-hover disabled:opacity-50"
            >
              {busyKey === "rollback" && <Spinner size={11} />}
              Go back
            </button>
            <button
              type="button"
              aria-label="Dismiss update note"
              disabled={busyKey === "dismiss"}
              onClick={() => void run("dismiss", onDismissNews)}
              className="icon-btn size-7"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Quiet line when the person went back from a company version */}
      {heldBackR !== undefined && (
        <div
          role="status"
          data-app-held-back-banner
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-line bg-surface px-3.5 py-2 text-xs text-fg"
        >
          <History size={13} className="shrink-0 text-fg-3" />
          <span className="min-w-0 flex-1 leading-relaxed">
            You went back from version {heldBackR}.
            {offeredR && offeredR > heldBackR ? ` Version ${offeredR} is available.` : ""}
          </span>
          {onUpdateFromRollback && (
            <button
              type="button"
              disabled={busyKey === "update"}
              onClick={() => void run("update", onUpdateFromRollback)}
              className="btn h-7 px-2.5 text-xs"
            >
              {busyKey === "update" && <Spinner size={11} />}
              Update
            </button>
          )}
        </div>
      )}

      {/* One-click recovery when a merged update errors on first open */}
      {showPostUpdateRollback && !showNews && (
        <div
          role="alert"
          data-post-update-rollback
          className="flex flex-wrap items-center gap-3 rounded-xl border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-xs text-fg"
        >
          <History size={13} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1">This app was just updated and something didn't load.</span>
          <button
            type="button"
            disabled={busyKey === "rollback"}
            onClick={() => void run("rollback", onGoBackBeforeUpdate)}
            className="btn h-7 px-2.5 text-xs"
          >
            {busyKey === "rollback" ? <Spinner size={11} /> : <RotateCcw size={12} />}
            Go back to before this update
          </button>
        </div>
      )}

      {/* Question card(s) when both the person and the company changed the same thing */}
      {conflicts.length > 0 && (
        <div
          role="region"
          aria-label="Update questions"
          data-app-question-cards
          className="flex flex-col gap-3 rounded-xl border border-warn/30 bg-surface p-4 shadow-card"
        >
          <div className="flex items-center gap-2 text-xs font-medium text-fg">
            <HelpCircle size={14} className="shrink-0 text-warn" />
            <span>
              {conflicts.length === 1
                ? "One quick question about this update"
                : `${conflicts.length} quick questions about this update`}
            </span>
            <span className="ml-auto text-2xs font-normal text-fg-3">Your version stays until you choose</span>
          </div>

          {error && (
            <p role="alert" className="text-xs text-bad">
              {error}
            </p>
          )}

          <div className="flex flex-col gap-3">
            {conflicts.map((item, cIdx) => {
              const busy = busyKey?.startsWith(`q:${item.id}:`);
              const single = conflicts.length === 1;
              return (
                <div
                  key={item.id}
                  data-question-card={item.id}
                  className={cx(
                    "flex flex-col gap-2.5",
                    !single && cIdx > 0 && "border-t border-line pt-3",
                  )}
                >
                  <p className="text-sm font-medium text-fg">{item.question}</p>

                  {(item.mine !== undefined || item.theirs !== undefined) && (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="rounded-lg border border-line bg-field px-3 py-2">
                        <span className="text-2xs font-medium text-fg-3">Yours</span>
                        <p className="mt-0.5 text-xs text-fg">{describeConflictValue(item.mine)}</p>
                      </div>
                      <div className="rounded-lg border border-line bg-field px-3 py-2">
                        <span className="text-2xs font-medium text-fg-3">New from company</span>
                        <p className="mt-0.5 text-xs text-fg">{describeConflictValue(item.theirs)}</p>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    {item.options.map((opt, idx) => {
                      const key = `q:${item.id}:${opt.id}`;
                      const isThisBusy = busyKey === key;
                      const isSafePrimary = opt.id === "mine" || (!item.options.some((o) => o.id === "mine") && idx === 0);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={busy}
                          onClick={() => void run(key, () => onResolveConflict(item.id, mapConflictChoice(opt.id)))}
                          className={cx(
                            "btn h-8 px-3 text-xs",
                            isSafePrimary && "btn-primary",
                          )}
                        >
                          {isThisBusy && <Spinner size={12} className={isSafePrimary ? "text-primary-ink" : undefined} />}
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
