import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  Clock,
  CloudOff,
  Ellipsis,
  Flag,
  History,
  KeyRound,
  Link2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Share2,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  appSnapshotParts,
  buildMakeItLivePrompt,
  type AppConnectionMatch,
  type AppDoc,
  type AppId,
  type AppsActionResult,
  type AppsPageResult,
  type AppSummary,
  type AppVersionId,
  type AppVersionSummaryDto,
  type ComponentId,
  type HubUserRole,
  type IssueReport,
  type PageId,
  type StudioLink,
  hashAppDoc,
} from "@helm/protocol";
import { cx, Modal, openInHelm, Spinner } from "../../components/ui";
import { companyApi, type AppsApi } from "../../lib/helm-client";
import { errorText, useHelmStore } from "../../store/useHelmStore";
import { MenuButton, MenuItem } from "./MenuButton";
import type { AppChatAdapterProps } from "./AppChatAdapter";
import { AppEditor } from "./AppEditor";
import { AppPageCanvas, resolveLinkParams } from "./AppPageCanvas";
import { HistoryDrawer } from "./HistoryDrawer";
import { NewsAndConflicts } from "./NewsAndConflicts";
import { ShareSheet } from "./ShareSheet";
import { formatSnapshotStamp } from "./parts/format";
import { formatClockTime, formatRelativeTime, menuPages, plainError } from "./app-helpers";
import { effectivePageFreshness } from "./parts/format";

export interface AppShellProps {
  api: AppsApi;
  initialSummary: AppSummary;
  initialDoc: AppDoc;
  initialVersionId: AppVersionId | null;
  initialPageId?: PageId;
  initialMode?: "use" | "change";
  initialOpenShare?: boolean;
  initialOpenHistory?: boolean;
  initialPrompt?: { text: string; autoSend?: boolean; nonce: number };
  /** Seed page data (for tests & visual verification without a live runtime). */
  initialPageData?: AppsPageResult;
  offline?: boolean;
  now?: number;
  customChatSend?: AppChatAdapterProps["customSend"];
  onBack(): void;
  onDeleted(): void;
  onChanged(summary: AppSummary): void;
  onOpenOtherApp?(target: { appId?: AppId; hubAppId?: string; pageId?: PageId }): void;
}

