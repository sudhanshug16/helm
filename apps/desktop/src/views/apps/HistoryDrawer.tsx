import { useEffect, useState } from "react";
import { Building2, Check, History, RefreshCw, RotateCcw, Sparkles, User, X } from "lucide-react";
import type { AppDoc, AppVersionId, AppVersionSummaryDto } from "@helm/protocol";
import { cx, Spinner, useOverlayModal } from "../../components/ui";
import { diffSummaryWords, formatRelativeTime } from "./app-helpers";

export interface HistoryDrawerProps {
  appName: string;
  currentDoc: AppDoc;
  currentVersionId: AppVersionId | null;
  previewVersionId?: AppVersionId;
  previewDoc?: AppDoc;
  offline?: boolean;
  initialItems?: AppVersionSummaryDto[];
  loadHistory(): Promise<AppVersionSummaryDto[]>;
  onPreview(version: AppVersionSummaryDto): Promise<void>;
  onClearPreview(): void;
  onGoBack(version: AppVersionSummaryDto): Promise<void>;
  onClose(): void;
}

const AUTHOR_META: Record<AppVersionSummaryDto["by"], { label: string; icon: typeof User }> = {
  me: { label: "You", icon: User },
  helm: { label: "Helm", icon: Sparkles },
  company: { label: "Company update", icon: Building2 },
};

export function HistoryDrawer({
  appName,
  currentDoc,
  currentVersionId,
  previewVersionId,
  previewDoc,
  offline,
  initialItems,
  loadHistory,
  onPreview,
  onClearPreview,
  onGoBack,
  onClose,
}: HistoryDrawerProps) {
  const [items, setItems] = useState<AppVersionSummaryDto[] | undefined>(initialItems);
  const [error, setError] = useState<string>();
  const [loadingVersionId, setLoadingVersionId] = useState<AppVersionId>();
  const [restoringId, setRestoringId] = useState<AppVersionId>();
  const [actionError, setActionError] = useState<string>();
  const now = Date.now();

  useOverlayModal();

  const fetchList = () => {
    setError(undefined);
    loadHistory().then(
      (list) => setItems(list),
      (err: unknown) => setError(err instanceof Error ? err.message : "Couldn't load history."),
    );
  };

  useEffect(() => {
    if (!initialItems) fetchList();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run on mount
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const previewDiff = previewDoc ? diffSummaryWords(previewDoc, currentDoc) : undefined;

  return (
    <aside
      aria-label={`${appName} history`}
      data-history-drawer
      className="flex h-full w-full shrink-0 flex-col border-l border-line bg-rail sm:w-[340px]"
    >
      <header className="flex items-center gap-2 border-b border-line px-4 py-3">
        <History size={15} className="text-fg-3" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-fg">History</h2>
          <p className="text-2xs text-fg-3">Click any step to look at it, or go back without losing later changes.</p>
        </div>
        <button type="button" aria-label="Close history" className="icon-btn size-7" onClick={onClose}>
          <X size={14} />
        </button>
      </header>

      {actionError && (
        <div role="alert" className="border-b border-bad/25 bg-bad-soft px-4 py-2 text-xs text-bad">
          {actionError}
        </div>
      )}

      {previewVersionId && previewDiff && (
        <div className="flex flex-col gap-2 border-b border-info/25 bg-info-soft/60 px-4 py-2.5 text-xs" data-history-diff-summary>
          <p className="font-medium text-fg">Since this version</p>
          <p className="text-fg-2">{previewDiff}</p>
          <div className="flex items-center gap-2">
            <button type="button" className="btn h-7 px-2.5 text-xs" onClick={onClearPreview}>
              Back to now
            </button>
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {error ? (
          <div role="alert" className="flex flex-col items-start gap-2 rounded-xl border border-line bg-surface p-3.5 text-xs">
            <p className="text-bad">Couldn't load history: {error}</p>
            <button type="button" className="btn h-7 px-2.5 text-xs" onClick={fetchList}>
              <RefreshCw size={12} /> Try again
            </button>
          </div>
        ) : !items ? (
          <div className="flex items-center gap-2 px-2 py-6 text-xs text-fg-3" role="status">
            <Spinner size={13} /> Loading history…
          </div>
        ) : items.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs text-fg-3">No saved versions yet.</p>
        ) : (
          <ol className="flex flex-col gap-1.5">
            {items.map((ver, index) => {
              const isCurrent = ver.id === currentVersionId || (!currentVersionId && index === 0);
              const isPreviewing = ver.id === previewVersionId;
              const author = AUTHOR_META[ver.by];
              const Icon = author.icon;
              return (
                <li
                  key={ver.id}
                  data-history-version={ver.id}
                  className={cx(
                    "flex flex-col gap-2 rounded-xl border p-3 transition-colors",
                    isPreviewing
                      ? "border-info/50 bg-info-soft/40"
                      : isCurrent
                        ? "border-line-2 bg-surface"
                        : "border-line bg-surface/60 hover:border-line-2 hover:bg-surface",
                  )}
                >
                  <button
                    type="button"
                    disabled={loadingVersionId === ver.id}
                    onClick={() => {
                      if (isCurrent) {
                        onClearPreview();
                        return;
                      }
                      setLoadingVersionId(ver.id);
                      setActionError(undefined);
                      void onPreview(ver)
                        .catch((err) => setActionError(err instanceof Error ? err.message : "Couldn't open that version."))
                        .finally(() => setLoadingVersionId(undefined));
                    }}
                    className="flex flex-col items-start gap-1 text-left"
                  >
                    <div className="flex w-full items-center gap-1.5 text-2xs text-fg-3">
                      <Icon size={11} className="shrink-0" />
                      <span className="font-medium text-fg-2">{author.label}</span>
                      <span>·</span>
                      <span title={new Date(ver.at).toLocaleString()}>{formatRelativeTime(ver.at, now)}</span>
                      {isCurrent && (
                        <span className="pill pill-ok ml-auto">
                          <Check size={9} /> Now
                        </span>
                      )}
                      {loadingVersionId === ver.id && <Spinner size={11} className="ml-auto" />}
                    </div>
                    <p className="text-xs leading-snug text-fg">{ver.words || "Saved change"}</p>
                  </button>

                  {!isCurrent && (
                    <div className="flex items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        disabled={restoringId !== undefined || offline}
                        onClick={() => {
                          setRestoringId(ver.id);
                          setActionError(undefined);
                          void onGoBack(ver)
                            .then(() => onClose())
                            .catch((err) => setActionError(err instanceof Error ? err.message : "Couldn't go back to that version."))
                            .finally(() => setRestoringId(undefined));
                        }}
                        className="btn h-7 px-2.5 text-xs"
                      >
                        {restoringId === ver.id ? <Spinner size={11} /> : <RotateCcw size={11} />}
                        Go back to this
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </aside>
  );
}
