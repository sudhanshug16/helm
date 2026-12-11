import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AppWindow, Bell, BellOff, Blocks, ExternalLink, Globe, Inbox, LayoutGrid, Pencil, Plus, RotateCcw, RotateCw, Star, X } from "lucide-react";
import { isTerminalRunStatus, type AgentRole, type PodBrowserTab, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isWaiting, roleWaiting, waitingLabel } from "../lib/attention";
import { sortWebApps, urlHost } from "../lib/browser";
import { modKey } from "../lib/presentation";
import { reorderSidebarKeys, resolveSidebarItems, type SidebarItemKey } from "../lib/sidebar-order";
import { formatBadgeCount, isAwayFromHome } from "../lib/web-app-routing";
import { defaultRoleOf, errorText, useHelmStore } from "../store/useHelmStore";
import { WebAppIcon } from "./WebAppIcon";
import { cx, RoleAvatar, Spinner } from "./ui";

const row = "group flex h-[30px] w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] transition-colors duration-100";

function SectionHeader({ title, addLabel, onAdd }: { title: string; addLabel: string; onAdd: () => void }) {
  return <div className="group/header flex h-6 items-center px-2">
    <h2 className="section-title flex-1">{title}</h2>
    <button type="button" className="icon-btn size-5 opacity-60 group-hover/header:opacity-100 focus-visible:opacity-100" title={addLabel} aria-label={addLabel} onClick={onAdd}><Plus size={12} /></button>
  </div>;
}

/** Where a sidebar context menu anchors: the right-clicked row's rect (viewport coordinates). */
interface MenuAnchor { top: number; bottom: number; left: number; width: number }

type AppContextMenuState =
  | { kind: "app"; app: WebApp; mainTab?: PodBrowserTab; anchor: MenuAnchor }
  | { kind: "tab"; app: WebApp; tab: PodBrowserTab; anchor: MenuAnchor };

const anchorOf = (element: Element): MenuAnchor => {
  const rect = element.getBoundingClientRect();
  return { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width };
};

/**
 * Floating sidebar context menu: `position: fixed` under the right-clicked row (flipped above it near
 * the window bottom), exactly as wide as the row so it stays inside the sidebar column — it never
 * pushes the rows below it down and can never slide under a native browser tab view.
 */
const SidebarMenu = forwardRef<HTMLDivElement, { anchor: MenuAnchor; label: string; children: ReactNode }>(
  function SidebarMenu({ anchor, label, children }, forwarded) {
    const local = useRef<HTMLDivElement | null>(null);
    const [top, setTop] = useState(anchor.bottom + 4);
    useLayoutEffect(() => {
      const height = local.current?.getBoundingClientRect().height ?? 0;
      const below = anchor.bottom + 4;
      const fits = typeof window === "undefined" || below + height <= window.innerHeight - 8;
      setTop(fits ? below : Math.max(8, anchor.top - height - 4));
    }, [anchor.top, anchor.bottom]);
    return <div role="menu" aria-label={label} data-sidebar-menu
      ref={(node) => {
        local.current = node;
        if (typeof forwarded === "function") forwarded(node);
        else if (forwarded) forwarded.current = node;
      }}
      style={{ top, left: anchor.left, width: anchor.width }}
      className="fixed z-50 flex flex-col gap-0.5 rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop animate-fade-in">
      {children}
    </div>;
  },
);

function SubTabFavicon({ tab }: { tab: Pick<PodBrowserTab, "favIconUrl" | "loading"> }) {
  if (tab.loading) return <Spinner size={11} className="shrink-0" />;
  if (tab.favIconUrl && /^(https?:|data:image\/(png|x-icon|vnd\.microsoft\.icon|jpeg|gif|webp);)/.test(tab.favIconUrl)) {
    return <img src={tab.favIconUrl} alt="" width={12} height={12} draggable={false} className="shrink-0 rounded-[3px]" />;
  }
  return <Globe size={12} strokeWidth={1.75} className="shrink-0 text-fg-3" />;
}

