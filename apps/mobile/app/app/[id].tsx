import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator, KeyboardAvoidingView, Linking, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter, type Href } from "expo-router";
import {
  appActionId, appSnapshotParts, buildMakeItLivePrompt, resolveLink, resolvePageParams,
  type AppDoc, type AppId, type AppSummary, type AppVersionId, type AppsActionResult, type AppsPageResult,
  type ComponentId, type ConflictResolutionAnswer, type PageId, type QueryId, type StudioLink, type StudioRow,
} from "@helm/protocol";
import { AppPageRenderer } from "../../src/components/apps/AppPageRenderer";
import { ChangeAppSheet } from "../../src/components/apps/ChangeAppSheet";
import { ConfirmActionSheet, type PendingConfirmState } from "../../src/components/apps/ConfirmActionSheet";
import { HistorySheet } from "../../src/components/apps/HistorySheet";
import { AppHeldBackBanner, AppNewsBanner, QuestionsCard } from "../../src/components/apps/NewsAndConflicts";
import {
  loadAppDocCache, loadAppPageCache, saveAppDocCache, saveAppPageCache,
} from "../../src/components/apps/offline-cache";
import { ShareAppSheet } from "../../src/components/apps/ShareAppSheet";
import {
  formatSnapshotStamp, isRealUpdateWords, newActionRequestId, shortClockTime, timeAgo,
  type ActionTrigger, type FootActionItem, type MobileAppHost, type NavEntry, type PageNavState, type RowId,
} from "../../src/components/apps/types";
import {
  Banner, Button, EmptyState, Feedback, ListRow, ModalSheet, useUi,
} from "../../src/components/ui";
import { resolveAppDraftCompany, tagAppDraftsCompany } from "../../src/lib/drafts";
import { ChevronDownIcon, ChevronLeftIcon, MoreIcon, PencilIcon, RefreshIcon } from "../../src/components/Icons";
import { errorText, useHelm, usePolled } from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";

/** Find an app page that already shows a single record for `(connection, resource)` along with its id param name. */
function findCustomRecordPage(
  doc: AppDoc,
  connection: string,
  resource: string,
): { pageId: PageId; idParamName: string } | undefined {
  for (const q of Object.values(doc.queries)) {
    if (q.kind === "get" && q.connection === connection && q.resource === resource && doc.pages[q.pageId]) {
      const page = doc.pages[q.pageId]!;
      const paramKeys = Object.keys(page.params ?? {});
      const idParamName =
        ("param" in q.id ? q.id.param : undefined) ??
        paramKeys.find((k) => /^(id|record_?id|.*_id|.*Id)$/i.test(k)) ??
        (paramKeys.length === 1 ? paramKeys[0] : undefined) ??
        "id";
      return { pageId: q.pageId, idParamName };
    }
  }
  return undefined;
}

/**
 * Unified mobile App-in-use screen (`/app/[id]`):
 * - Always keeps the App title visible in the compact header (even at 360px) with quiet refresh + Change + More.
 * - Sticky offline banner directly below the header showing last saved time and what can't be done now.
 * - News banner + Questions (conflicts) card while the app keeps working below.
 * - Renders every catalogue part, sticky record actions at the foot, auto record pages, and forms with camera photos.
 * - Changing sheet (canonical chat), History + Go back, and Share with the company.
 */
