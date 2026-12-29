import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppIdSchema, type AppId, type PageId, type StudioAppSummary } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { SplitDivider, SplitPaneBody, useAutoHideSidebarForSplit } from "../../components/SplitStage";
import { cx, openInHelm, Spinner } from "../../components/ui";
import { isBrowserTab } from "../../lib/browser-tab-flag";
import { findSplitForKey, otherSplitSide, splitPaneKey, splitSideOfKey } from "../../lib/split-tabs";
import { errorText, useHelmStore } from "../../store/useHelmStore";
import { type StudioApi, studioApi, type StudioGetResult } from "./api";
import { clearAskDrafts } from "./ask";
import { opsToBuild, retargetTemplate } from "./model";
import type { StudioStarter } from "./starters";
import { type EditorInitial, StudioEditor } from "./StudioEditor";
import { StudioLibrary } from "./StudioLibrary";

/**
 * Props the Apps frame (`views/AppsView.tsx`) passes to Studio. Everything is optional, so the frame can
 * mount `<StudioWorkspace />` bare.
 */
export interface StudioWorkspaceProps {
  /**
   * Report when one App is open full-bleed. While `true`, the Apps frame hides its own header and
   * part switcher, so Studio draws its own Back control and window drag region.
   */
  onFocusModeChange?(focused: boolean): void;
  /** Typed `studio.*` client; defaults to the store's live `callSystem`. Tests pass a stub. */
  api?: StudioApi;
  /** Seed state (tests and the visual harness): the App list, an open App and editor state. */
  initial?: { apps?: StudioAppSummary[]; open?: StudioGetResult; editor?: EditorInitial; now?: number };
}

/**
 * Helm Studio: the library of personal Apps and, when one is open, its editor. Apps are declarative
 * documents in helmd's app store (`studio.*`); legacy scripted automations stay in their own parts of the
 * Apps section.
 */