/** Connection prompt banner when an app needs sign-in or slot binding (zero MCP jargon). */
function ConnectionBar({
  connections,
  onBind,
  onOpenSignIn,
}: {
  connections: readonly AppConnectionMatch[];
  onBind(slot: string, connectionId: string): Promise<void>;
  onOpenSignIn(): void;
}) {
  const [busySlot, setBusySlot] = useState<string>();
  const needing = connections.filter((c) => c.state !== "matched");
  if (needing.length === 0) return null;

  return (
    <div className="flex flex-col gap-2" data-connection-bar>
      {needing.map((conn) => {
        const busy = busySlot === conn.slot;
        if (conn.state === "needs_consent" && conn.candidates[0]) {
          const cand = conn.candidates[0];
          return (
            <div
              key={conn.slot}
              className="flex flex-wrap items-center gap-3 rounded-xl border border-info/30 bg-info-soft/60 px-4 py-2.5 text-xs text-fg"
            >
              <Link2 size={14} className="shrink-0 text-info" />
              <span className="min-w-0 flex-1">
                This app wants to use your <b>{cand.name}</b> connection
                {conn.why ? ` (${conn.why.replace(/\.+$/, "")})` : ""}.
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setBusySlot(conn.slot);
                  void onBind(conn.slot, cand.id).finally(() => setBusySlot(undefined));
                }}
                className="btn btn-primary h-7 px-3 text-xs"
              >
                {busy ? <Spinner size={11} className="text-primary-ink" /> : <Check size={12} />}
                Allow
              </button>
            </div>
          );
        }
        if (conn.state === "ambiguous" && conn.candidates.length > 0) {
          return (
            <div
              key={conn.slot}
              className="flex flex-wrap items-center gap-2.5 rounded-xl border border-warn/30 bg-warn-soft/60 px-4 py-2.5 text-xs text-fg"
            >
              <Link2 size={14} className="shrink-0 text-warn" />
              <span className="min-w-0 flex-1">Choose which <b>{conn.name}</b> connection to use:</span>
              <div className="flex flex-wrap gap-1.5">
                {conn.candidates.map((cand) => (
                  <button
                    key={cand.id}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setBusySlot(conn.slot);
                      void onBind(conn.slot, cand.id).finally(() => setBusySlot(undefined));
                    }}
                    className="btn h-7 px-2.5 text-xs"
                  >
                    {cand.name}
                  </button>
                ))}
              </div>
            </div>
          );
        }
        return (
          <div
            key={conn.slot}
            className="flex flex-wrap items-center gap-3 rounded-xl border border-warn/30 bg-warn-soft/60 px-4 py-2.5 text-xs text-fg"
          >
            <KeyRound size={14} className="shrink-0 text-warn" />
            <span className="min-w-0 flex-1">
              Sign in to <b>{conn.name}</b> to load this page. {conn.why}
            </span>
            <button type="button" className="btn btn-primary h-7 px-3 text-xs" onClick={onOpenSignIn}>
              Sign in to {conn.name}
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function AppShell({
  api,
  initialSummary,
  initialDoc,
  initialVersionId,
  initialPageId,
  initialMode = "use",
  initialOpenShare = false,
  initialOpenHistory = false,
  initialPrompt,
  initialPageData,
  offline: offlineProp = false,
  now: nowProp,
  customChatSend,
  onBack,
  onDeleted,
  onChanged,
  onOpenOtherApp,
}: AppShellProps) {
  const [summary, setSummary] = useState<AppSummary>(initialSummary);
  const [doc, setDoc] = useState<AppDoc>(initialDoc);
  const [headVersionId, setHeadVersionId] = useState<AppVersionId | null>(initialVersionId);
  const [pageId, setPageId] = useState<PageId>(
    initialPageId && initialDoc.pages[initialPageId] ? initialPageId : initialDoc.homePageId,
  );
  const [pageParams, setPageParams] = useState<Record<string, string | number | boolean>>({});
  const [filters, setFilters] = useState<Record<string, unknown>>({});
  const [paging, setPaging] = useState<Record<string, { page: number; sort?: { field: string; dir: "asc" | "desc" } }>>({});
  const [mode, setMode] = useState<"use" | "change">(initialMode);
  const [editorPrompt, setEditorPrompt] = useState(initialPrompt);

  const [pageData, setPageData] = useState<AppsPageResult | undefined>(initialPageData);
  const [pageLoading, setPageLoading] = useState(false);
  const [pageError, setPageError] = useState<string>();
  const [offlineState, setOfflineState] = useState(offlineProp);
  const [now, setNow] = useState(() => nowProp ?? Date.now());

  const [shareOpen, setShareOpen] = useState(initialOpenShare);
  const [shareMeta, setShareMeta] = useState<{ role?: HubUserRole | null; companyName?: string }>({});
  const callSystem = useHelmStore((s) => s.callSystem);
  useEffect(() => {
    if (!shareOpen) return;
    let active = true;
    void Promise.all([
      api.catalogue().catch(() => null),
      companyApi(callSystem).setupStatus().catch(() => null),
    ]).then(([cat, setup]) => {
      if (!active) return;
      setShareMeta({
        role: setup?.role ?? cat?.role ?? null,
        companyName: setup?.companyName,
      });
    });
    return () => { active = false; };
  }, [api, callSystem, shareOpen]);
  const [historyOpen, setHistoryOpen] = useState(initialOpenHistory);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [previewVersion, setPreviewVersion] = useState<{ version: AppVersionSummaryDto; doc: AppDoc }>();
  const [bannerMessage, setBannerMessage] = useState<string>();
  const [inRecordDetail, setInRecordDetail] = useState(false);
  const [userRole, setUserRole] = useState<HubUserRole | null | undefined>();
  const [openIssues, setOpenIssues] = useState<IssueReport[]>([]);
  const [resolvingIssueId, setResolvingIssueId] = useState<string>();

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  useEffect(() => () => { mountedRef.current = false; }, []);
  useEffect(() => { setOfflineState(offlineProp); }, [offlineProp]);
  useEffect(() => { onChangedRef.current(summary); }, [summary]);

  // Keep relative freshness timestamp ticking gently.
  useEffect(() => {
    if (nowProp !== undefined) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [nowProp]);

  // Keep pageId valid if a page was removed.
  useEffect(() => {
    if (!doc.pages[pageId]) setPageId(doc.homePageId);
  }, [doc, pageId]);

  const loadPage = useCallback(
    async (opts: { fresh?: boolean; draftDoc?: AppDoc; nextPageId?: PageId; nextFilters?: Record<string, unknown>; nextPaging?: Record<string, { page: number; sort?: { field: string; dir: "asc" | "desc" } }> } = {}) => {
      const targetPageId = opts.nextPageId ?? pageId;
      const targetDoc = opts.draftDoc ?? doc;
      const seq = ++loadSeqRef.current;
      // Don't hit the network if seeded with initialPageData and this is an unmodified first render without `fresh`.
      setPageLoading(true);
      setPageError(undefined);
      try {
        const res = await api.page({
          appId: targetDoc.id,
          pageId: targetPageId,
          ...(Object.keys(pageParams).length > 0 ? { params: pageParams } : {}),
          ...(Object.keys(opts.nextFilters ?? filters).length > 0 ? { filters: opts.nextFilters ?? filters } : {}),
          ...(Object.keys(opts.nextPaging ?? paging).length > 0 ? { paging: opts.nextPaging ?? paging } : {}),
          ...(opts.fresh ? { fresh: true } : {}),
          ...(opts.draftDoc ? { draftDoc: opts.draftDoc } : {}),
        });
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setPageData(res);
        setOfflineState(res.offline);
      } catch (err) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        const msg = plainError(err);
        if (msg.startsWith("You're offline")) {
          setOfflineState(true);
        } else if (!msg.includes("isn't turned on yet")) {
          setPageError(msg);
        }
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) setPageLoading(false);
      }
    },
    [api, doc, filters, pageId, pageParams, paging],
  );

  // Load live data on open / page change unless seeded with matching initialPageData.
  const seededOnceRef = useRef(Boolean(initialPageData));
  useEffect(() => {
    if (seededOnceRef.current) {
      seededOnceRef.current = false;
      return;
    }
    void loadPage();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload on page/param/doc revision change
  }, [doc.id, doc.revision, pageId, JSON.stringify(pageParams)]);

  // Soft refresh + cross-window sync when tab regains focus.
  useEffect(() => {
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      if (mode === "use" && hiddenAt > 0 && Date.now() - hiddenAt > 15_000) {
        void api.get(doc.id).then((latest) => {
          if (!mountedRef.current) return;
          if (hashAppDoc(latest.doc) !== hashAppDoc(doc)) {
            setSummary(latest.summary);
            setDoc(latest.doc);
            setHeadVersionId(latest.version?.id ?? latest.summary.headVersionId);
          }
          void loadPage({ fresh: true });
        }, () => {});
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [api, doc, loadPage, mode]);

  // Escape in Use mode closes overlays first, else goes back to Apps home.
  useEffect(() => {
    if (mode !== "use") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (shareOpen || historyOpen || deleteOpen) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
      if (previewVersion) {
        e.preventDefault();
        setPreviewVersion(undefined);
        return;
      }
      e.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deleteOpen, historyOpen, mode, onBack, previewVersion, shareOpen]);

  const handleNavigate = (link: StudioLink, ctx?: { row?: Record<string, unknown> }) => {
    if (link.kind === "page") {
      if (!doc.pages[link.pageId]) return;
      setPageError(undefined);
      setPageParams(resolveLinkParams(link, { row: ctx?.row, params: pageParams }));
      setFilters({});
      setPageId(link.pageId);
      return;
    }
    if (link.kind === "app") {
      onOpenOtherApp?.({ appId: link.appId, hubAppId: link.hubAppId, pageId: link.pageId });
      return;
    }
    if (link.kind === "site") {
      const site = useHelmStore.getState().webApps.find((w) => w.id === link.siteId);
      if (site) void openInHelm(site.url).catch((e) => useHelmStore.getState().notify(errorText(e)));
    }
  };

  const handleRunAction = async (
    req: {
      actionKey: string;
      componentId: ComponentId;
      label: string;
      row?: Record<string, unknown>;
      rowIds?: string[];
      args?: Record<string, unknown>;
      params?: Record<string, unknown>;
      confirmed?: boolean;
      shownConnectionName?: string;
      requestId: string;
    },
    opts: { dryRun?: boolean; draftDoc?: AppDoc } = {},
  ): Promise<AppsActionResult> => {
    const mergedParams = req.params && Object.keys(req.params).length > 0
      ? req.params
      : Object.keys(pageParams).length > 0
        ? pageParams
        : undefined;
    return api.action({
      appId: doc.id,
      actionKey: req.actionKey,
      componentId: req.componentId,
      requestId: req.requestId,
      ...(req.args ? { args: req.args } : {}),
      ...(req.rowIds ? { rowIds: req.rowIds } : {}),
      ...(req.row ? { row: req.row } : {}),
      ...(mergedParams ? { params: mergedParams } : {}),
      ...(req.confirmed ? { confirmed: true } : {}),
      ...(req.shownConnectionName ? { shownConnectionName: req.shownConnectionName } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.draftDoc ? { draftDoc: opts.draftDoc } : {}),
    });
  };

  const handleGoBackBeforeUpdate = async () => {
    const history = await api.history(doc.id, 50);
    // Find the latest version right before the company update (parent of current or first non-company version before head).
    const currentIdx = history.items.findIndex((v) => v.id === headVersionId);
    const target =
      history.items.find((v, i) => i > Math.max(0, currentIdx) && v.by !== "company")
      ?? history.items[1];
    if (!target) {
      setBannerMessage("There's no earlier version to go back to.");
      return;
    }
    const restored = await api.goBack({ appId: doc.id, versionId: target.id, words: "Went back to before the update" });
    setSummary(restored.summary);
    setDoc(restored.doc);
    setHeadVersionId(restored.version.id);
    setPreviewVersion(undefined);
    setBannerMessage("Went back to your earlier version.");
  };

  const handleResolveConflict = async (conflictId: string, choice: "mine" | "theirs" | "both") => {
    const res = await api.resolveConflict({ appId: doc.id, answers: [{ conflictId, choice }] });
    setSummary(res.summary);
    setDoc(res.doc);
    setHeadVersionId(res.version.id);
    setBannerMessage("Saved your choice.");
  };

  const handleAskHelmFix = (detail: string, _componentId?: ComponentId) => {
    setEditorPrompt({ text: detail, autoSend: false, nonce: Date.now() });
    setMode("change");
  };

  // Quietly load the person's Hub role when opening ShareSheet so non-editors see approval info upfront.
  useEffect(() => {
    if (!shareOpen || userRole !== undefined) return;
    let alive = true;
    api.catalogue().then(
      (res) => { if (alive) setUserRole(res.role ?? null); },
      () => { if (alive) setUserRole(null); },
    );
    return () => { alive = false; };
  }, [api, shareOpen, userRole]);

  // Load open teammate reports for this app from Hub so the app's owner sees them right in Helm.
  useEffect(() => {
    const targetId = summary.origin?.hubAppId ?? doc.id;
    let alive = true;
    useHelmStore
      .getState()
      .callSystem("issues.list", { status: ["open"], automationId: targetId, includeHub: true, limit: 10 })
      .then(({ items }) => {
        if (alive) setOpenIssues(items);
      })
      .catch(() => { /* offline or not connected */ });
    return () => { alive = false; };
  }, [doc.id, summary.origin?.hubAppId]);

  const handleResolveIssue = async (issueId: string) => {
    setResolvingIssueId(issueId);
    try {
      await useHelmStore.getState().callSystem("issues.updateStatus", { id: issueId, status: "resolved" });
      setOpenIssues((prev) => prev.filter((i) => i.id !== issueId));
    } catch (err) {
      setBannerMessage(plainError(err));
    } finally {
      setResolvingIssueId(undefined);
    }
  };

  const handleCheckUpdates = async (force = false) => {
    try {
      const res = await api.updateCheck({ appId: doc.id, ...(force ? { force: true } : {}) });
      const latest = await api.get(doc.id);
      setSummary(latest.summary);
      setDoc(latest.doc);
      setHeadVersionId(latest.version?.id ?? latest.summary.headVersionId);
      setBannerMessage(
        res.updated.length > 0
          ? "Updated to the newest version."
          : res.conflicts.length > 0
            ? "There's a quick question about the new version above."
            : "Already up to date.",
      );
    } catch (err) {
      setBannerMessage(plainError(err));
    }
  };

  const displayDoc = previewVersion?.doc ?? doc;
  const displayPageId = displayDoc.pages[pageId] ? pageId : displayDoc.homePageId;
  const pages = useMemo(() => menuPages(displayDoc), [displayDoc]);
  const hasSourceErrors = Boolean(
    pageData && Object.values(pageData.sources).some((s) => s.status === "error"),
  );
  const showPostUpdateRollback = Boolean(
    summary.origin && summary.hasNews && (hasSourceErrors || pageError),
  );
  const isOffline = offlineState || Boolean(pageData?.offline);
  const { snapshotAt, hasMixedSnapshotParts } = useMemo(() => {
    const snaps = appSnapshotParts(displayDoc);
    if (snaps.length === 0) return { snapshotAt: undefined, hasMixedSnapshotParts: false };
    const hasLive = Object.keys(displayDoc.queries).length > 0;
    return {
      snapshotAt: hasLive ? undefined : snaps[0]!.snapshotAt,
      hasMixedSnapshotParts: hasLive,
    };
  }, [displayDoc]);
  const freshness = effectivePageFreshness(pageData, now);
  const updatedLabel = snapshotAt
    ? formatSnapshotStamp(snapshotAt)
    : freshness?.label;

  if (mode === "change") {
    return (
      <>
        <AppEditor
          api={api}
          summary={summary}
          doc={doc}
          pageId={pageId}
          pageData={pageData}
          pageLoading={pageLoading}
          offline={isOffline}
          initialPrompt={editorPrompt}
          customChatSend={customChatSend}
          onSelectPage={setPageId}
          onDocUpdated={({ summary: nextSummary, doc: nextDoc }) => {
            setSummary(nextSummary);
            setDoc(nextDoc);
            setHeadVersionId(nextSummary.headVersionId);
          }}
          onRefreshPage={(draftDoc) => void loadPage({ fresh: true, draftDoc })}
          onOpenShare={() => setShareOpen(true)}
          onOpenHistory={() => setHistoryOpen(true)}
          onDone={() => {
            setMode("use");
            setEditorPrompt(undefined);
            void loadPage({ fresh: true });
          }}
          onBack={onBack}
          filters={filters}
          onFiltersChange={(next) => {
            setFilters(next);
            void loadPage({ nextFilters: next });
          }}
          onPageChange={(qid, page, sort) => {
            const next = { ...paging, [qid]: { page, ...(sort ? { sort } : {}) } };
            setPaging(next);
            void loadPage({ nextPaging: next });
          }}
          onRunDryAction={(req, draftDoc) => handleRunAction(req, { dryRun: true, draftDoc })}
        />
        {shareOpen && (
          <ShareSheet
            summary={summary}
            doc={doc}
            userRole={shareMeta.role}
            companyName={shareMeta.companyName}
            loadPreview={api.sharePreview ? () => api.sharePreview({ appId: doc.id }).then((r) => r.preview) : undefined}
            onClose={() => setShareOpen(false)}
            onMakeLiveFirst={() => {
              setShareOpen(false);
              setEditorPrompt({ text: buildMakeItLivePrompt(doc), autoSend: false, nonce: Date.now() });
              setMode("change");
            }}
            onShare={async (input) => {
              const res = await api.share({ appId: doc.id, ...input });
              const refreshed = await api.get(doc.id).catch(() => undefined);
              if (refreshed) {
                setSummary(refreshed.summary);
                setDoc(refreshed.doc);
              }
              return res;
            }}
          />
        )}
        {historyOpen && (
          <div className="fixed inset-y-0 right-0 z-40 flex max-w-full shadow-pop">
            <HistoryDrawer
              appName={doc.name}
              currentDoc={doc}
              currentVersionId={headVersionId}
              previewVersionId={previewVersion?.version.id}
              previewDoc={previewVersion?.doc}
              offline={isOffline}
              loadHistory={async () => (await api.history(doc.id, 100)).items}
              onPreview={async (v) => {
                const loaded = await api.version(doc.id, v.id);
                setPreviewVersion(loaded);
                setMode("use");
              }}
              onClearPreview={() => setPreviewVersion(undefined)}
              onGoBack={async (v) => {
                const restored = await api.goBack({ appId: doc.id, versionId: v.id });
                setSummary(restored.summary);
                setDoc(restored.doc);
                setHeadVersionId(restored.version.id);
                setPreviewVersion(undefined);
              }}
              onClose={() => setHistoryOpen(false)}
            />
          </div>
        )}
      </>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas" data-app-shell={doc.id}>
      {/* Clean App header — always keeps Back + Name visible even at 420 px */}
      <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line bg-surface px-3 sm:px-4">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to Apps"
          className="icon-btn size-8 shrink-0"
        >
          <ChevronLeft size={16} />
        </button>

        <h1 className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em] text-fg" data-app-title>
          {doc.name}
        </h1>

        {/* Page tabs inline on wider viewports when an app has multiple pages */}
        {pages.length > 1 && (
          <nav aria-label="App pages" className="ml-2 hidden items-center gap-0.5 overflow-x-auto md:flex">
            {pages.map((p) => {
              const active = p.id === displayPageId;
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => { setPageError(undefined); setPageId(p.id); setPageParams({}); }}
                  className={cx(
                    "h-7 shrink-0 rounded-md px-2.5 text-xs font-medium transition-colors",
                    active ? "bg-active text-fg" : "text-fg-3 hover:bg-hover hover:text-fg-2",
                  )}
                >
                  {p.name}
                </button>
              );
            })}
          </nav>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {updatedLabel && !isOffline && (
            <span className={cx("hidden items-center gap-1 text-2xs sm:inline-flex", !snapshotAt && freshness?.isStale ? "text-warn" : "text-fg-3")} data-updated-stamp>
              {snapshotAt && <Clock size={11} aria-hidden />}
              {updatedLabel}
            </span>
          )}
          {snapshotAt ? (
            <button
              type="button"
              onClick={() => {
                setPreviewVersion(undefined);
                setEditorPrompt({
                  text: buildMakeItLivePrompt(displayDoc),
                  autoSend: false,
                  nonce: Date.now(),
                });
                setMode("change");
              }}
              className="btn h-8 px-2.5 text-xs"
              data-header-make-live
            >
              <Sparkles size={12} />
              Make it live
            </button>
          ) : (
            <>
              {hasMixedSnapshotParts && (
                <button
                  type="button"
                  onClick={() => {
                    setPreviewVersion(undefined);
                    setEditorPrompt({
                      text: buildMakeItLivePrompt(displayDoc),
                      autoSend: false,
                      nonce: Date.now(),
                    });
                    setMode("change");
                  }}
                  className="btn h-8 px-2.5 text-xs"
                  data-header-make-live
                >
                  <Sparkles size={12} />
                  Make it live
                </button>
              )}
              <button
                type="button"
                aria-label="Refresh"
                title={updatedLabel ? `${updatedLabel} · Refresh` : "Refresh"}
                disabled={pageLoading}
                onClick={() => void loadPage({ fresh: true })}
                className="icon-btn size-8"
              >
                {pageLoading ? <Spinner size={13} /> : <RefreshCw size={14} />}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => {
              setPreviewVersion(undefined);
              setMode("change");
            }}
            className="btn h-8 px-2.5 text-xs"
            data-change-button
          >
            <Pencil size={12} />
            Change
          </button>

          <MenuButton
            label="More app options"
            align="right"
            width={210}
            buttonClassName="icon-btn size-8"
            button={<Ellipsis size={15} />}
          >
            {(close) => (
              <>
                <MenuItem
                  icon={<Share2 size={14} />}
                  title={summary.origin ? "Share new version" : "Share with company"}
                  onClick={() => { close(); setShareOpen(true); }}
                />
                <MenuItem
                  icon={<History size={14} />}
                  title="History"
                  onClick={() => { close(); setHistoryOpen(true); }}
                />
                {summary.origin && (
                  <MenuItem
                    icon={<RefreshCw size={14} />}
                    title="Check for updates"
                    onClick={() => { close(); void handleCheckUpdates(); }}
                  />
                )}
                <MenuItem
                  icon={<Trash2 size={14} />}
                  title="Delete app"
                  tone="bad"
                  onClick={() => { close(); setDeleteOpen(true); }}
                />
              </>
            )}
          </MenuButton>
        </div>
      </header>

      {/* Narrow-screen page switcher when multiple pages exist */}
      {pages.length > 1 && (
        <nav aria-label="App pages" className="flex items-center gap-1 overflow-x-auto border-b border-line bg-surface/60 px-3 py-1.5 md:hidden">
          {pages.map((p) => {
            const active = p.id === displayPageId;
            return (
              <button
                key={p.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => { setPageError(undefined); setPageId(p.id); setPageParams({}); }}
                className={cx(
                  "h-7 shrink-0 rounded-md px-2.5 text-xs font-medium",
                  active ? "bg-active text-fg" : "text-fg-3",
                )}
              >
                {p.name}
              </button>
            );
          })}
        </nav>
      )}

      {/* Sticky offline bar — stays visible regardless of scroll position */}
      {isOffline && (
        <div
          role="status"
          data-app-offline-bar
          className="flex shrink-0 items-center gap-2 border-b border-warn/30 bg-warn-soft px-4 py-2 text-xs text-fg"
        >
          <CloudOff size={13} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1">
            You're offline.
            {pageData?.fetchedAt ? ` This is from ${formatClockTime(pageData.fetchedAt)}.` : " Showing what was last loaded."}
          </span>
          <button type="button" className="btn h-6 px-2.5 text-2xs" onClick={() => void loadPage({ fresh: true })}>
            Try again
          </button>
        </div>
      )}

      {/* History preview bar */}
      {previewVersion && (
        <div
          role="status"
          data-history-preview-bar
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-info/30 bg-info-soft px-4 py-2 text-xs text-fg"
        >
          <History size={13} className="shrink-0 text-info" />
          <span className="min-w-0 flex-1">
            Looking at an older version ({formatRelativeTime(previewVersion.version.at, now)}): {previewVersion.version.words}
          </span>
          <button
            type="button"
            className="btn btn-primary h-7 px-2.5 text-xs"
            onClick={async () => {
              const restored = await api.goBack({ appId: doc.id, versionId: previewVersion.version.id });
              setSummary(restored.summary);
              setDoc(restored.doc);
              setHeadVersionId(restored.version.id);
              setPreviewVersion(undefined);
              setHistoryOpen(false);
              setBannerMessage("Went back to that version.");
            }}
          >
            <RotateCcw size={12} /> Go back to this
          </button>
          <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setPreviewVersion(undefined)}>
            Back to now
          </button>
        </div>
      )}

      {/* Body + optional History side drawer */}
      <div className="flex min-h-0 flex-1">
        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
          <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-4">
            {bannerMessage && (
              <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-3.5 py-2 text-xs text-fg-2">
                <span>{bannerMessage}</span>
                <button type="button" className="text-fg-3 hover:text-fg" onClick={() => setBannerMessage(undefined)}>
                  Dismiss
                </button>
              </div>
            )}

            {pageError && (
              <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-bad/25 bg-bad-soft px-4 py-3 text-xs text-fg">
                <span className="min-w-0 flex-1">{pageError}</span>
                <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => void loadPage({ fresh: true })}>
                  Try again
                </button>
              </div>
            )}

            {!previewVersion && !inRecordDetail && openIssues.length > 0 && (
              <div
                role="region"
                aria-label="Reported issues"
                data-app-open-issues
                className="flex flex-col gap-2 rounded-xl border border-warn/30 bg-warn-soft/50 px-3.5 py-2.5 text-xs text-fg"
              >
                {openIssues.map((iss) => (
                  <div key={iss.id} className="flex flex-wrap items-center gap-2">
                    <Flag size={13} className="shrink-0 text-warn" aria-hidden />
                    <span className="min-w-0 flex-1 leading-snug">
                      <strong className="font-medium">{iss.userName ? `${iss.userName} reported:` : "Reported issue:"}</strong>{" "}
                      {iss.title}
                      {iss.description ? <span className="text-fg-2"> — {iss.description.split("\n").slice(-1)[0]}</span> : null}
                    </span>
                    <button
                      type="button"
                      className="btn h-7 px-2.5 text-xs"
                      onClick={() => handleAskHelmFix(`Fix reported issue: ${iss.title}${iss.description ? `\n${iss.description}` : ""}`)}
                    >
                      Fix with Helm
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost h-7 px-2.5 text-xs"
                      disabled={resolvingIssueId === iss.id}
                      onClick={() => void handleResolveIssue(iss.id)}
                    >
                      {resolvingIssueId === iss.id ? <Spinner size={10} /> : <Check size={11} />}
                      Resolve
                    </button>
                  </div>
                ))}
              </div>
            )}

            {!previewVersion && !inRecordDetail && (
              <NewsAndConflicts
                news={summary.news}
                origin={summary.origin}
                conflicts={summary.conflicts}
                showPostUpdateRollback={showPostUpdateRollback}
                onSeeNews={() => setHistoryOpen(true)}
                onGoBackBeforeUpdate={handleGoBackBeforeUpdate}
                onUpdateFromRollback={() => handleCheckUpdates(true)}
                onDismissNews={async () => {
                  const res = await api.dismissNews(doc.id);
                  setSummary(res.summary);
                }}
                onResolveConflict={handleResolveConflict}
              />
            )}

            {pageData?.connections && (
              <ConnectionBar
                connections={pageData.connections}
                onBind={async (slot, connectionId) => {
                  await api.bindSlot({ appId: doc.id, slot, connectionId });
                  void loadPage({ fresh: true });
                }}
                onOpenSignIn={() => useHelmStore.getState().openSettings("integrations")}
              />
            )}

            <AppPageCanvas
              doc={displayDoc}
              pageId={displayPageId}
              pageParams={pageParams}
              pageData={pageData}
              suppressPageError={Boolean(pageError)}
              api={api}
              origin={summary.origin}
              loading={pageLoading}
              offline={isOffline}
              readOnlyPreview={Boolean(previewVersion)}
              fromCompany={Boolean(summary.origin)}
              shellShowsSnapshotBanner={Boolean(snapshotAt)}
              now={now}
              onNavigate={handleNavigate}
              onRefresh={() => void loadPage({ fresh: true })}
              filters={filters}
              onFiltersChange={(next) => {
                setFilters(next);
                void loadPage({ nextFilters: next });
              }}
              onPageChange={(qid, page, sort) => {
                const next = { ...paging, [qid]: { page, ...(sort ? { sort } : {}) } };
                setPaging(next);
                void loadPage({ nextPaging: next });
              }}
              onRunAction={(req) => handleRunAction(req)}
              onAskHelmFix={handleAskHelmFix}
              onOpenConnections={() => useHelmStore.getState().openSettings("integrations")}
              onOpenOtherApp={onOpenOtherApp}
              onRecordDetailChange={setInRecordDetail}
            />
          </div>
        </main>

        {historyOpen && (
          <HistoryDrawer
            appName={doc.name}
            currentDoc={doc}
            currentVersionId={headVersionId}
            previewVersionId={previewVersion?.version.id}
            previewDoc={previewVersion?.doc}
            offline={isOffline}
            loadHistory={async () => (await api.history(doc.id, 100)).items}
            onPreview={async (v) => {
              const loaded = await api.version(doc.id, v.id);
              setPreviewVersion(loaded);
            }}
            onClearPreview={() => setPreviewVersion(undefined)}
            onGoBack={async (v) => {
              const restored = await api.goBack({ appId: doc.id, versionId: v.id });
              setSummary(restored.summary);
              setDoc(restored.doc);
              setHeadVersionId(restored.version.id);
              setPreviewVersion(undefined);
              setBannerMessage("Went back to that version.");
            }}
            onClose={() => {
              setHistoryOpen(false);
              setPreviewVersion(undefined);
            }}
          />
        )}
      </div>

      {shareOpen && (
        <ShareSheet
          summary={summary}
          doc={doc}
          userRole={shareMeta.role}
          companyName={shareMeta.companyName}
          loadPreview={api.sharePreview ? () => api.sharePreview({ appId: doc.id }).then((r) => r.preview) : undefined}
          onClose={() => setShareOpen(false)}
          onMakeLiveFirst={() => {
            setShareOpen(false);
            setEditorPrompt({ text: buildMakeItLivePrompt(doc), autoSend: false, nonce: Date.now() });
            setMode("change");
          }}
          onFixIssues={() => setMode("change")}
          onShare={async (input) => {
            const res = await api.share({ appId: doc.id, ...input });
            const refreshed = await api.get(doc.id).catch(() => undefined);
            if (refreshed) {
              setSummary(refreshed.summary);
              setDoc(refreshed.doc);
            }
            return res;
          }}
        />
      )}

      {deleteOpen && (
        <Modal
          title={`Delete ${doc.name}?`}
          description={
            summary.origin
              ? "This removes your copy from your devices. You can get it again from the company any time."
              : "This removes the app and its history."
          }
          onClose={() => setDeleteOpen(false)}
          width={420}
        >
          <div className="flex justify-end gap-2">
            <button type="button" className="btn" onClick={() => setDeleteOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleting}
              onClick={async () => {
                setDeleting(true);
                try {
                  await api.delete(doc.id);
                  setDeleteOpen(false);
                  onDeleted();
                } catch (err) {
                  setBannerMessage(plainError(err));
                  setDeleting(false);
                }
              }}
            >
              {deleting && <Spinner size={12} />} Delete app
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