export default function AppInUseScreen() {
  const router = useRouter();
  const s = useUi();
  const c = useThemeColors();
  const params = useLocalSearchParams<{ id: string; change?: string; prompt?: string }>();
  const appId = String(params.id ?? "") as AppId;
  const { connection, pod } = useHelm();
  const online = connection.state === "online";

  const [summary, setSummary] = useState<AppSummary>();
  const [doc, setDoc] = useState<AppDoc>();
  const [appSavedAt, setAppSavedAt] = useState<string>();
  const [appError, setAppError] = useState<string>();

  const [stack, setStack] = useState<NavEntry[]>([]);
  const [pageData, setPageData] = useState<AppsPageResult>();
  const [pageSavedAt, setPageSavedAt] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState<string>();

  const [selection, setSelection] = useState<Record<string, RowId[]>>({});
  const [footActions, setFootActions] = useState<FootActionItem[]>([]);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [refreshing, setRefreshing] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // Active modals / sheets
  const [moreOpen, setMoreOpen] = useState(false);
  const [pagesMenuOpen, setPagesMenuOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [changeOpen, setChangeOpen] = useState(params.change === "1");
  const [changeFocus, setChangeFocus] = useState<{ componentId?: ComponentId; label?: string }>();
  const [changePrompt, setChangePrompt] = useState<string | undefined>(
    typeof params.prompt === "string" && params.prompt.trim() ? params.prompt.trim() : undefined,
  );
  const [promotingAuto, setPromotingAuto] = useState(false);

  // Action confirmation state (never silently retries uncertain writes)
  const [pendingAction, setPendingAction] = useState<{
    trigger: ActionTrigger;
    confirm: PendingConfirmState;
  }>();
  const [acting, setActing] = useState(false);

  const reqTicket = useRef(0);
  const entry = stack[stack.length - 1];
  const activeDoc = entry?.auto?.doc ?? doc;

  usePolled(() => timeAgo(pageData?.fetchedAt ?? pageSavedAt ?? appSavedAt));

  // Hydrate cached app doc immediately so offline works on cold open.
  useEffect(() => {
    if (!connection.url || !appId) return;
    let active = true;
    void loadAppDocCache(connection.url, appId).then((cached) => {
      if (!active || !cached) return;
      setSummary((cur) => cur ?? cached.data.summary);
      setDoc((cur) => cur ?? cached.data.doc);
      setAppSavedAt((cur) => cur ?? cached.savedAt);
      setStack((cur) =>
        cur.length > 0 ? cur : [{ pageId: cached.data.doc.homePageId, params: {}, state: {} }],
      );
    });
    return () => { active = false; };
  }, [appId, connection.url]);

  const loadApp = useCallback(async () => {
    if (pod.getSnapshot().state !== "online" || !appId) return;
    try {
      const next = await pod.appsApi().get(appId);
      setSummary(next.summary);
      setDoc(next.doc);
      setAppError(undefined);
      const url = pod.getSnapshot().url;
      if (url) {
        const saved = await saveAppDocCache(url, appId, { summary: next.summary, doc: next.doc });
        setAppSavedAt(saved.savedAt);
      }
      setStack((cur) => {
        if (cur.length > 0 && cur.every((item) => item.auto || Boolean(next.doc.pages[item.pageId]))) {
          return cur;
        }
        return [{ pageId: next.doc.homePageId, params: {}, state: {} }];
      });
    } catch (cause) {
      setAppError(errorText(cause));
    }
  }, [appId, pod]);

  useEffect(() => {
    if (online) void loadApp();
  }, [connection.revision, loadApp, online]);

  const entryKey = entry ? JSON.stringify({ p: entry.pageId, a: entry.params, s: entry.state, auto: entry.auto?.recordId }) : "";

  // Hydrate cached page data whenever page/params change.
  useEffect(() => {
    if (!connection.url || !appId || !entry || entry.auto) return;
    let active = true;
    const pKey = JSON.stringify(entry.params);
    void loadAppPageCache(connection.url, appId, entry.pageId, pKey).then((cached) => {
      if (!active || !cached) return;
      setPageData((cur) => (cur && cur.pageId === entry.pageId ? cur : cached.data));
      setPageSavedAt(cached.savedAt);
    });
    return () => { active = false; };
  }, [appId, connection.url, entry]);

  // Fetch live page data whenever online & entry/doc/reloadTick changes.
  useEffect(() => {
    if (!doc || !entry || !online) return;
    if (entry.auto) {
      if (reloadTick === 0) return; // auto pages already loaded on initial open; refresh on reloadTick
      const ticket = ++reqTicket.current;
      setLoading(true);
      setPageError(undefined);
      pod
        .appsApi()
        .autoPage({
          connection: entry.auto.connection,
          resource: entry.auto.resource,
          kind: entry.auto.kind,
          recordId: entry.auto.recordId,
        })
        .then((res) => {
          if (ticket !== reqTicket.current) return;
          setPageData({
            appId,
            pageId: res.pageId,
            docHash: "auto",
            fetchedAt: new Date().toISOString(),
            offline: false,
            sources: res.sources,
            connections: res.connections,
            warnings: [],
          });
        })
        .catch((cause: unknown) => {
          if (ticket === reqTicket.current) setPageError(errorText(cause));
        })
        .finally(() => {
          if (ticket === reqTicket.current) setLoading(false);
        });
      return;
    }
    const ticket = ++reqTicket.current;
    setLoading(true);
    setPageError(undefined);

    const paging: Record<string, { page: number; sort?: { field: string; dir: "asc" | "desc" } }> = {};
    for (const [qid, p] of Object.entries(entry.state.pages ?? {})) {
      paging[qid] = { page: p, ...(entry.state.sorts?.[qid as QueryId] ? { sort: entry.state.sorts[qid as QueryId] } : {}) };
    }
    for (const [qid, sort] of Object.entries(entry.state.sorts ?? {})) {
      if (!paging[qid]) paging[qid] = { page: 1, sort };
    }

    const flatFilters: Record<string, unknown> = {};
    for (const [cid, values] of Object.entries(entry.state.inputs ?? {})) {
      flatFilters[cid] = values;
      for (const [k, v] of Object.entries(values)) flatFilters[k] = v;
    }

    const navParams: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(entry.params)) {
      if (v !== null) navParams[k] = v;
    }

    pod
      .appsApi()
      .page({
        appId,
        pageId: entry.pageId,
        ...(Object.keys(navParams).length ? { params: navParams } : {}),
        ...(Object.keys(flatFilters).length ? { filters: flatFilters } : {}),
        ...(Object.keys(paging).length ? { paging } : {}),
        fresh: reloadTick > 0,
      })
      .then(async (result) => {
        if (ticket !== reqTicket.current) return;
        setPageData(result);
        setPageSavedAt(result.fetchedAt);
        const url = pod.getSnapshot().url;
        if (url) await saveAppPageCache(url, appId, entry.pageId, JSON.stringify(entry.params), result);
      })
      .catch((cause: unknown) => {
        if (ticket === reqTicket.current) setPageError(errorText(cause));
      })
      .finally(() => {
        if (ticket === reqTicket.current) setLoading(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appId, doc?.revision, entryKey, online, reloadTick]);

  // Clear selections & foot actions when navigating to a different page.
  useEffect(() => {
    setSelection({});
    setFootActions([]);
  }, [entry?.pageId, entry?.auto?.recordId]);

  const updateState = useCallback((change: (state: PageNavState) => PageNavState) => {
    setStack((cur) =>
      cur.map((item, idx) => (idx === cur.length - 1 ? { ...item, state: change(item.state) } : item)),
    );
  }, []);

  /* ---------------------------------------------------------------------- */
  /* Action execution (with confirm sheet & no silent retries)              */
  /* ---------------------------------------------------------------------- */

  const handleActionOutcome = useCallback(
    (trigger: ActionTrigger, res: AppsActionResult, requestId: string) => {
      if (res.status === "needs_confirm") {
        setPendingAction({
          trigger,
          confirm: {
            requestId,
            label: trigger.label,
            tone: trigger.tone,
            targetLabel: trigger.targetLabel,
            confirm: res.confirm ?? trigger.confirm,
            summary: res.summary,
            status: "confirm",
          },
        });
        return;
      }

      if (res.status === "uncertain") {
        trigger.onError?.(res);
        setPendingAction({
          trigger,
          confirm: {
            requestId,
            label: trigger.label,
            tone: trigger.tone,
            targetLabel: trigger.targetLabel,
            summary: res.summary,
            status: "uncertain",
            error: res.message,
          },
        });
        return;
      }

      if (res.status === "error" || !res.ok) {
        trigger.onError?.(res);
        if (res.fieldErrors && trigger.onFieldErrors) {
          trigger.onFieldErrors(res.fieldErrors);
          setPendingAction(undefined);
        } else {
          setPendingAction((cur) =>
            cur
              ? { ...cur, confirm: { ...cur.confirm, error: res.message ?? "Action couldn't be completed." } }
              : undefined,
          );
          if (!pendingAction) {
            setFeedback({ text: res.message ?? "Action couldn't be completed.", error: true });
          }
        }
        return;
      }

      // Done or dry_run
      setPendingAction(undefined);
      setFeedback({ text: res.message ?? `${trigger.label} done.` });
      trigger.onDone?.(res);
      if (res.refresh) setReloadTick((n) => n + 1);
      if (res.goTo && activeDoc) {
        const resolved = resolveLink(activeDoc, res.goTo, { params: {}, row: trigger.row });
        if (resolved.kind === "page" && resolved.appId === activeDoc.id && resolved.pageId) {
          setStack((cur) => [...cur, { pageId: resolved.pageId!, params: resolved.params, state: {} }]);
        }
      }
    },
    [activeDoc, pendingAction],
  );

  const invokeAction = useCallback(
    async (trigger: ActionTrigger, requestId: string, confirmed: boolean) => {
      if (!online) {
        setFeedback({ text: "You're offline. Actions can't be run right now — nothing was sent.", error: true });
        return;
      }
      setActing(true);
      setFeedback(undefined);
      try {
        const res = await pod.appsApi().action({
          appId,
          actionKey: trigger.actionKey,
          componentId: trigger.componentId,
          actionId: trigger.actionId,
          requestId,
          args: trigger.args,
          rowIds: trigger.rowIds,
          row: trigger.row,
          params: entry?.params,
          confirmed,
          ...(trigger.shownConnectionName ? { shownConnectionName: trigger.shownConnectionName } : {}),
        });
        handleActionOutcome(trigger, res, requestId);
      } catch (cause) {
        const msg = errorText(cause);
        if (confirmed) {
          trigger.onError?.({ ok: false, status: "uncertain", requestId, message: msg });
          // Network or timeout AFTER confirming: never silently retry!
          setPendingAction({
            trigger,
            confirm: {
              requestId,
              label: trigger.label,
              tone: trigger.tone,
              targetLabel: trigger.targetLabel,
              status: "uncertain",
              error: msg,
            },
          });
        } else {
          trigger.onError?.({ ok: false, status: "error", requestId, message: msg });
          setFeedback({ text: msg, error: true });
        }
      } finally {
        setActing(false);
      }
    },
    [appId, entry?.params, handleActionOutcome, online, pod],
  );

  const runAction = useCallback(
    (trigger: ActionTrigger) => {
      if (!online) {
        setFeedback({ text: "You're offline. Actions can't be run right now — nothing was sent.", error: true });
        return;
      }
      const requestId = newActionRequestId();
      void invokeAction(trigger, requestId, false);
    },
    [invokeAction, online],
  );

  /* ---------------------------------------------------------------------- */
  /* Link following & automatic free record pages                           */
  /* ---------------------------------------------------------------------- */

  const openAutoRecordPage = useCallback(
    async (connectionSlot: string, resource: string, recordId: string) => {
      if (!online) {
        setFeedback({ text: "You're offline. That record page needs your computer online.", error: true });
        return;
      }
      setLoading(true);
      setPageError(undefined);
      try {
        const res = await pod.appsApi().autoPage({
          connection: connectionSlot,
          resource,
          kind: "detail",
          recordId,
        });
        setStack((cur) => [
          ...cur,
          {
            pageId: res.pageId,
            params: { id: recordId },
            state: {},
            auto: { connection: connectionSlot, resource, kind: "detail", recordId, doc: res.doc },
          },
        ]);
        setPageData({
          appId,
          pageId: res.pageId,
          docHash: "auto",
          fetchedAt: new Date().toISOString(),
          offline: false,
          sources: res.sources,
          connections: res.connections,
          warnings: [],
        });
      } catch (cause) {
        setFeedback({ text: errorText(cause), error: true });
      } finally {
        setLoading(false);
      }
    },
    [appId, online, pod],
  );

  const promoteAutoPage = useCallback(async () => {
    if (!entry?.auto || !online || promotingAuto) return;
    setPromotingAuto(true);
    try {
      const res = await pod.appsApi().promoteAutoPage({
        appId,
        connection: entry.auto.connection,
        resource: entry.auto.resource,
        kind: entry.auto.kind,
      });
      setSummary(res.summary);
      setDoc(res.doc);
      setStack((cur) => [
        ...cur.slice(0, -1),
        { pageId: res.pageId, params: entry.params, state: {} },
      ]);
      setChangeOpen(true);
      setFeedback({ text: "This page is now yours to change." });
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setPromotingAuto(false);
    }
  }, [appId, entry, online, pod, promotingAuto]);

  /* ---------------------------------------------------------------------- */
  /* Host passed to every part renderer                                     */
  /* ---------------------------------------------------------------------- */

  const appCompany = useMemo(
    () =>
      resolveAppDraftCompany({
        appId,
        origin: summary?.origin,
        isCompanyApp: Boolean(summary?.origin),
        connections: pageData?.connections,
      }),
    [appId, pageData?.connections, summary?.origin],
  );

  useEffect(() => {
    if (appCompany) tagAppDraftsCompany(appId, appCompany);
  }, [appCompany, appId]);

  const host = useMemo<MobileAppHost | undefined>(() => {
    if (!activeDoc || !entry) return undefined;
    const currentPageData = pageData && pageData.pageId === entry.pageId ? pageData : undefined;
    const resolvedParams = resolvePageParams(activeDoc, entry.pageId, entry.params);
    const paramValues = resolvedParams.ok ? resolvedParams.params : {};
    const resolve = (link: StudioLink, row?: StudioRow, value?: unknown) =>
      resolveLink(activeDoc, link, { params: paramValues, row, value });

    return {
      appId,
      doc: activeDoc,
      isCompanyApp: Boolean(summary?.origin),
      ...(appCompany ? { company: appCompany } : {}),
      pageData: currentPageData,
      loading,
      offline: !online || Boolean(currentPageData?.offline),
      savedAt: currentPageData?.fetchedAt ?? pageSavedAt ?? appSavedAt,
      entry,
      params: paramValues,
      inputs: (cid) => entry.state.inputs?.[cid],
      setInputs: (cid, values) =>
        updateState((state) => {
          const inputs = { ...(state.inputs ?? {}) };
          if (values) inputs[cid] = values;
          else delete inputs[cid];
          return { ...state, inputs, pages: {} };
        }),
      setPage: (query, pageNum) =>
        updateState((state) => ({ ...state, pages: { ...(state.pages ?? {}), [query]: Math.max(1, pageNum) } })),
      setSort: (query, field) =>
        updateState((state) => {
          const listQ = activeDoc.queries[query];
          const prior = state.sorts?.[query] ?? (listQ?.kind === "list" ? listQ.sort : undefined);
          const dir: "asc" | "desc" = prior?.field === field && prior.dir === "asc" ? "desc" : "asc";
          return {
            ...state,
            sorts: { ...(state.sorts ?? {}), [query]: { field, dir } },
            pages: { ...(state.pages ?? {}), [query]: 1 },
          };
        }),
      resolve,
      follow: (link, row, value) => {
        const resolved = resolve(link, row, value);
        if (resolved.kind === "page") {
          if (resolved.appId === activeDoc.id && resolved.pageId) {
            setStack((cur) => [...cur, { pageId: resolved.pageId!, params: resolved.params, state: {} }]);
          } else if (resolved.appId) {
            router.push(`/app/${resolved.appId}` as Href);
          } else if (resolved.hubAppId) {
            setFeedback({ text: `Opening shared app ${resolved.hubAppId}…` });
          }
        } else if (resolved.kind === "record") {
          const customPage = findCustomRecordPage(activeDoc, resolved.connection, resolved.resource);
          if (customPage) {
            setStack((cur) => [...cur, { pageId: customPage.pageId, params: { [customPage.idParamName]: resolved.id }, state: {} }]);
          } else {
            const boundConn = currentPageData?.connections.find((x) => x.slot === resolved.connection)?.boundConnectionId;
            void openAutoRecordPage(boundConn ?? resolved.connection, resolved.resource, String(resolved.id));
          }
        } else if (resolved.kind === "url") {
          Linking.openURL(resolved.url).catch(() => setFeedback({ text: "No app on this phone can open that link.", error: true }));
        } else if (resolved.kind === "site") {
          setFeedback({ text: "Sites open on your computer." });
        } else {
          setFeedback({ text: resolved.reason, error: true });
        }
      },
      selected: (cid) => selection[cid] ?? [],
      toggleSelected: (cid, rowId) =>
        setSelection((cur) => {
          const list = cur[cid] ?? [];
          const has = list.some((v) => String(v) === String(rowId));
          return { ...cur, [cid]: has ? list.filter((v) => String(v) !== String(rowId)) : [...list, rowId] };
        }),
      clearSelected: (cid) => setSelection((cur) => ({ ...cur, [cid]: [] })),
      runAction,
      refresh: () => setReloadTick((n) => n + 1),
      reset: () => updateState((state) => ({ ...state, inputs: {}, pages: {} })),
      retrySource: () => setReloadTick((n) => n + 1),
      fixWithHelm: ({ componentId, label, detail, prompt }) => {
        setChangeFocus({ componentId, label });
        setChangePrompt(
          prompt
            ? prompt
            : detail
              ? `Please fix the "${label ?? "broken"}" part on this page. It showed: ${detail}`
              : `Please fix the "${label ?? "broken"}" part on this page.`,
        );
        setChangeOpen(true);
      },
      tellOwner: ({ componentId, sourceId, title, detail }) => {
        if (!online) return;
        void pod
          .appsApi()
          .flagIssue({ appId, title, detail, sourceId, componentId })
          .then((res) => {
            const st = res.hubStatus ?? (res.queuedForHub ? "sent" : "no_hub");
            setFeedback({
              text:
                st === "sent"
                  ? "Sent to the app's owner."
                  : st === "waiting"
                    ? "Saved — will send to the owner when your company Hub is back."
                    : "Saved on this computer. Connect to a company Hub to reach the owner.",
            });
          })
          .catch((cause: unknown) => setFeedback({ text: errorText(cause), error: true }));
      },
      bindSlot: async (slot, connectionId) => {
        await pod.appsApi().bindSlot({ appId, slot, connectionId });
        setReloadTick((n) => n + 1);
      },
      loadRecordHistory: async (input) => (await pod.appsApi().recordHistory({ ...input, appId })).items,
      loadRecordComments: async (input) => (await pod.appsApi().recordComments({ ...input, appId })).items,
      postRecordComment: async ({ componentId, recordId, text, shownConnectionName }) => {
        const actionKey = appActionId({ kind: "recordComment", componentId });
        if (!actionKey) {
          return { ok: false, status: "error", requestId: newActionRequestId(), message: "This comment box isn't wired up anymore." };
        }
        return new Promise<AppsActionResult>((resolve) => {
          let settled = false;
          const finish = (res: AppsActionResult) => {
            if (settled) return;
            settled = true;
            resolve(res);
          };
          runAction({
            actionKey,
            label: "Add comment",
            componentId,
            args: { recordId, text },
            ...(shownConnectionName ? { shownConnectionName } : {}),
            onDone: finish,
            onError: finish,
            onCancel: () => finish({ ok: false, status: "error", requestId: newActionRequestId(), message: "" }),
          });
        });
      },
      lookupRecords: async ({ connection: conn, resource }) => {
        const auto = await pod.appsApi().autoPage({ connection: conn, resource, kind: "list" });
        const firstSource = Object.values(auto.sources)[0];
        return firstSource?.rows ?? [];
      },
      registerFootActions: setFootActions,
      pointAtPart: (cid, label) => {
        setChangeFocus({ componentId: cid, label });
        setChangeOpen(true);
      },
    };
  }, [
    activeDoc, appCompany, appId, appSavedAt, entry, loading, online, openAutoRecordPage, pageData, pageSavedAt,
    pod, router, runAction, selection, summary?.origin, updateState,
  ]);

  async function refreshAll() {
    setRefreshing(true);
    try {
      await loadApp();
      setReloadTick((n) => n + 1);
    } finally {
      setRefreshing(false);
    }
  }

  async function handleDismissNews() {
    if (!summary) return;
    setSummary({ ...summary, hasNews: false, news: summary.news ? { ...summary.news, dismissedAt: new Date().toISOString() } : null });
    if (online) {
      await pod.appsApi().dismissNews(appId).catch(() => undefined);
    }
  }

  async function handleResolveConflict(answer: ConflictResolutionAnswer) {
    const res = await pod.appsApi().resolveConflict({ appId, answers: [answer] });
    setSummary(res.summary);
    setDoc(res.doc);
    setReloadTick((n) => n + 1);
    setFeedback({ text: "Choice saved." });
  }

  async function handleGoBack(versionId: AppVersionId, words?: string) {
    const res = await pod.appsApi().goBack({ appId, versionId, words });
    setSummary(res.summary);
    setDoc(res.doc);
    setStack([{ pageId: res.doc.homePageId, params: {}, state: {} }]);
    setReloadTick((n) => n + 1);
    setFeedback({ text: "Went back to the earlier version." });
  }

  async function handleUndo() {
    const res = await pod.appsApi().undo(appId);
    setSummary(res.summary);
    setDoc(res.doc);
    setReloadTick((n) => n + 1);
    setFeedback({ text: "Undid the last change." });
  }

  async function handleCheckUpdates(force = false) {
    setMoreOpen(false);
    if (!online) {
      setFeedback({ text: "You're offline. Updates can be checked once your computer reconnects.", error: true });
      return;
    }
    try {
      const res = await pod.appsApi().updateCheck({ appId, ...(force ? { force: true } : {}) });
      await loadApp();
      if (res.updated.includes(appId)) setFeedback({ text: "Updated to the newest version." });
      else if (res.conflicts.includes(appId)) setFeedback({ text: "New update ready — answer the question at the top." });
      else setFeedback({ text: "Already up to date." });
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Render                                                                 */
  /* ---------------------------------------------------------------------- */

  const page = activeDoc && entry ? activeDoc.pages[entry.pageId] : undefined;
  const pages = doc
    ? (Object.entries(doc.pages) as [PageId, AppDoc["pages"][PageId]][]).sort(([a], [b]) =>
        a === doc.homePageId ? -1 : b === doc.homePageId ? 1 : 0,
      )
    : [];
  const navigablePages = pages.filter(([pageId, item]) => {
    const needsParams = Object.values(item.params ?? {}).some((p) => p.required !== false);
    return !needsParams || pageId === entry?.pageId;
  });
  const isRecordPage = Boolean(
    stack.length > 1
    || entry?.auto
    || (page && Object.values(page.params ?? {}).some((p) => p.required !== false)),
  );
  const { wholeAppSnapshotAt, hasMixedSnapshotParts } = useMemo(() => {
    if (!activeDoc) return { wholeAppSnapshotAt: undefined, hasMixedSnapshotParts: false };
    const snaps = appSnapshotParts(activeDoc);
    if (snaps.length === 0) return { wholeAppSnapshotAt: undefined, hasMixedSnapshotParts: false };
    const hasLive = Object.keys(activeDoc.queries).length > 0;
    return {
      wholeAppSnapshotAt: hasLive ? undefined : snaps[0]!.snapshotAt,
      hasMixedSnapshotParts: hasLive,
    };
  }, [activeDoc]);

  const isOffline = !online || Boolean(pageData?.offline);
  const lastUpdatedIso = pageData?.fetchedAt ?? pageSavedAt ?? appSavedAt;
  const appTitle = summary?.name ?? doc?.name ?? "App";
  const headerSubtitle = wholeAppSnapshotAt
    ? formatSnapshotStamp(wholeAppSnapshotAt)
    : page && navigablePages.length > 1
      ? `${page.name}${lastUpdatedIso ? ` · ${timeAgo(lastUpdatedIso)}` : ""}`
      : lastUpdatedIso
        ? `Updated ${timeAgo(lastUpdatedIso)}`
        : undefined;
  const renderHost = useMemo(
    () => (host ? { ...host, shellShowsSnapshotBanner: Boolean(wholeAppSnapshotAt) } : undefined),
    [host, wholeAppSnapshotAt],
  );

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      {/* Compact header: NEVER hides or clips the app title even at 360–390px */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 6,
          paddingVertical: 6,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: c.line,
          backgroundColor: c.bg,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          hitSlop={6}
          onPress={() => {
            if (stack.length > 1) setStack((cur) => cur.slice(0, -1));
            else if (router.canGoBack()) router.back();
            else router.replace("/apps" as Href);
          }}
          style={({ pressed }) => ({
            minWidth: 44,
            minHeight: 44,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <ChevronLeftIcon size={18} color={c.text} />
        </Pressable>

        {doc && navigablePages.length > 1 && !entry?.auto ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${appTitle} pages`}
            onPress={() => setPagesMenuOpen(true)}
            style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 44, justifyContent: "center", gap: 1, opacity: pressed ? 0.7 : 1 })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.85}
                style={{ color: c.text, fontSize: 15.5, fontWeight: "700", letterSpacing: -0.3, flexShrink: 1 }}
              >
                {appTitle}
              </Text>
              <ChevronDownIcon size={12} color={c.muted} />
            </View>
            {headerSubtitle ? (
              <Text numberOfLines={1} style={[s.muted, { fontSize: 12 }]}>{headerSubtitle}</Text>
            ) : null}
          </Pressable>
        ) : (
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.85}
              style={{ color: c.text, fontSize: 15.5, fontWeight: "700", letterSpacing: -0.3 }}
            >
              {appTitle}
            </Text>
            {headerSubtitle ? (
              <Text numberOfLines={1} style={[s.muted, { fontSize: 12 }]}>{headerSubtitle}</Text>
            ) : null}
          </View>
        )}

        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {activeDoc && (wholeAppSnapshotAt || hasMixedSnapshotParts) ? (
            <Button
              size="sm"
              label="Make it live"
              disabled={isOffline}
              onPress={() => {
                setChangeFocus(undefined);
                setChangePrompt(buildMakeItLivePrompt(activeDoc));
                setChangeOpen(true);
              }}
            />
          ) : null}
          {!wholeAppSnapshotAt ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Refresh"
              accessibilityState={{ disabled: isOffline, busy: loading || refreshing }}
              disabled={isOffline}
              onPress={() => void refreshAll()}
              style={({ pressed }) => ({
                minWidth: 44,
                minHeight: 44,
                alignItems: "center",
                justifyContent: "center",
                opacity: isOffline ? 0.4 : pressed ? 0.65 : 1,
              })}
            >
              {loading || refreshing ? <ActivityIndicator size="small" color={c.text} /> : <RefreshIcon size={17} color={c.text} />}
            </Pressable>
          ) : null}
          {doc ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Change"
              onPress={() => {
                setChangeFocus(undefined);
                setChangePrompt(undefined);
                setChangeOpen(true);
              }}
              style={({ pressed }) => ({
                minWidth: 44,
                minHeight: 44,
                alignItems: "center",
                justifyContent: "center",
                opacity: pressed ? 0.65 : 1,
              })}
            >
              <PencilIcon size={17} color={c.text} />
            </Pressable>
          ) : null}
          {doc ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="More options"
              onPress={() => setMoreOpen(true)}
              style={({ pressed }) => ({
                minWidth: 44,
                minHeight: 44,
                alignItems: "center",
                justifyContent: "center",
                opacity: pressed ? 0.65 : 1,
              })}
            >
              <MoreIcon size={18} color={c.text} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Sticky offline bar — ALWAYS visible regardless of scroll position */}
      {isOffline ? (
        <View
          accessibilityRole="alert"
          style={{
            backgroundColor: c.goldDark,
            borderBottomWidth: 1,
            borderBottomColor: c.gold + "55",
            paddingHorizontal: 14,
            paddingVertical: 8,
            gap: 2,
          }}
        >
          <Text style={{ color: c.gold, fontSize: 13, fontWeight: "800" }}>
            You're offline{lastUpdatedIso ? ` · this is from ${shortClockTime(lastUpdatedIso)}` : ""}
          </Text>
          <Text style={{ color: c.text, fontSize: 12 }}>
            You can read what was loaded last. Actions, forms, and changes wait until you're back online — nothing is sent silently later.
          </Text>
        </View>
      ) : null}

      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[s.page, { paddingHorizontal: 14, paddingTop: 10, gap: 12, paddingBottom: footActions.length > 0 ? 24 : 36 }]}
          refreshControl={
            !isOffline ? (
              <RefreshControl refreshing={refreshing} onRefresh={() => void refreshAll()} tintColor={c.muted} colors={[c.accent]} />
            ) : undefined
          }
        >
          {!connection.url ? (
            <EmptyState title="Not connected yet" body="Connect to your computer on the Helm tab to open apps." />
          ) : null}

          {appError ? (
            <Banner
              tone="red"
              title="Couldn't open this app"
              body={appError}
              action={!isOffline ? <Button size="sm" label="Try again" onPress={() => void refreshAll()} /> : undefined}
            />
          ) : null}

          <Feedback {...feedback} />

          {!doc && !appError && online ? (
            <View style={[s.row, { justifyContent: "center", paddingVertical: 28 }]}>
              <ActivityIndicator color={c.accent} />
              <Text style={s.muted}>Opening app…</Text>
            </View>
          ) : null}

          {/* Compact one-line News, Held-back & Question above the page (never on a record's page) */}
          {!isRecordPage && summary?.news && !summary.news.dismissedAt && isRealUpdateWords(summary.news.words) ? (
            <AppNewsBanner
              news={summary.news}
              offline={isOffline}
              onSeeHistory={() => setHistoryOpen(true)}
              onGoBack={() => setHistoryOpen(true)}
              onDismiss={() => void handleDismissNews()}
            />
          ) : null}

          {!isRecordPage && summary?.origin?.heldBackFromRelease !== undefined ? (
            <AppHeldBackBanner
              origin={summary.origin}
              offline={isOffline}
              onUpdate={() => void handleCheckUpdates(true)}
            />
          ) : null}

          {!isRecordPage && summary && summary.conflicts.length > 0 ? (
            <QuestionsCard
              conflicts={summary.conflicts}
              offline={isOffline}
              onAnswer={handleResolveConflict}
            />
          ) : null}

          {/* Automatic record page banner */}
          {entry?.auto ? (
            <Banner
              tone="accent"
              title={`Automatic ${entry.auto.resource} page`}
              body="Built on the spot from your connection."
              action={
                <View style={s.actions}>
                  <Button
                    size="sm"
                    tone="primary"
                    label="Change this page"
                    loading={promotingAuto}
                    disabled={isOffline}
                    onPress={() => void promoteAutoPage()}
                  />
                </View>
              }
            />
          ) : null}

          {pageError ? (
            <Banner
              tone="red"
              title="Page couldn't refresh"
              body={pageError}
              action={!isOffline ? <Button size="sm" label="Try again" onPress={() => setReloadTick((n) => n + 1)} /> : undefined}
            />
          ) : null}

          {/* Main page content */}
          {renderHost ? <AppPageRenderer host={renderHost} /> : null}
        </ScrollView>

        {/* Record actions pinned at the foot of the phone screen for thumb reach */}
        {footActions.length > 0 ? (
          <SafeAreaView
            edges={["bottom"]}
            style={{
              backgroundColor: c.panel,
              borderTopWidth: 1,
              borderTopColor: c.line,
              paddingHorizontal: 14,
              paddingVertical: 10,
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {footActions.map((act) => (
                <Button
                  key={act.key}
                  tone={act.tone === "danger" ? "danger" : act.tone === "accent" ? "primary" : "normal"}
                  label={act.label}
                  disabled={act.disabled || isOffline}
                  onPress={act.onPress}
                  style={{ flexGrow: 1 }}
                />
              ))}
            </View>
          </SafeAreaView>
        ) : null}
      </KeyboardAvoidingView>

      {/* More options sheet */}
      <ModalSheet visible={moreOpen} onClose={() => setMoreOpen(false)} title={appTitle}>
        <ListRow
          title="Change this app"
          subtitle="Ask Helm to add, edit, or rearrange parts"
          disabled={isOffline}
          onPress={() => {
            setMoreOpen(false);
            setChangeFocus(undefined);
            setChangePrompt(undefined);
            setChangeOpen(true);
          }}
        />
        <ListRow
          title="History & go back"
          subtitle="See earlier versions and go back to any of them"
          onPress={() => {
            setMoreOpen(false);
            setHistoryOpen(true);
          }}
        />
        <ListRow
          title={summary?.origin ? "Share the new version" : "Share with the company"}
          subtitle="Let teammates find and use this app"
          disabled={isOffline}
          onPress={() => {
            setMoreOpen(false);
            setShareOpen(true);
          }}
        />
        {summary?.origin ? (
          <ListRow
            title="Check for updates"
            subtitle="See if the company shared a newer version"
            disabled={isOffline}
            onPress={() => void handleCheckUpdates()}
          />
        ) : null}
      </ModalSheet>

      {/* Confirm write action sheet */}
      {/* Pages switcher sheet (opened by tapping the app title in the header) */}
      {doc && navigablePages.length > 1 ? (
        <ModalSheet visible={pagesMenuOpen} onClose={() => setPagesMenuOpen(false)} title={`${appTitle} pages`}>
          <View style={{ gap: 8 }}>
            {navigablePages.map(([pageId, item]) => {
              const isCurrent = pageId === entry?.pageId;
              return (
                <Button
                  key={pageId}
                  tone={isCurrent ? "primary" : "normal"}
                  label={item.name}
                  onPress={() => {
                    setPagesMenuOpen(false);
                    if (!isCurrent) setStack([{ pageId, params: {}, state: {} }]);
                  }}
                />
              );
            })}
          </View>
        </ModalSheet>
      ) : null}

      <ConfirmActionSheet
        pending={pendingAction?.confirm}
        busy={acting}
        onCancel={() => {
          pendingAction?.trigger.onCancel?.();
          setPendingAction(undefined);
        }}
        onConfirm={() => {
          if (!pendingAction) return;
          void invokeAction(pendingAction.trigger, pendingAction.confirm.requestId, true);
        }}
        onCheckResult={() => {
          pendingAction?.trigger.onCancel?.();
          setPendingAction(undefined);
          setReloadTick((n) => n + 1);
        }}
      />

      {/* Changing sheet (canonical chat) */}
      {doc && entry ? (
        <ChangeAppSheet
          visible={changeOpen}
          doc={doc}
          pageId={entry.auto ? doc.homePageId : entry.pageId}
          offline={isOffline}
          initialFocus={changeFocus}
          initialPrompt={changePrompt}
          onAppChanged={() => {
            void loadApp();
            setReloadTick((n) => n + 1);
          }}
          onUndo={handleUndo}
          onClose={() => {
            setChangeOpen(false);
            void loadApp();
            setReloadTick((n) => n + 1);
          }}
        />
      ) : null}

      {/* History & Go back sheet */}
      {doc && summary ? (
        <HistorySheet
          visible={historyOpen}
          appId={appId}
          currentVersionId={summary.headVersionId}
          offline={isOffline}
          loadHistory={async (id) => (await pod.appsApi().history(id)).items}
          loadVersion={(id, vid) => pod.appsApi().version(id, vid)}
          onGoBack={handleGoBack}
          onUndo={handleUndo}
          onClose={() => setHistoryOpen(false)}
        />
      ) : null}

      {/* Share with the company sheet */}
      {doc && summary ? (
        <ShareAppSheet
          visible={shareOpen}
          doc={doc}
          origin={summary.origin}
          offline={isOffline}
          loadPreview={() => pod.appsApi().sharePreview({ appId }).then((r) => r.preview)}
          onShare={(input) => pod.appsApi().share({ appId, ...input })}
          onMakeLiveFirst={() => {
            setShareOpen(false);
            setChangeFocus(undefined);
            setChangePrompt(buildMakeItLivePrompt(doc));
            setChangeOpen(true);
          }}
          onClose={() => setShareOpen(false)}
        />
      ) : null}
    </SafeAreaView>
  );
}
