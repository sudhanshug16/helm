import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Blocks } from "lucide-react";
import {
  AppIdSchema,
  type AppDoc,
  type AppId,
  type AppRemovedNotice,
  type AppsPageResult,
  type AppSummary,
  type AppVersionId,
  type HubAppId,
  type HubCatalogueApp,
  type IssueReport,
  type PageId,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { Segmented, Spinner, ViewHeader } from "../components/ui";
import { appsApi, companyApi, type AppsApi, type TriggersApi } from "../lib/helm-client";
import { useHelmStore, type AppsMode } from "../store/useHelmStore";
import { SchedulesWorkspace, type SchedulesViewInitial } from "./SchedulesView";
import type { AppChatAdapterProps } from "./apps/AppChatAdapter";
import { AppShell } from "./apps/AppShell";
import { AppsHome } from "./apps/AppsHome";
import { deriveAppName, plainError } from "./apps/app-helpers";

/** The parts shown in the Apps section switcher: Apps and Schedules (Automations live under Settings). */
export const APPS_MODES = [
  { value: "apps", label: "Apps" },
  { value: "schedules", label: "Schedules" },
] as const satisfies readonly { value: AppsMode; label: string }[];

export interface AppsWorkspaceInitial {
  apps?: AppSummary[];
  catalogue?: HubCatalogueApp[];
  removedNotices?: AppRemovedNotice[];
  companyName?: string;
  companyIcon?: string;
  open?: {
    summary: AppSummary;
    doc: AppDoc;
    versionId: AppVersionId | null;
    pageId?: PageId;
    mode?: "use" | "change";
    pageData?: AppsPageResult;
    openShare?: boolean;
    openHistory?: boolean;
  };
  offline?: boolean;
  now?: number;
}

export interface AppsWorkspaceProps {
  onFocusModeChange?(focused: boolean): void;
  api?: AppsApi;
  initial?: AppsWorkspaceInitial;
  customChatSend?: AppChatAdapterProps["customSend"];
}

export function AppsWorkspace({ onFocusModeChange, api: apiProp, initial, customChatSend }: AppsWorkspaceProps = {}) {
  const { callSystem, mode: connMode, setViewDetail, studioLink, clearStudioLink } = useHelmStore(
    useShallow((s) => ({
      callSystem: s.callSystem,
      mode: s.mode,
      setViewDetail: s.setViewDetail,
      studioLink: s.studioLink,
      clearStudioLink: s.clearStudioLink,
    })),
  );
  const api = useMemo(() => apiProp ?? appsApi(callSystem), [apiProp, callSystem]);
  const [apps, setApps] = useState<AppSummary[] | undefined>(initial?.apps);
  const [removedNotices, setRemovedNotices] = useState<AppRemovedNotice[]>(initial?.removedNotices ?? []);
  const [companyInfo, setCompanyInfo] = useState<{ name?: string; icon?: string }>({
    name: initial?.companyName,
    icon: initial?.companyIcon,
  });
  const [catalogue, setCatalogue] = useState<HubCatalogueApp[] | undefined>(initial?.catalogue);
  const [reportedIssues, setReportedIssues] = useState<IssueReport[]>([]);
  const [catalogueLoading, setCatalogueLoading] = useState(false);
  const [catalogueError, setCatalogueError] = useState<string>();
  const [listError, setListError] = useState<string>();
  const [openingId, setOpeningId] = useState<AppId>();
  const [openError, setOpenError] = useState<string>();
  const [open, setOpen] = useState<
    | {
        summary: AppSummary;
        doc: AppDoc;
        versionId: AppVersionId | null;
        pageId?: PageId;
        mode?: "use" | "change";
        openShare?: boolean;
        openHistory?: boolean;
        prompt?: { text: string; autoSend?: boolean; nonce: number };
        pageData?: AppsPageResult;
      }
    | undefined
  >(initial?.open);

  const offline = initial?.offline ?? connMode === "offline";
  const focusRef = useRef(onFocusModeChange);
  focusRef.current = onFocusModeChange;

  const refreshList = useCallback(() => {
    setListError(undefined);
    api.list().then(
      ({ items, notices }) => {
        setApps([...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
        if (notices) setRemovedNotices(notices);
      },
      (err: unknown) => setListError(plainError(err)),
    );
  }, [api]);

  const refreshCatalogue = useCallback(() => {
    setCatalogueLoading(true);
    setCatalogueError(undefined);
    api.catalogue().then(
      ({ items }) => setCatalogue(items),
      (err: unknown) => {
        const msg = plainError(err);
        // If Hub or A3 catalogue isn't enabled yet, stay quiet rather than showing an error banner.
        if (!msg.includes("isn't turned on yet") && !msg.includes("Hub")) {
          setCatalogueError(msg);
        }
      },
    ).finally(() => setCatalogueLoading(false));
  }, [api]);

  const seededListRef = useRef(Boolean(initial?.apps));
  const seededCatRef = useRef(Boolean(initial?.catalogue));
  useEffect(() => {
    if (seededListRef.current) {
      seededListRef.current = false;
    } else {
      refreshList();
    }
  }, [refreshList]);

  useEffect(() => {
    if (seededCatRef.current) {
      seededCatRef.current = false;
    } else {
      refreshCatalogue();
      void companyApi(callSystem)
        .setupStatus()
        .then((st) => {
          if (st.companyName || st.companyIcon) {
            setCompanyInfo({ name: st.companyName, icon: st.companyIcon });
          }
        })
        .catch(() => {});
    }
  }, [callSystem, refreshCatalogue]);

  const refreshIssues = useCallback(() => {
    callSystem("issues.list", { status: ["open"], includeHub: true, limit: 20 })
      .then(({ items }) => setReportedIssues(items.filter((i) => i.kind === "automation_bug")))
      .catch(() => { /* offline or not connected */ });
  }, [callSystem]);

  useEffect(() => {
    if (!initial?.apps) refreshIssues();
  }, [initial?.apps, refreshIssues]);

  const handleResolveIssue = useCallback(
    async (issueId: string) => {
      await callSystem("issues.updateStatus", { id: issueId, status: "resolved" });
      setReportedIssues((prev) => prev.filter((i) => i.id !== issueId));
    },
    [callSystem],
  );

  const focused = Boolean(open);
  useEffect(() => { focusRef.current?.(focused); }, [focused]);
  useEffect(() => () => focusRef.current?.(false), []);

  const openId = open?.doc.id;
  const openTitle = open?.summary.name;
  useEffect(() => {
    if (!openId) return;
    setViewDetail({ section: "apps", entityId: openId, ...(openTitle ? { title: openTitle } : {}) });
    return () => {
      if (useHelmStore.getState().viewDetail?.entityId === openId) setViewDetail(undefined);
    };
  }, [openId, openTitle, setViewDetail]);

  const openApp = useCallback(
    async (
      appId: AppId,
      opts: { edit?: boolean; openShare?: boolean; openHistory?: boolean; pageId?: PageId } = {},
    ) => {
      setOpeningId(appId);
      setOpenError(undefined);
      try {
        const loaded = await api.get(appId);
        setOpen({
          summary: loaded.summary,
          doc: loaded.doc,
          versionId: loaded.version?.id ?? loaded.summary.headVersionId,
          pageId: opts.pageId,
          mode: opts.edit ? "change" : "use",
          openShare: opts.openShare,
          openHistory: opts.openHistory,
        });
      } catch (err) {
        setOpenError(`Couldn't open that app: ${plainError(err)}`);
      } finally {
        setOpeningId(undefined);
      }
    },
    [api],
  );

  // Consume deep links (`helm://chat/studio/<appId>` or `#app=<appId>&page=<pageId>`).
  useEffect(() => {
    if (!studioLink) return;
    clearStudioLink(studioLink.nonce);
    if (!studioLink.appId) {
      setOpen(undefined);
      refreshList();
      return;
    }
    const parsed = AppIdSchema.safeParse(studioLink.appId);
    if (!parsed.success) {
      setOpenError("Couldn't open that app: the link isn't valid.");
      return;
    }
    void openApp(parsed.data, { pageId: studioLink.pageId as PageId | undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per deep-link nonce
  }, [studioLink?.nonce]);

  const handleBuildFromPrompt = async (prompt: string) => {
    const name = deriveAppName(prompt);
    const created = await api.create({ name, description: prompt.slice(0, 240) });
    setApps((prev) => [created.summary, ...(prev ?? [])]);
    setOpen({
      summary: created.summary,
      doc: created.doc,
      versionId: created.version.id,
      mode: "change",
      prompt: { text: prompt, autoSend: true, nonce: Date.now() },
    });
  };

  const handleCreateBlank = async (name: string) => {
    const created = await api.create({ name });
    setApps((prev) => [created.summary, ...(prev ?? [])]);
    setOpen({
      summary: created.summary,
      doc: created.doc,
      versionId: created.version.id,
      mode: "change",
    });
  };

  const handleInstall = async (hubAppId: HubAppId) => {
    const installed = await api.install(hubAppId);
    setApps((prev) => [installed.summary, ...(prev ?? []).filter((a) => a.id !== installed.summary.id)]);
    setCatalogue((prev) =>
      prev?.map((item) =>
        item.hubAppId === hubAppId
          ? { ...item, installedAppId: installed.summary.id, installedRelease: item.release }
          : item,
      ),
    );
    setOpen({
      summary: installed.summary,
      doc: installed.doc,
      versionId: installed.version.id,
      mode: "use",
    });
  };

  const handleRename = async (appId: AppId, name: string) => {
    const loaded = await api.get(appId);
    const res = await api.edit({
      appId,
      baseRevision: loaded.doc.revision,
      ops: [{ op: "setApp", name }],
      by: "me",
      words: `Renamed to ${name}`,
    });
    if (!res.ok) throw new Error(res.message);
    setApps((prev) => prev?.map((a) => (a.id === appId ? res.summary : a)));
  };

  const handleDelete = async (appId: AppId) => {
    await api.delete(appId);
    setApps((prev) => prev?.filter((a) => a.id !== appId));
  };

  const handleCheckUpdates = async () => {
    await api.updateCheck({});
    refreshList();
    refreshCatalogue();
  };

  const handleDismissRemovedNotice = async (noticeId: string) => {
    await api.dismissNotice(noticeId).catch(() => undefined);
    setRemovedNotices((prev) => prev.filter((n) => n.id !== noticeId));
  };

  if (open) {
    return (
      <AppShell
        key={open.doc.id}
        api={api}
        initialSummary={open.summary}
        initialDoc={open.doc}
        initialVersionId={open.versionId}
        initialPageId={open.pageId}
        initialMode={open.mode}
        initialOpenShare={open.openShare}
        initialOpenHistory={open.openHistory}
        initialPrompt={open.prompt}
        initialPageData={open.pageData}
        offline={offline}
        now={initial?.now}
        customChatSend={customChatSend}
        onBack={() => {
          setOpen(undefined);
          refreshList();
        }}
        onDeleted={() => {
          setOpen(undefined);
          refreshList();
        }}
        onChanged={(summary) => {
          setApps((prev) => prev?.map((a) => (a.id === summary.id ? summary : a)));
        }}
        onOpenOtherApp={({ appId, hubAppId, pageId }) => {
          if (appId) {
            void openApp(appId, { pageId });
          } else if (hubAppId) {
            const match = apps?.find((a) => a.origin?.hubAppId === hubAppId);
            if (match) void openApp(match.id, { pageId });
          }
        }}
      />
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {openError && (
        <p className="mx-auto mt-3 w-full max-w-[820px] px-4 text-xs text-bad sm:px-6" role="alert">
          {openError}
        </p>
      )}
      <AppsHome
        apps={apps}
        catalogue={catalogue}
        reportedIssues={reportedIssues}
        companyName={companyInfo.name}
        companyIcon={companyInfo.icon}
        removedNotices={removedNotices}
        catalogueLoading={catalogueLoading}
        catalogueError={catalogueError}
        listError={listError}
        offline={offline}
        busy={openingId ? `open:${openingId}` : undefined}
        now={initial?.now}
        onRetryList={refreshList}
        onRetryCatalogue={refreshCatalogue}
        onCheckUpdates={handleCheckUpdates}
        onResolveIssue={handleResolveIssue}
        onDismissRemovedNotice={handleDismissRemovedNotice}
        onOpen={(id, opts) => void openApp(id, opts)}
        onBuildFromPrompt={handleBuildFromPrompt}
        onCreateBlank={handleCreateBlank}
        onInstall={handleInstall}
        onRename={handleRename}
        onDelete={handleDelete}
      />
      {openingId && (
        <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
          <span className="flex items-center gap-2 rounded-full border border-line bg-raised px-3 py-1 text-xs text-fg-2 shadow-pop">
            <Spinner size={12} /> Opening…
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * The Apps section (⌘4). Shows unified Apps (home + app shell + changing mode) and Schedules.
 * Automations live under Settings › Automations.
 */
export function AppsView({
  initialMode,
  appsInitial,
  appsApi: appsApiProp,
  schedulesInitial,
  schedulesApi,
  customChatSend,
}: {
  initialMode?: AppsMode;
  appsInitial?: AppsWorkspaceInitial;
  appsApi?: AppsApi;
  schedulesInitial?: SchedulesViewInitial;
  schedulesApi?: TriggersApi;
  customChatSend?: AppChatAdapterProps["customSend"];
}) {
  const { storeMode, setAppsMode } = useHelmStore(
    useShallow((state) => ({ storeMode: state.appsMode, setAppsMode: state.setAppsMode })),
  );
  const [localMode, setLocalMode] = useState<AppsMode | undefined>(initialMode);
  const mode = localMode ?? storeMode;
  const [appFocused, setAppFocused] = useState(false);
  const focused = appFocused && mode === "apps";

  const select = (next: AppsMode) => {
    if (next === mode) return;
    setLocalMode(undefined);
    setAppsMode(next);
  };

  return (
    <AppsFrame mode={mode} focused={focused} onSelect={select}>
      {mode === "schedules" ? (
        <SchedulesWorkspace initial={schedulesInitial} api={schedulesApi} />
      ) : (
        <AppsWorkspace
          onFocusModeChange={setAppFocused}
          api={appsApiProp}
          initial={appsInitial}
          customChatSend={customChatSend}
        />
      )}
    </AppsFrame>
  );
}

/** Header + switcher around Apps / Schedules. Hidden when an app is open full-bleed. */
export function AppsFrame({
  mode,
  focused,
  onSelect,
  children,
}: {
  mode: AppsMode;
  focused: boolean;
  onSelect: (mode: AppsMode) => void;
  children: ReactNode;
}) {
  const switcherValue: AppsMode = mode === "schedules" ? "schedules" : "apps";
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-apps-mode={mode} data-apps-focused={focused || undefined}>
      {!focused && (
        <ViewHeader title="Apps" icon={Blocks}>
          <Segmented
            label="Apps section"
            value={switcherValue}
            onChange={onSelect}
            options={APPS_MODES.map(({ value, label }) => ({ value, label }))}
          />
        </ViewHeader>
      )}
      {children}
    </div>
  );
}