export function StudioWorkspace({ onFocusModeChange, api: apiProp, initial }: StudioWorkspaceProps = {}) {
  const { callSystem, pod, servers, webApps, setViewDetail, openWebApp, openSettings, studioLink, clearStudioLink, splitGroups, focusSplitSide, setSplitGroupRatio, popoutTarget } = useHelmStore(useShallow((s) => ({
    callSystem: s.callSystem, pod: s.origin, servers: s.mcpServers, webApps: s.webApps,
    setViewDetail: s.setViewDetail, openWebApp: s.openWebApp, openSettings: s.openSettings,
    studioLink: s.studioLink, clearStudioLink: s.clearStudioLink,
    splitGroups: s.splitGroups, focusSplitSide: s.focusSplitSide, setSplitGroupRatio: s.setSplitGroupRatio,
    popoutTarget: s.popoutTarget,
  })));
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const api = useMemo(() => apiProp ?? studioApi(callSystem), [apiProp, callSystem]);
  const [apps, setApps] = useState<StudioAppSummary[] | undefined>(initial?.apps);
  const [listError, setListError] = useState<string>();
  const [open, setOpen] = useState<StudioGetResult | undefined>(initial?.open);
  const [edit, setEdit] = useState(false);
  const [opening, setOpening] = useState<AppId>();
  const [openError, setOpenError] = useState<string>();
  /** Page a `helm://chat/studio/...` link asked for. */
  const [linkPage, setLinkPage] = useState<{ appId: string; pageId: PageId }>();
  const focusRef = useRef(onFocusModeChange);
  focusRef.current = onFocusModeChange;

  const refresh = useCallback(() => {
    setListError(undefined);
    api.list().then(({ items }) => setApps([...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))), (error: unknown) => setListError(errorText(error)));
  }, [api]);
  useEffect(() => { refresh(); }, [refresh]);


  // Focus mode: one App open full-bleed. Always reported false when Studio goes away.
  const focused = !!open;
  useEffect(() => { focusRef.current?.(focused); }, [focused]);
  useEffect(() => () => focusRef.current?.(false), []);

  // Activity context: the open App, cleared when it closes.
  const openId = open?.draft.id;
  const [title, setTitle] = useState(open?.draft.name);
  useEffect(() => {
    if (!openId) return;
    setViewDetail({ section: "apps", entityId: openId, ...(title ? { title } : {}) });
    return () => { if (useHelmStore.getState().viewDetail?.entityId === openId) setViewDetail(undefined); };
  }, [openId, title, setViewDetail]);

  const openApp = async (appId: AppId, mode?: "edit") => {
    setOpening(appId);
    setOpenError(undefined);
    try {
      const result = await api.get(appId);
      setTitle(result.draft.name);
      setEdit(mode === "edit");
      setOpen(result);
    } catch (error) {
      setOpenError(`Couldn’t open that App: ${errorText(error)}`);
    } finally {
      setOpening(undefined);
    }
  };

  // `helm://chat/studio/<appId>?page=<pageId>`: open that App (on that page), then forget the link.
  useEffect(() => {
    if (!studioLink) return;
    clearStudioLink(studioLink.nonce);
    if (!studioLink.appId) { setOpen(undefined); refresh(); return; }
    const appId = AppIdSchema.safeParse(studioLink.appId);
    if (!appId.success) {
      setOpenError("Couldn’t open that App: the link is not a Studio App.");
      return;
    }
    setLinkPage(studioLink.pageId ? { appId: appId.data, pageId: studioLink.pageId as PageId } : undefined);
    if (open?.draft.id === appId.data && !studioLink.pageId) return;
    if (open?.draft.id === appId.data) setOpen(undefined);
    void openApp(appId.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per link
  }, [studioLink?.nonce]);

  const createBlank = async (name: string) => {
    const created = await api.create({ name });
    setTitle(created.draft.name);
    setOpen({ ...created, published: null });
    refresh();
  };

  /** A starter is built on a fresh blank draft through the same typed ops an author would use. */
  const createStarter = async (starter: StudioStarter) => {
    const template = starter.create();
    const created = await api.create({ name: template.name, ...(template.description ? { description: template.description } : {}) });
    const ops = opsToBuild(retargetTemplate(template, created.draft.id, created.draft.homePageId));
    const saved = await api.save(created.draft.id, created.draft.revision, ops);
    refresh();
    if (!saved.ok) throw new Error(`Created “${created.draft.name}”, but the starter couldn’t be added: ${saved.message}`);
    setTitle(saved.draft.name);
    setOpen({ summary: saved.summary, draft: saved.draft, published: null });
  };

  const rename = async (appId: AppId, name: string) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await api.get(appId);
      const result = await api.save(appId, current.draft.revision, [{ op: "setApp", name }]);
      if (result.ok) { refresh(); return; }
      if (result.reason !== "stale_revision") throw new Error(result.message);
    }
    throw new Error("The App kept changing in another window. Try again.");
  };

  const remove = async (appId: AppId) => {
    await api.remove(appId);
    clearAskDrafts(pod, appId);
    refresh();
  };

  const studioSplit = useMemo(
    () => (open && !popoutTarget ? findSplitForKey(splitGroups, `studio:${open.draft.id}`) : undefined),
    [open, popoutTarget, splitGroups],
  );
  useAutoHideSidebarForSplit(Boolean(studioSplit));

  if (open) {
    const studioSide = studioSplit ? (splitSideOfKey(studioSplit, `studio:${open.draft.id}`) ?? "left") : "left";
    const peerSide = otherSplitSide(studioSide);
    const peerPane = studioSplit ? studioSplit[peerSide] : undefined;
    const studioActive = studioSplit ? studioSplit.activeSide === studioSide : false;
    const peerActive = studioSplit ? studioSplit.activeSide === peerSide : false;
    const studioFraction = studioSplit ? (studioSide === "left" ? studioSplit.ratio : 1 - studioSplit.ratio) : 1;
    const peerFraction = 1 - studioFraction;

    return <div
      ref={splitContainerRef}
      data-split-stage={studioSplit?.id}
      className={cx("flex min-h-0 min-w-0 flex-1 overflow-hidden", studioSplit && studioSide === "right" ? "flex-row-reverse" : "flex-row")}
    >
      <section
        data-split-pane={studioSplit ? studioSide : undefined}
        data-split-pane-key={studioSplit ? `studio:${open.draft.id}` : undefined}
        data-split-active={studioSplit && studioActive ? "true" : undefined}
        style={studioSplit ? { flexBasis: `${(studioFraction * 100).toFixed(2)}%` } : undefined}
        onMouseDownCapture={studioSplit && !studioActive ? () => focusSplitSide(studioSplit.id, studioSide) : undefined}
        className={cx(
          "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
          studioSplit && "min-w-[260px]",
          studioSplit && studioActive && "shadow-[inset_0_2px_0_var(--c-info)]",
        )}
      >
        <StudioEditor key={open.draft.id} api={api} pod={pod} initial={open} apps={apps ?? []} servers={servers}
          sites={webApps.map((w) => ({ id: w.id, name: w.name }))}
          onBack={() => { setOpen(undefined); refresh(); }}
          onDeleted={() => { clearAskDrafts(pod, open.draft.id); setOpen(undefined); refresh(); }}
          onChanged={(summary) => {
            setTitle(summary.name);
            setApps((list) => list?.map((a) => (a.id === summary.id ? summary : a)));
          }}
          openSite={(siteId) => {
            const site = webApps.find((w) => w.id === siteId);
            if (!site) return false;
            if (isBrowserTab()) void openInHelm(site.url).catch((error) => useHelmStore.getState().notify(errorText(error)));
            else openWebApp(siteId);
            return true;
          }}
          openIntegrations={() => openSettings("integrations")}
          editorInitial={{
            ...initial?.editor, ...(edit ? { mode: "edit" as const } : {}), ...(initial?.now ? { now: initial.now } : {}),
            ...(linkPage?.appId === open.draft.id && open.draft.pages[linkPage.pageId] ? { pageId: linkPage.pageId } : {}),
          }} />
      </section>
      {studioSplit && peerPane && (
        <>
          <SplitDivider
            containerRef={splitContainerRef}
            ratio={studioSplit.ratio}
            inverted={studioSide === "right"}
            onChangeRatio={(next) => setSplitGroupRatio(studioSplit.id, next)}
          />
          <section
            key={splitPaneKey(peerPane)}
            data-split-pane={peerSide}
            data-split-pane-key={splitPaneKey(peerPane)}
            data-split-active={peerActive ? "true" : undefined}
            style={{ flexBasis: `${(peerFraction * 100).toFixed(2)}%` }}
            onMouseDownCapture={!peerActive ? () => focusSplitSide(studioSplit.id, peerSide) : undefined}
            className={cx(
              "relative flex min-h-0 min-w-[260px] flex-1 flex-col overflow-hidden",
              peerActive && "shadow-[inset_0_2px_0_var(--c-info)]",
            )}
          >
            <SplitPaneBody group={studioSplit} side={peerSide} pane={peerPane} isActive={peerActive} />
          </section>
        </>
      )}
    </div>;
  }

  return <div className="relative flex min-h-0 flex-1 flex-col">
    {openError && <p className="mx-auto mt-4 w-full max-w-[880px] px-6 text-sm text-bad" role="alert">{openError}</p>}
    <StudioLibrary apps={apps} {...(listError ? { error: listError } : {})} {...(opening ? { busy: `open:${opening}` } : {})} {...(initial?.now ? { now: initial.now } : {})}
      onRetry={refresh} onOpen={(id, mode) => void openApp(id, mode)} onCreateBlank={createBlank} onCreateStarter={createStarter} onRename={rename} onDelete={remove} />
    {opening && <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center"><span className="flex items-center gap-2 rounded-full border border-line bg-raised px-3 py-1 text-xs text-fg-2 shadow-pop"><Spinner size={12} /> Opening…</span></div>}
  </div>;
}