/** Open regular Browser tabs (Web App tabs live under their own sidebar entries). */
export const browserTabCountOf = (tabs: readonly Pick<PodBrowserTab, "appId">[]): number =>
  tabs.filter((tab) => !tab.appId).length;

/** Muted open-tab count beside the Browser entry (informational, not an unread alert). */
export function BrowserTabCount({ count }: { count: number }) {
  if (count <= 0) return null;
  const label = `${count} open browser ${count === 1 ? "tab" : "tabs"}`;
  return <span data-browser-tab-count aria-label={label} title={label}
    className="tnum shrink-0 text-2xs text-fg-3 tabular-nums">{count}</span>;
}

const SECTION_META = {
  browser: { label: "Browser", icon: Globe },
  board: { label: "Board", icon: LayoutGrid },
  inbox: { label: "Inbox", icon: Inbox },
  macros: { label: "Macros", icon: Blocks },
} as const;

/**
 * Unified, drag-and-drop reorderable top sidebar navigation (Web Apps + Browser / Board / Inbox / Macros).
 * Defaults to Web Apps first at the top, followed by Browser, Board, Inbox — drag any row to customize
 * your order, and ⌘1…⌘9 automatically follows your exact order top-to-bottom.
 */
export function PrimaryNav({ count, boardWaiting }: { count: number; boardWaiting: boolean }) {
  const {
    section, webApps, browserTabs, browserTabCount, activeAppId, activeAppTabs, appUnread, appBadges, poppedOutApps, sidebarOrder, hasNative,
    navigate, openWebApp, newWebAppTab, revertWebAppTab, closeBrowserTab, navigateBrowserTab,
    popOutWebApp, dockWebApp, upsertWebApp, openWebAppModal, setSidebarOrder, notify,
  } = useHelmStore(useShallow((state) => ({
    section: state.section,
    webApps: state.webApps,
    browserTabs: state.browserTabs,
    browserTabCount: browserTabCountOf(state.browserTabs),
    activeAppId: state.section === "app" ? state.activeAppId : undefined,
    activeAppTabs: state.activeAppTabs,
    appUnread: state.appUnread,
    appBadges: state.appBadges,
    poppedOutApps: state.poppedOutApps,
    sidebarOrder: state.sidebarOrder,
    hasNative: !!state.nativeBrowser,
    navigate: state.navigate,
    openWebApp: state.openWebApp,
    newWebAppTab: state.newWebAppTab,
    revertWebAppTab: state.revertWebAppTab,
    closeBrowserTab: state.closeBrowserTab,
    navigateBrowserTab: state.navigateBrowserTab,
    popOutWebApp: state.popOutWebApp,
    dockWebApp: state.dockWebApp,
    upsertWebApp: state.upsertWebApp,
    openWebAppModal: state.openWebAppModal,
    setSidebarOrder: state.setSidebarOrder,
    notify: state.notify,
  })));
  const [menu, setMenu] = useState<AppContextMenuState>();
  const [draggingKey, setDraggingKey] = useState<SidebarItemKey>();
  const [dragOverKey, setDragOverKey] = useState<SidebarItemKey>();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenu(undefined);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); setMenu(undefined); }
    };
    // A fixed menu would drift away from its row: close it when the sidebar scrolls or the window resizes.
    const onMove = (event: Event) => {
      if (!(event.target instanceof Node) || !menuRef.current?.contains(event.target)) setMenu(undefined);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    document.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [menu]);

  const items = resolveSidebarItems(webApps, sidebarOrder);
  const currentKeys = items.map((item) => item.key);
  const fail = (error: unknown) => notify(errorText(error));

  const onDropOn = (targetKey: SidebarItemKey) => {
    if (draggingKey && draggingKey !== targetKey) {
      setSidebarOrder(reorderSidebarKeys(currentKeys, draggingKey, targetKey));
    }
    setDraggingKey(undefined);
    setDragOverKey(undefined);
  };

  return <nav aria-label="Workspace" className="relative flex flex-col gap-px px-2.5">
    <SectionHeader title="Apps & Workspace" addLabel="Add web app" onAdd={() => openWebAppModal({})} />
    {items.map((entry, index) => {
      const shortcut = index < 9 ? `  ${modKey}${index + 1}` : "";
      const isOver = dragOverKey === entry.key && draggingKey && draggingKey !== entry.key;

      if (entry.kind === "section") {
        const meta = SECTION_META[entry.sectionId];
        const Icon = meta.icon;
        const active = section === entry.sectionId;
        return <div key={entry.key} data-sidebar-key={entry.key} draggable
          onDragStart={(event) => { setDraggingKey(entry.key); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", entry.key); }}
          onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; if (dragOverKey !== entry.key) setDragOverKey(entry.key); }}
          onDragLeave={() => { if (dragOverKey === entry.key) setDragOverKey(undefined); }}
          onDrop={(event) => { event.preventDefault(); onDropOn(entry.key); }}
          onDragEnd={() => { setDraggingKey(undefined); setDragOverKey(undefined); }}
          className={cx("rounded-md", isOver && "ring-1 ring-info", draggingKey === entry.key && "opacity-50")}>
          <button type="button" onClick={() => navigate(entry.sectionId)} aria-current={active ? "page" : undefined}
            title={`${meta.label}${shortcut}\nDrag to reorder`}
            className={cx(row, "font-medium", active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
            <Icon size={15} strokeWidth={active ? 2 : 1.75} className={active ? "text-fg" : "text-fg-3 group-hover:text-fg-2"} />
            <span className="flex-1 text-left">{meta.label}</span>
            {entry.sectionId === "browser" && <BrowserTabCount count={browserTabCount} />}
            {entry.sectionId === "inbox" && count > 0 && <span className="tnum rounded-[5px] bg-warn-soft px-1.5 py-px text-2xs font-semibold text-warn">{count}</span>}
            {entry.sectionId === "board" && boardWaiting && <span className="size-1.5 rounded-full bg-warn" role="img" aria-label="Tasks waiting on approval" title="Tasks waiting on approval" />}
          </button>
        </div>;
      }

      const app = entry.app;
      const appTabs = browserTabs.filter((item) => item.appId === app.id);
      const mainTab = appTabs[0];
      const subTabs = appTabs.slice(1);
      const activeTabId = activeAppId === app.id ? (activeAppTabs[app.id] ?? mainTab?.tabId) : undefined;
      const mainActive = app.id === activeAppId && (!mainTab || activeTabId === mainTab.tabId);
      const away = mainTab ? isAwayFromHome(mainTab.url, app.url) : false;
      const liveBadge = appBadges[app.id];
      const unread = Math.max(liveBadge?.count ?? 0, appUnread[app.id] ?? 0);
      const hasDot = unread === 0 && !!liveBadge?.hasDot;
      const poppedOut = poppedOutApps.includes(app.id);
      const inTray = !!app.showInTray;
      const toggleTray = () => void upsertWebApp({
        id: app.id,
        name: app.name,
        url: app.url,
        icon: app.icon ?? null,
        urlPatterns: app.urlPatterns ?? null,
        showInTray: !inTray,
        preloadOnStart: !inTray ? true : app.preloadOnStart,
        silentNotifications: app.silentNotifications,
        order: app.order,
      }).then(() => notify(inTray ? `${app.name} hidden from status bar` : `${app.name} pinned to status bar`), fail);

      return <div key={entry.key} data-app-id={app.id} data-sidebar-key={entry.key} draggable
        onDragStart={(event) => { setDraggingKey(entry.key); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", entry.key); }}
        onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; if (dragOverKey !== entry.key) setDragOverKey(entry.key); }}
        onDragLeave={() => { if (dragOverKey === entry.key) setDragOverKey(undefined); }}
        onDrop={(event) => { event.preventDefault(); onDropOn(entry.key); }}
        onDragEnd={() => { setDraggingKey(undefined); setDragOverKey(undefined); }}
        className={cx("flex flex-col rounded-md", isOver && "ring-1 ring-info", draggingKey === entry.key && "opacity-50")}>
        <div
          onContextMenu={(event) => { event.preventDefault(); setMenu({ kind: "app", app, mainTab, anchor: anchorOf(event.currentTarget) }); }}
          className={cx("group relative flex items-center rounded-md", mainActive ? "bg-active" : "hover:bg-hover")}>
          <button type="button" aria-current={mainActive ? "page" : undefined}
            onClick={(event) => { event.currentTarget.blur(); openWebApp(app.id, mainTab?.tabId); }}
            title={`${app.name}${shortcut}${poppedOut ? " · Popped out" : ""}\n${mainTab?.url || app.url}\nRight-click for options · Drag to reorder`}
            className={cx(row, "pr-7", mainActive ? "text-fg" : "text-fg-2 group-hover:text-fg")}>
            {mainTab?.loading ? <Spinner size={13} className="shrink-0" /> : <WebAppIcon app={app} favIconUrl={mainTab?.favIconUrl} />}
            <span className="min-w-0 flex-1 truncate">{app.name}</span>
            {poppedOut && <ExternalLink size={11} className="shrink-0 text-fg-3 group-hover:opacity-0" aria-label="Open in separate window" />}
            {unread > 0
              ? <span className="tnum shrink-0 rounded-[5px] bg-info-soft px-1 text-2xs font-semibold text-info group-hover:opacity-0" aria-label={`${unread} unread notifications`}>{formatBadgeCount(unread, false)}</span>
              : hasDot
                ? <span className="size-1.5 shrink-0 rounded-full bg-info group-hover:opacity-0" role="img" aria-label="Unread activity" title="Unread activity" />
                : mainTab?.agentActive && <span className="size-1.5 shrink-0 rounded-full bg-info transition-opacity group-hover:opacity-0 group-focus-within:opacity-0" role="img"
                  aria-label="An agent is using this app" title="An agent is using this app" />}
          </button>
          <div className="absolute right-1 flex items-center gap-0.5">
            <button type="button"
              className="icon-btn size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              title={`New tab in ${app.name}`} aria-label={`New tab in ${app.name}`}
              onClick={() => void newWebAppTab(app.id).catch(fail)}>
              <Plus size={11} />
            </button>
          </div>
        </div>

        {menu?.kind === "app" && menu.app.id === app.id && <SidebarMenu ref={menuRef} anchor={menu.anchor} label={`${app.name} options`}>
          <button type="button" role="menuitem" disabled={!mainTab || !away}
            onClick={() => { setMenu(undefined); if (mainTab) void revertWebAppTab(app.id, mainTab.tabId).catch(fail); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40">
            <RotateCcw size={12} /> Revert to home URL
          </button>
          <button type="button" role="menuitem"
            onClick={() => { setMenu(undefined); void newWebAppTab(app.id).catch(fail); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
            <Plus size={12} /> New tab
          </button>
          <button type="button" role="menuitem" disabled={!mainTab}
            onClick={() => { setMenu(undefined); if (mainTab) void navigateBrowserTab({ tabId: mainTab.tabId, action: "reload" }).catch(fail); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40">
            <RotateCw size={12} /> Reload
          </button>
          {hasNative && <button type="button" role="menuitem"
            onClick={() => { setMenu(undefined); void (poppedOut ? dockWebApp(app.id) : popOutWebApp(app.id)).catch(fail); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
            <AppWindow size={12} /> {poppedOut ? "Dock back into Helm" : "Pop out window"}
          </button>}
          <button type="button" role="menuitem"
            onClick={() => { setMenu(undefined); toggleTray(); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
            {inTray ? <><BellOff size={12} /> Hide from status bar</> : <><Bell size={12} /> Show in status bar</>}
          </button>
          <div className="my-0.5 h-px bg-line" />
          <button type="button" role="menuitem"
            onClick={() => { setMenu(undefined); openWebAppModal({ id: app.id }); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
            <Pencil size={12} /> Edit {app.name}
          </button>
        </SidebarMenu>}

        {subTabs.length > 0 && <div role="group" aria-label={`${app.name} tabs`}
          className="mt-0.5 mb-1 ml-3.5 flex flex-col gap-px border-l border-line pl-2">
          {subTabs.map((subTab) => {
            const subActive = app.id === activeAppId && activeTabId === subTab.tabId;
            const subLabel = subTab.title || urlHost(subTab.url) || app.name;
            return <div key={subTab.tabId} data-app-subtab={subTab.tabId} className="flex flex-col">
              <div
                onContextMenu={(event) => { event.preventDefault(); setMenu({ kind: "tab", app, tab: subTab, anchor: anchorOf(event.currentTarget) }); }}
                onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); void closeBrowserTab(subTab.tabId).catch(fail); } }}
                className={cx("group/sub relative flex items-center rounded-md", subActive ? "bg-active" : "hover:bg-hover")}>
                <button type="button" aria-current={subActive ? "page" : undefined}
                  onClick={(event) => { event.currentTarget.blur(); openWebApp(app.id, subTab.tabId); }}
                  title={`${subLabel}\n${subTab.url}`}
                  className={cx("flex h-[26px] w-full items-center gap-2 rounded-md pr-6 pl-1.5 text-left text-xs transition-colors",
                    subActive ? "text-fg" : "text-fg-3 group-hover/sub:text-fg-2")}>
                  <SubTabFavicon tab={subTab} />
                  <span className="min-w-0 flex-1 truncate">{subLabel}</span>
                </button>
                <button type="button"
                  className="icon-btn absolute right-0.5 size-5 opacity-0 group-hover/sub:opacity-100 focus-visible:opacity-100"
                  title={`Close ${subLabel}`} aria-label={`Close ${subLabel}`}
                  onClick={() => void closeBrowserTab(subTab.tabId).catch(fail)}>
                  <X size={10} />
                </button>
              </div>
              {menu?.kind === "tab" && menu.tab.tabId === subTab.tabId && <SidebarMenu ref={menuRef} anchor={menu.anchor} label={`${subLabel} options`}>
                <button type="button" role="menuitem"
                  onClick={() => { setMenu(undefined); void navigateBrowserTab({ tabId: subTab.tabId, action: "reload" }).catch(fail); }}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
                  <RotateCw size={12} /> Reload
                </button>
                <button type="button" role="menuitem" disabled={!isAwayFromHome(subTab.url, app.url)}
                  onClick={() => { setMenu(undefined); void revertWebAppTab(app.id, subTab.tabId).catch(fail); }}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40">
                  <RotateCcw size={12} /> Revert to home URL
                </button>
                <button type="button" role="menuitem"
                  onClick={() => { setMenu(undefined); void closeBrowserTab(subTab.tabId).catch(fail); }}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
                  <X size={12} /> Close tab
                </button>
              </SidebarMenu>}
            </div>;
          })}
        </div>}
      </div>;
    })}
    {!webApps.length && <button type="button" onClick={() => openWebAppModal({})} className={cx(row, "text-fg-3 hover:bg-hover hover:text-fg-2")}>
      <Plus size={13} /><span className="truncate">Add web app (Slack, Admin, Gmail…)</span></button>}
  </nav>;
}

/** Standalone Apps list (used in tests and focused views). */
export function AppsNav() {
  const {
    webApps, browserTabs, activeAppId, activeAppTabs, appUnread,
    openWebApp, newWebAppTab, closeBrowserTab, openWebAppModal, notify,
  } = useHelmStore(useShallow((state) => ({
    webApps: state.webApps,
    browserTabs: state.browserTabs,
    activeAppId: state.section === "app" ? state.activeAppId : undefined,
    activeAppTabs: state.activeAppTabs,
    appUnread: state.appUnread,
    openWebApp: state.openWebApp,
    newWebAppTab: state.newWebAppTab,
    closeBrowserTab: state.closeBrowserTab,
    openWebAppModal: state.openWebAppModal,
    notify: state.notify,
  })));
  const apps = sortWebApps(webApps);
  const fail = (error: unknown) => notify(errorText(error));

  return <nav aria-label="Apps" className="mt-4 flex flex-col gap-px px-2.5">
    <SectionHeader title="Apps" addLabel="Add web app" onAdd={() => openWebAppModal({})} />
    {apps.map((app) => {
      const appTabs = browserTabs.filter((item) => item.appId === app.id);
      const mainTab = appTabs[0];
      const subTabs = appTabs.slice(1);
      const activeTabId = activeAppId === app.id ? (activeAppTabs[app.id] ?? mainTab?.tabId) : undefined;
      const mainActive = app.id === activeAppId && (!mainTab || activeTabId === mainTab.tabId);
      const unread = appUnread[app.id] ?? 0;

      return <div key={app.id} data-app-id={app.id} className="flex flex-col">
        <div className={cx("group relative flex items-center rounded-md", mainActive ? "bg-active" : "hover:bg-hover")}>
          <button type="button" aria-current={mainActive ? "page" : undefined} onClick={(event) => { event.currentTarget.blur(); openWebApp(app.id, mainTab?.tabId); }}
            className={cx(row, "pr-7", mainActive ? "text-fg" : "text-fg-2 group-hover:text-fg")}>
            {mainTab?.loading ? <Spinner size={13} className="shrink-0" /> : <WebAppIcon app={app} favIconUrl={mainTab?.favIconUrl} />}
            <span className="min-w-0 flex-1 truncate">{app.name}</span>
            {unread > 0
              ? <span className="tnum shrink-0 rounded-[5px] bg-info-soft px-1 text-2xs font-semibold text-info group-hover:opacity-0" aria-label={`${unread} unread notifications`}>{unread}</span>
              : mainTab?.agentActive && <span className="size-1.5 shrink-0 rounded-full bg-info transition-opacity group-hover:opacity-0 group-focus-within:opacity-0" role="img"
                aria-label="An agent is using this app" title="An agent is using this app" />}
          </button>
          <div className="absolute right-1 flex items-center gap-0.5">
            <button type="button" className="icon-btn size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              title={`New tab in ${app.name}`} aria-label={`New tab in ${app.name}`}
              onClick={() => void newWebAppTab(app.id).catch(fail)}><Plus size={11} /></button>
          </div>
        </div>
        {subTabs.length > 0 && <div role="group" aria-label={`${app.name} tabs`}
          className="mt-0.5 mb-1 ml-3.5 flex flex-col gap-px border-l border-line pl-2">
          {subTabs.map((subTab) => {
            const subActive = app.id === activeAppId && activeTabId === subTab.tabId;
            const subLabel = subTab.title || urlHost(subTab.url) || app.name;
            return <div key={subTab.tabId} data-app-subtab={subTab.tabId}
              className={cx("group/sub relative flex items-center rounded-md", subActive ? "bg-active" : "hover:bg-hover")}>
              <button type="button" aria-current={subActive ? "page" : undefined} onClick={(event) => { event.currentTarget.blur(); openWebApp(app.id, subTab.tabId); }}
                className={cx("flex h-[26px] w-full items-center gap-2 rounded-md pr-6 pl-1.5 text-left text-xs transition-colors",
                  subActive ? "text-fg" : "text-fg-3 group-hover/sub:text-fg-2")}>
                <SubTabFavicon tab={subTab} />
                <span className="min-w-0 flex-1 truncate">{subLabel}</span>
              </button>
              <button type="button" className="icon-btn absolute right-0.5 size-5 opacity-0 group-hover/sub:opacity-100 focus-visible:opacity-100"
                title={`Close ${subLabel}`} aria-label={`Close ${subLabel}`}
                onClick={() => void closeBrowserTab(subTab.tabId).catch(fail)}><X size={10} /></button>
            </div>;
          })}
        </div>}
      </div>;
    })}
    {!apps.length && <button type="button" onClick={() => openWebAppModal({})} className={cx(row, "text-fg-3 hover:bg-hover hover:text-fg-2")}>
      <Plus size={13} /><span className="truncate">Add web app (Slack, Admin, Gmail…)</span></button>}
  </nav>;
}

/** Permanent agents first (the default agent leads), then temporary ones. */
export function sidebarAgents(roles: readonly AgentRole[], defaultRoleId?: AgentRole["id"]): AgentRole[] {
  const rank = (role: AgentRole) => (role.id === defaultRoleId ? 0 : role.kind === "permanent" ? 1 : 2);
  return [...roles].sort((a, b) => rank(a) - rank(b));
}

/** Every agent, one click from its chat. */
export function AgentsNav({ onCreate }: { onCreate: () => void }) {
  const { roles, webAppsCount, defaultId, activeRoleId, liveAgents, decisions, secretRequests, unread, openAgent } = useHelmStore(useShallow((state) => ({
    roles: state.roles, webAppsCount: state.webApps.length, defaultId: defaultRoleOf(state)?.id, decisions: state.decisions, secretRequests: state.secretRequests, openAgent: state.openAgent,
    activeRoleId: state.section === "agents"
      ? state.threads.find((thread) => thread.id === state.threadId)?.roleId ?? state.agentRoleId ?? defaultRoleOf(state)?.id : undefined,
    // Strings (not arrays) so unrelated store updates keep this selector shallow-equal.
    liveAgents: [...new Set(state.runs.filter((run) => !isTerminalRunStatus(run.status)).map((run) => run.agentId))].sort().join(" "),
    unread: state.threads.filter((thread) => thread.unreadCount > 0).map((thread) => `${thread.roleId}:${thread.unreadCount}`).sort().join(" "),
  })));
  const pending = { decisions, secretRequests };
  const unreadFor = (id: AgentRole["id"]) => unread.split(" ").filter((item) => item.startsWith(`${id}:`))
    .reduce((sum, item) => sum + Number(item.slice(id.length + 1)), 0);
  return <nav aria-label="Agents" className="mt-4 flex flex-col gap-px px-2.5">
    <SectionHeader title="Agents" addLabel="New agent" onAdd={onCreate} />
    {sidebarAgents(roles, defaultId).map((role, index) => {
      const active = role.id === activeRoleId;
      const waiting = roleWaiting(pending, role.id);
      const blocked = isWaiting(waiting);
      const live = liveAgents.split(" ").includes(role.id);
      const temp = role.kind !== "permanent";
      const count = unreadFor(role.id);
      const shortcutNum = 4 + webAppsCount + index;
      const shortcut = shortcutNum <= 9 ? `  ${modKey}${shortcutNum}` : "";
      return <button key={role.id} type="button" data-agent-id={role.id} data-waiting={blocked || undefined} data-temp={temp || undefined}
        aria-current={active ? "page" : undefined} onClick={() => openAgent(role.id)} title={`${role.description || role.name}${shortcut}`}
        className={cx(row, active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
        <RoleAvatar slug={role.slug} size="sm" />
        <span className={cx("min-w-0 flex-1 truncate", temp && "text-fg-3 group-hover:text-fg-2")}>{role.name}</span>
        {role.id === defaultId && <Star size={10} className="shrink-0 fill-current text-fg-3" aria-label="Default agent" />}
        {temp && <span className="pill h-4 shrink-0 px-1 text-2xs" title="Temporary agent">temp</span>}
        {live && <span className="size-1.5 shrink-0 rounded-full bg-ok" role="img" aria-label="Running" title="Running" />}
        {blocked && <span className="size-1.5 shrink-0 rounded-full bg-warn" role="img" aria-label={waitingLabel(waiting)} title={waitingLabel(waiting)} />}
        {count > 0 && !blocked && <span className="tnum rounded-[5px] bg-info-soft px-1 text-2xs font-semibold text-info">{count}</span>}
      </button>;
    })}
    {!roles.length && <button type="button" onClick={onCreate} className={cx(row, "text-fg-3 hover:bg-hover hover:text-fg-2")}>
      <Plus size={13} /><span>New agent</span></button>}
  </nav>;
}
