import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Archive, Check, FolderOpen, GitBranch, ListTodo, MessageSquare, AppWindow, Bell, BellOff, Blocks, Bot, ExternalLink, Globe, LayoutGrid, PanelLeftClose, Pencil, PictureInPicture2, Pin, Plus, RotateCcw, RotateCw, Volume2, VolumeX, X } from "lucide-react";
import { isTerminalRunStatus, type AgentRole, type PodBrowserTab, type Thread, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { helmWaiting, isWaiting, threadWaiting, waitingLabel } from "../lib/attention";
import { chatLabel, earliestOwnerMessage, sidebarRecentChats } from "../lib/chat-list";
import { currentTab, focusAddressBar, sortTabs, sortWebApps, urlHost } from "../lib/browser";
import { navScopeDisplay, shortcutBadge, shortcutKeycap, stepUpLabel } from "../lib/nav-scope";
import { modKey } from "../lib/presentation";
import { liveT3ThreadIds, waitingT3ThreadIds } from "../lib/t3-watches";
import { reorderSidebarKeys, resolveSidebarItems, type SidebarItemKey } from "../lib/sidebar-order";
import { formatBadgeCount, isAwayFromHome } from "../lib/web-app-routing";
import { popoutKeyForApp, popoutKeyForSection, type PopoutKey } from "../lib/popout";
import { canPopOut, errorText, markThreadRead, shownElsewhere, useHelmStore } from "../store/useHelmStore";
import { useBrowserTabMenu } from "./BrowserTabMenu";
import { WebAppIcon } from "./WebAppIcon";
import { cx, Spinner } from "./ui";

const row = "group flex h-[30px] w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] font-medium transition-colors duration-100";

function SectionHeader({ title, addLabel, onAdd }: { title: string; addLabel: string; onAdd: () => void }) {
  return <div className="group/header flex h-6 items-center px-2">
    <h2 className="section-title flex-1">{title}</h2>
    <button type="button" className="icon-btn -mr-0.5 size-5 opacity-60 group-hover/header:opacity-100 focus-visible:opacity-100" title={addLabel} aria-label={addLabel} onClick={onAdd}><Plus size={12} /></button>
  </div>;
}

/** Where a sidebar context menu anchors: the right-clicked row's rect (viewport coordinates). */
interface MenuAnchor { top: number; bottom: number; left: number; width: number }

type AppContextMenuState =
  | { kind: "app"; app: WebApp; mainTab?: PodBrowserTab; anchor: MenuAnchor }
  | { kind: "tab"; app: WebApp; tab: PodBrowserTab; anchor: MenuAnchor }
  | { kind: "section"; sectionId: keyof typeof SECTION_META; anchor: MenuAnchor };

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

/** Close a sidebar context menu on an outside click, Escape, sidebar scroll or window resize (a fixed menu would drift from its row). */
function useSidebarMenuDismiss(open: boolean, close: () => void, menuRef: { current: HTMLDivElement | null }) {
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
    };
    const onMove = (event: Event) => {
      if (!(event.target instanceof Node) || !menuRef.current?.contains(event.target)) close();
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
  }, [open, close, menuRef]);
}

const menuItem = "flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40";

/** At rest, a popped-out sidebar item shows a quiet "open in a separate window" mark (the hover Dock button takes its place). */
export function PoppedOutMark({ popoutKey }: { popoutKey: PopoutKey }) {
  const poppedOut = useHelmStore((state) => shownElsewhere(state, popoutKey));
  if (!poppedOut) return null;
  return <ExternalLink size={11} className="shrink-0 text-fg-3 group-hover:opacity-0" aria-label="Open in separate window" />;
}

/**
 * Hover action on every poppable sidebar item: Pop out into its own window, or (already popped out) Dock back into Helm.
 * Steps aside while ⌘ / Ctrl keycaps are shown; absent without a desktop pop-out bridge.
 */
export function SidebarPopoutButton({ popoutKey, label }: { popoutKey: PopoutKey; label: string }) {
  const { hasNative, poppedOut, modHeld, popOutTarget, dockTarget, notify } = useHelmStore(useShallow((state) => ({
    hasNative: canPopOut(state), poppedOut: shownElsewhere(state, popoutKey), modHeld: state.navModHeld,
    popOutTarget: state.popOutTarget, dockTarget: state.dockTarget, notify: state.notify,
  })));
  if (!hasNative) return null;
  const fail = (error: unknown) => notify(errorText(error));
  return poppedOut
    ? <button type="button" className={cx("icon-btn size-5", hoverAction(modHeld, "group"))} data-sidebar-dock={popoutKey}
      title="Dock back into Helm" aria-label={`Dock ${label} back into Helm`} onClick={() => void dockTarget(popoutKey).catch(fail)}>
      <PanelLeftClose size={11} />
    </button>
    : <button type="button" className={cx("icon-btn size-5", hoverAction(modHeld, "group"))} data-sidebar-popout={popoutKey}
      title="Pop out into separate window" aria-label={`Pop out ${label}`} onClick={() => void popOutTarget(popoutKey).catch(fail)}>
      <PictureInPicture2 size={11} />
    </button>;
}

/** Context-menu item: `Pop out window` / `Dock back into Helm` (only with a desktop pop-out bridge). */
export function PopoutMenuItem({ popoutKey, onPicked }: { popoutKey: PopoutKey; onPicked: () => void }) {
  const { hasNative, poppedOut, popOutTarget, dockTarget, notify } = useHelmStore(useShallow((state) => ({
    hasNative: canPopOut(state), poppedOut: shownElsewhere(state, popoutKey),
    popOutTarget: state.popOutTarget, dockTarget: state.dockTarget, notify: state.notify,
  })));
  if (!hasNative) return null;
  return <button type="button" role="menuitem" className={menuItem}
    onClick={() => { onPicked(); void (poppedOut ? dockTarget(popoutKey) : popOutTarget(popoutKey)).catch((error) => notify(errorText(error))); }}>
    <AppWindow size={12} /> {poppedOut ? "Dock back into Helm" : "Pop out window"}
  </button>;
}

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
    className="tnum shrink-0 text-2xs text-fg-3 tabular-nums transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">{count}</span>;
}

/**
 * `⌘1`…`⌘9` / `Ctrl+1`…`Ctrl+9` keycap on the rows the number keys currently target (top-level items in global
 * scope, the locked item's tabs in item scope). Rendered only while ⌘ / Ctrl is held, in place of the row's
 * trailing count, so the sidebar stays quiet otherwise. Decorative: the row's tooltip already names the shortcut.
 */
export function ScopeBadge({ index, className }: { index: number; className?: string }) {
  const number = shortcutBadge(index);
  const label = shortcutKeycap(index, modKey);
  if (!number || !label) return null;
  return <span aria-hidden data-scope-badge={number} data-scope-keycap={label}
    className={cx("inline-flex h-4 shrink-0 items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-2xs leading-none tabular-nums text-fg-2 shadow-[0_1px_0_rgb(0_0_0/0.12)] animate-fade-in",
      className)}>{label}</span>;
}

/** Hover-only row actions (+ / ×) step aside while ⌘ / Ctrl is held, so they never crowd the keycaps. */
const hoverAction = (keysShown: boolean, group: "group" | "group/sub") => keysShown
  ? "pointer-events-none opacity-0"
  : cx("opacity-0 focus-visible:opacity-100", group === "group" ? "group-hover:opacity-100" : "group-hover/sub:opacity-100");

/** Crisp, quiet container highlight on the sidebar group ⌘1–9 is locked onto (box-shadow ring: zero layout shift). */
const scopeGroupRing = "ring-1 ring-[color-mix(in_srgb,var(--c-fg)_18%,transparent)] bg-hover/40";

const stepUpHint = `${modKey}1–9 switches tabs here · ${stepUpLabel(modKey)} for global sidebar`;

/**
 * Wraps the top-level sidebar navigation (Apps & Workspace + Agents) and shows where ⌘1–9 points:
 * `data-nav-scope` is the effective scope, and right after ⌘Esc / Ctrl+Esc lifts the lock off a
 * multi-tab item the whole area gets a crisp, quiet focus ring (no layout shift: the ring is a box-shadow).
 */
export function NavScopeFrame({ children }: { children: ReactNode }) {
  const display = useHelmStore((state) => navScopeDisplay(state));
  return <div data-nav-scope={display === "item" ? "item" : "global"} data-nav-stepped-up={display === "stepped-up" || undefined}
    title={display === "stepped-up" ? `${modKey}1–9 now targets these sidebar items` : undefined}
    className={cx("mx-1 flex flex-col rounded-xl pb-1 transition-shadow duration-150",
      display === "stepped-up" && "bg-hover/30 ring-1 ring-inset ring-[color-mix(in_srgb,var(--c-fg)_16%,transparent)]")}>
    {children}
  </div>;
}

const SECTION_META = {
  browser: { label: "Browser", icon: Globe },
  board: { label: "Board", icon: LayoutGrid },
  apps: { label: "Apps", icon: Blocks },
} as const;

/**
 * Unified, drag-and-drop reorderable top sidebar navigation (Sites + Browser / Board / Apps).
 * Defaults to Web Apps first at the top, followed by Browser, Board, Apps — drag any row to customize
 * your order, and ⌘1…⌘9 automatically follows your exact order top-to-bottom.
 */
export function PrimaryNav({ boardWaiting }: { boardWaiting: boolean }) {
  const {
    section, webApps, browserTabs, browserTabCount, activeAppId, activeAppTabs, appUnread, appBadges, poppedOutApps, sidebarOrder, hasNative,
    activeBrowserId, browserTabMeta, scopeDisplay, modHeld,
    navigate, openWebApp, newWebAppTab, revertWebAppTab, closeBrowserTab, navigateBrowserTab,
    upsertWebApp, openWebAppModal, setSidebarOrder, notify,
    openBrowser, openBrowserTab, updateBrowserTab, toggleTabMute,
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
    hasNative: canPopOut(state),
    activeBrowserId: state.section === "browser" ? currentTab(state)?.tabId : undefined,
    browserTabMeta: state.browserTabMeta,
    scopeDisplay: navScopeDisplay(state),
    modHeld: state.navModHeld,
    navigate: state.navigate,
    openWebApp: state.openWebApp,
    newWebAppTab: state.newWebAppTab,
    revertWebAppTab: state.revertWebAppTab,
    closeBrowserTab: state.closeBrowserTab,
    navigateBrowserTab: state.navigateBrowserTab,
    upsertWebApp: state.upsertWebApp,
    openWebAppModal: state.openWebAppModal,
    setSidebarOrder: state.setSidebarOrder,
    notify: state.notify,
    openBrowser: state.openBrowser,
    openBrowserTab: state.openBrowserTab,
    updateBrowserTab: state.updateBrowserTab,
    toggleTabMute: state.toggleTabMute,
  })));
  const [menu, setMenu] = useState<AppContextMenuState>();
  const browserMenu = useBrowserTabMenu();
  const [draggingKey, setDraggingKey] = useState<SidebarItemKey>();
  const [dragOverKey, setDragOverKey] = useState<SidebarItemKey>();
  const menuRef = useRef<HTMLDivElement>(null);

  const closeMenu = useCallback(() => setMenu(undefined), []);
  useSidebarMenuDismiss(!!menu, closeMenu, menuRef);

  const items = resolveSidebarItems(webApps, sidebarOrder);
  const currentKeys = items.map((item) => item.key);
  const fail = (error: unknown) => notify(errorText(error));

  const itemLocked = scopeDisplay === "item";
  // Keycaps only while ⌘ / Ctrl is held: on the top-level items, or on the locked item's tabs.
  const globalBadges = modHeld && !itemLocked;
  const itemBadges = modHeld && itemLocked;
  const browserTabsOrdered = sortTabs(browserTabs.filter((tab) => !tab.appId));
  const newBrowserTab = () => void openBrowserTab({ activate: true }).then((opened) => {
    useHelmStore.getState().openBrowser(opened.tabId);
    requestAnimationFrame(() => focusAddressBar());
  }, fail);
  const selectBrowserTab = (tabId: number) => {
    openBrowser(tabId);
    void updateBrowserTab({ tabId, active: true }).catch(() => {});
  };

  const onDropOn = (targetKey: SidebarItemKey) => {
    if (draggingKey && draggingKey !== targetKey) {
      setSidebarOrder(reorderSidebarKeys(currentKeys, draggingKey, targetKey));
    }
    setDraggingKey(undefined);
    setDragOverKey(undefined);
  };

  return <nav aria-label="Workspace" data-nav-scope={itemLocked ? "item" : "global"} className="relative flex flex-col gap-px px-1.5">
    <SectionHeader title="Workspace" addLabel="Add site" onAdd={() => openWebAppModal({})} />
    {items.map((entry, index) => {
      const shortcut = index < 9 ? `  ${modKey}${index + 1}` : "";
      const isOver = dragOverKey === entry.key && draggingKey && draggingKey !== entry.key;

      const dragProps = {
        draggable: true,
        onDragStart: (event: DragEvent<HTMLDivElement>) => { setDraggingKey(entry.key); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", entry.key); },
        onDragOver: (event: DragEvent<HTMLDivElement>) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; if (dragOverKey !== entry.key) setDragOverKey(entry.key); },
        onDragLeave: () => { if (dragOverKey === entry.key) setDragOverKey(undefined); },
        onDrop: (event: DragEvent<HTMLDivElement>) => { event.preventDefault(); onDropOn(entry.key); },
        onDragEnd: () => { setDraggingKey(undefined); setDragOverKey(undefined); },
      };
      const badge = globalBadges ? <ScopeBadge index={index} /> : undefined;

      if (entry.kind === "section" && entry.sectionId === "browser") {
        const meta = SECTION_META.browser;
        const locked = itemLocked && section === "browser";
        // With tabs open the active *tab* row carries the highlight (Arc-style); the start page highlights the header.
        const headerActive = section === "browser" && activeBrowserId === undefined;
        const browserKey = popoutKeyForSection("browser");
        return <div key={entry.key} data-sidebar-key={entry.key} data-scope-locked={locked || undefined} {...dragProps}
          className={cx("flex flex-col rounded-md", isOver ? "ring-1 ring-info" : locked && scopeGroupRing, draggingKey === entry.key && "opacity-50")}>
          <div
            onContextMenu={(event) => { event.preventDefault(); setMenu({ kind: "section", sectionId: "browser", anchor: anchorOf(event.currentTarget) }); }}
            className={cx("group relative flex items-center rounded-md", headerActive ? "bg-active" : "hover:bg-hover")}>
            <button type="button" aria-current={headerActive ? "page" : undefined}
              onClick={(event) => { event.currentTarget.blur(); openBrowser(); }}
              title={`${meta.label}${shortcut}${locked ? `\n${stepUpHint}` : ""}\nRight-click for options · Drag to reorder`}
              className={cx(row, !modHeld && (hasNative ? "group-hover:pr-12" : "group-hover:pr-7"), section === "browser" ? "text-fg" : "text-fg-2 group-hover:text-fg")}>
              <Globe size={15} strokeWidth={section === "browser" ? 2 : 1.75} className={cx("shrink-0", section === "browser" ? "text-fg" : "text-fg-3 group-hover:text-fg-2")} />
              <span className="min-w-0 flex-1 truncate text-left">{meta.label}</span>
              <PoppedOutMark popoutKey={browserKey} />
              {badge ?? <BrowserTabCount count={browserTabCount} />}
            </button>
            <div className="absolute right-1.5 flex items-center gap-0.5">
              <SidebarPopoutButton popoutKey={browserKey} label={meta.label} />
              <button type="button" className={cx("icon-btn size-5", hoverAction(modHeld, "group"))}
                title={`New browser tab  ${modKey}T`} aria-label="New browser tab" onClick={newBrowserTab}>
                <Plus size={11} />
              </button>
            </div>
          </div>
          {menu?.kind === "section" && menu.sectionId === "browser" && <SidebarMenu ref={menuRef} anchor={menu.anchor} label="Browser options">
            <button type="button" role="menuitem" className={menuItem} onClick={() => { setMenu(undefined); newBrowserTab(); }}>
              <Plus size={12} /> New tab
            </button>
            <PopoutMenuItem popoutKey={browserKey} onPicked={closeMenu} />
          </SidebarMenu>}
          {browserTabsOrdered.length > 0 && <div role="group" aria-label="Browser tabs" data-browser-tabs
            className="mt-0.5 mb-1 ml-[15px] flex flex-col gap-px border-l border-line pl-2">
            {browserTabsOrdered.map((tab, tabIndex) => <BrowserTabRow key={tab.tabId} tab={tab} active={tab.tabId === activeBrowserId}
              badgeIndex={itemBadges && locked ? tabIndex : undefined} audible={!!browserTabMeta[tab.tabId]?.audible} muted={!!browserTabMeta[tab.tabId]?.muted}
              sleeping={!!browserTabMeta[tab.tabId]?.sleeping}
              onSelect={() => selectBrowserTab(tab.tabId)}
              onClose={() => void closeBrowserTab(tab.tabId).catch(fail)}
              onToggleMute={() => void toggleTabMute(tab.tabId).catch(fail)}
              onContext={(point, anchor) => browserMenu.open(tab, point, anchor)} />)}
          </div>}
        </div>;
      }

      if (entry.kind === "section") {
        const meta = SECTION_META[entry.sectionId];
        const Icon = meta.icon;
        const active = section === entry.sectionId;
        const sectionKey = popoutKeyForSection(entry.sectionId);
        return <div key={entry.key} data-sidebar-key={entry.key} {...dragProps}
          className={cx("rounded-md", isOver && "ring-1 ring-info", draggingKey === entry.key && "opacity-50")}>
          <div className="group relative flex items-center rounded-md"
            onContextMenu={(event) => {
              if (!hasNative) return;
              event.preventDefault();
              setMenu({ kind: "section", sectionId: entry.sectionId, anchor: anchorOf(event.currentTarget) });
            }}>
            <button type="button" onClick={() => navigate(entry.sectionId)} aria-current={active ? "page" : undefined}
              title={`${meta.label}${shortcut}${hasNative ? "\nRight-click for options" : ""}\nDrag to reorder`}
              className={cx(row, hasNative && !modHeld && "group-hover:pr-7", active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
              <Icon size={15} strokeWidth={active ? 2 : 1.75} className={cx("shrink-0", active ? "text-fg" : "text-fg-3 group-hover:text-fg-2")} />
              <span className="min-w-0 flex-1 truncate text-left">{meta.label}</span>
              <PoppedOutMark popoutKey={sectionKey} />
              {entry.sectionId === "board" && boardWaiting && <span className="size-1.5 shrink-0 rounded-full bg-warn" role="img" aria-label="Tasks waiting on approval" title="Tasks waiting on approval" />}
              {badge}
            </button>
            <div className="absolute right-1.5 flex items-center gap-0.5">
              <SidebarPopoutButton popoutKey={sectionKey} label={meta.label} />
            </div>
          </div>
          {menu?.kind === "section" && menu.sectionId === entry.sectionId && <SidebarMenu ref={menuRef} anchor={menu.anchor} label={`${meta.label} options`}>
            <PopoutMenuItem popoutKey={sectionKey} onPicked={closeMenu} />
          </SidebarMenu>}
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
      const appKey = popoutKeyForApp(app.id);
      const poppedOut = poppedOutApps.includes(app.id);
      const locked = itemLocked && app.id === activeAppId;
      // The keycap takes the unread badge's place (never both).
      const appKeycap = globalBadges || (itemBadges && locked);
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

      return <div key={entry.key} data-app-id={app.id} data-sidebar-key={entry.key} data-scope-locked={locked || undefined} {...dragProps}
        className={cx("flex flex-col rounded-md", isOver ? "ring-1 ring-info" : locked && scopeGroupRing, draggingKey === entry.key && "opacity-50")}>
        <div
          onContextMenu={(event) => { event.preventDefault(); setMenu({ kind: "app", app, mainTab, anchor: anchorOf(event.currentTarget) }); }}
          className={cx("group relative flex items-center rounded-md", mainActive ? "bg-active" : "hover:bg-hover")}>
          <button type="button" aria-current={mainActive ? "page" : undefined}
            onClick={(event) => { event.currentTarget.blur(); openWebApp(app.id, mainTab?.tabId); }}
            title={`${app.name}${shortcut}${poppedOut ? " · Popped out" : ""}\n${mainTab?.url || app.url}${locked ? `\n${stepUpHint}` : ""}\nRight-click for options · Drag to reorder`}
            className={cx(row, !modHeld && (hasNative ? "group-hover:pr-12" : "group-hover:pr-7"), mainActive ? "text-fg" : "text-fg-2 group-hover:text-fg")}>
            {mainTab?.loading ? <Spinner size={13} className="shrink-0" /> : <WebAppIcon app={app} favIconUrl={mainTab?.favIconUrl} />}
            <span className="min-w-0 flex-1 truncate">{app.name}</span>
            <PoppedOutMark popoutKey={appKey} />
            {appKeycap ? <ScopeBadge index={locked ? 0 : index} /> : unread > 0
              ? <span className="tnum shrink-0 rounded-[5px] bg-info-soft px-1 text-2xs font-semibold text-info group-hover:opacity-0" aria-label={`${unread} unread notifications`}>{formatBadgeCount(unread, false)}</span>
              : hasDot
                ? <span className="size-1.5 shrink-0 rounded-full bg-info group-hover:opacity-0" role="img" aria-label="Unread activity" title="Unread activity" />
                : mainTab?.agentActive && <span className="size-1.5 shrink-0 rounded-full bg-info transition-opacity group-hover:opacity-0 group-focus-within:opacity-0" role="img"
                  aria-label="An agent is using this site" title="An agent is using this site" />}
          </button>
          <div className="absolute right-1.5 flex items-center gap-0.5">
            <SidebarPopoutButton popoutKey={appKey} label={app.name} />
            <button type="button"
              className={cx("icon-btn size-5", hoverAction(modHeld, "group"))}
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
          <PopoutMenuItem popoutKey={appKey} onPicked={closeMenu} />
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
          className="mt-0.5 mb-1 ml-[15px] flex flex-col gap-px border-l border-line pl-2">
          {subTabs.map((subTab, subIndex) => {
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
                  className={cx("flex h-[26px] w-full items-center gap-2 rounded-md pl-1.5 text-left text-xs transition-colors",
                    itemBadges && locked ? "pr-2" : "pr-2 group-hover/sub:pr-6",
                    subActive ? "text-fg" : "text-fg-3 group-hover/sub:text-fg-2")}>
                  <SubTabFavicon tab={subTab} />
                  <span className="min-w-0 flex-1 truncate">{subLabel}</span>
                  {itemBadges && locked && <ScopeBadge index={subIndex + 1} />}
                </button>
                <button type="button"
                  className={cx("icon-btn absolute right-1 size-5", hoverAction(modHeld, "group/sub"))}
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
      <Plus size={13} /><span className="truncate">Add site (Slack, Admin, Gmail…)</span></button>}
    {browserMenu.menu}
  </nav>;
}

/**
 * One regular Browser tab nested under the sidebar's Browser entry (Arc-style), in the same visual pattern
 * as a Web App sub-tab: favicon / spinner, title, pin / agent / audio indicators, hover close, middle-click
 * close, and a right-click menu (native OS menu in Helm Desktop, fixed popover otherwise — zero layout shift).
 */
export function BrowserTabRow({ tab, active, badgeIndex, audible, muted, sleeping, onSelect, onClose, onToggleMute, onContext }: {
  tab: PodBrowserTab;
  active: boolean;
  /** ⌘1–9 index while the Browser is the locked scope and ⌘ / Ctrl is held (shows the keycap, hides the hover close). */
  badgeIndex?: number;
  audible?: boolean;
  muted?: boolean;
  /** True when the tab's renderer is discarded / lazily restored (Memory Saver). */
  sleeping?: boolean;
  onSelect: () => void;
  onClose: () => void;
  onToggleMute: () => void;
  /** Right-click: `point` in window coordinates, `anchor` the row's rect. */
  onContext: (point: { x: number; y: number }, anchor: { x: number; y: number; width: number; height: number }) => void;
}) {
  const label = tab.title || urlHost(tab.url) || "New tab";
  const showAudio = audible || muted;
  return <div data-browser-tab={tab.tabId} data-pinned={tab.pinned || undefined} data-sleeping={sleeping || undefined}
    onContextMenu={(event) => {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onContext({ x: event.clientX, y: event.clientY }, { x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    }}
    // Middle-click closes a regular tab, like Chrome (mousedown is swallowed so it doesn't start autoscroll).
    onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
    onAuxClick={(event) => { if (event.button === 1 && !tab.pinned) { event.preventDefault(); onClose(); } }}
    className={cx("group/sub relative flex items-center rounded-md", active ? "bg-active" : "hover:bg-hover")}>
    <button type="button" aria-current={active ? "page" : undefined}
      onClick={(event) => { event.currentTarget.blur(); onSelect(); }}
      title={`${label}\n${tab.url}${sleeping ? "\nSleeping to save memory · Click to reload" : ""}${tab.pinned ? "\nPinned · Right-click to unpin or manage tab" : "\nRight-click for tab options"}`}
      className={cx("flex h-[26px] w-full items-center gap-2 rounded-md pl-1.5 text-left text-xs transition-colors",
        badgeIndex !== undefined ? "pr-2" : showAudio ? "pr-11" : "pr-2 group-hover/sub:pr-6", active ? "text-fg" : "text-fg-3 group-hover/sub:text-fg-2")}>
      <span className={cx("inline-flex shrink-0", sleeping && !active && "opacity-50")}><SubTabFavicon tab={tab} /></span>
      <span className={cx("min-w-0 flex-1 truncate", sleeping && !active && "opacity-75")}>{label}</span>
      {tab.pinned && <Pin size={9} className="shrink-0 text-fg-3" aria-label="Pinned" />}
      {tab.agentActive && <Bot size={10} className="shrink-0 text-info" aria-label="Agent active" />}
      {badgeIndex !== undefined && <ScopeBadge index={badgeIndex} />}
    </button>
    {showAudio && badgeIndex === undefined && <button type="button" className="icon-btn absolute right-6 size-5 text-fg-3 hover:text-fg"
      title={muted ? "Unmute tab" : "Mute tab"} aria-label={muted ? `Unmute ${label}` : `Mute ${label}`} onClick={onToggleMute}>
      {muted ? <VolumeX size={10} className="text-warn" /> : <Volume2 size={10} />}
    </button>}
    {!tab.pinned && <button type="button"
      className={cx("icon-btn absolute right-1 size-5", hoverAction(badgeIndex !== undefined, "group/sub"))}
      title={`Close ${label}`} aria-label={`Close ${label}`} onClick={onClose}>
      <X size={10} />
    </button>}
  </div>;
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

  return <nav aria-label="Sites" className="mt-4 flex flex-col gap-px px-2.5">
    <SectionHeader title="Sites" addLabel="Add site" onAdd={() => openWebAppModal({})} />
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
            className={cx(row, "group-hover:pr-7", mainActive ? "text-fg" : "text-fg-2 group-hover:text-fg")}>
            {mainTab?.loading ? <Spinner size={13} className="shrink-0" /> : <WebAppIcon app={app} favIconUrl={mainTab?.favIconUrl} />}
            <span className="min-w-0 flex-1 truncate">{app.name}</span>
            {unread > 0
              ? <span className="tnum shrink-0 rounded-[5px] bg-info-soft px-1 text-2xs font-semibold text-info group-hover:opacity-0" aria-label={`${unread} unread notifications`}>{unread}</span>
              : mainTab?.agentActive && <span className="size-1.5 shrink-0 rounded-full bg-info transition-opacity group-hover:opacity-0 group-focus-within:opacity-0" role="img"
                aria-label="An agent is using this site" title="An agent is using this site" />}
          </button>
          <div className="absolute right-1.5 flex items-center gap-0.5">
            <button type="button" className="icon-btn size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              title={`New tab in ${app.name}`} aria-label={`New tab in ${app.name}`}
              onClick={() => void newWebAppTab(app.id).catch(fail)}><Plus size={11} /></button>
          </div>
        </div>
        {subTabs.length > 0 && <div role="group" aria-label={`${app.name} tabs`}
          className="mt-0.5 mb-1 ml-[15px] flex flex-col gap-px border-l border-line pl-2">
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
      <Plus size={13} /><span className="truncate">Add site (Slack, Admin, Gmail…)</span></button>}
  </nav>;
}

/** Permanent agents first (the default agent leads), then temporary ones. */
export function sidebarAgents(roles: readonly AgentRole[], defaultRoleId?: AgentRole["id"]): AgentRole[] {
  const rank = (role: AgentRole) => (role.id === defaultRoleId ? 0 : role.kind === "permanent" ? 1 : 2);
  return [...roles].sort((a, b) => rank(a) - rank(b));
}

/**
 * One recent / unread chat nested under the sidebar's `Chat` entry (Arc-style, like a Browser tab row): live
 * spinner or kind icon, title, waiting / unread dot, and a hover quick action (Mark read when unread, else Archive).
 */
export function SidebarChatRow({ thread, title, active, live, waiting, t3Live = false, badgeIndex, modHeld = false, onOpen, onMarkRead, onArchive }: {
  thread: Thread; title: string; active: boolean; live: boolean; waiting?: string;
  /** A linked T3 Code thread is still working (Helm's own run may already be done). */
  t3Live?: boolean;
  /** Locked onto Chat with ⌘ / Ctrl held: this row's ⌘N keycap (0-based), shown in place of the dots. */
  badgeIndex?: number;
  /** ⌘ / Ctrl held: the hover quick action steps aside so it never covers a keycap. */
  modHeld?: boolean;
  onOpen: () => void; onMarkRead: () => void; onArchive: () => void;
}) {
  const Icon = thread.parentThreadId ? GitBranch : thread.kind === "task_thread" ? ListTodo : MessageSquare;
  const unread = thread.unreadCount > 0;
  const badged = badgeIndex !== undefined;
  const actionClass = cx("icon-btn absolute right-0.5 size-5", hoverAction(modHeld, "group/sub"));
  return <div data-sidebar-chat={thread.id} data-unread={unread || undefined}
    className={cx("group/sub relative flex items-center rounded-md", active ? "bg-active" : "hover:bg-hover")}>
    <button type="button" aria-current={active ? "page" : undefined} title={title}
      onClick={(event) => { event.currentTarget.blur(); onOpen(); }}
      className={cx("flex h-[26px] w-full items-center gap-2 rounded-md pr-2 pl-1.5 text-left text-xs transition-colors", !modHeld && "group-hover/sub:pr-6",
        active || unread ? "text-fg" : "text-fg-3 group-hover/sub:text-fg-2", unread && "font-medium")}>
      {live ? <Spinner size={12} className="shrink-0" /> : <Icon size={12} strokeWidth={1.75} className={cx("shrink-0", active ? "text-info" : "text-fg-3")} />}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {badged ? <ScopeBadge index={badgeIndex} />
        : (waiting || unread || t3Live) && <span className="flex shrink-0 items-center gap-1 transition-opacity group-hover/sub:opacity-0 group-focus-within/sub:opacity-0">
          {t3Live && <span data-sidebar-t3="running" title="Running in T3 Code" aria-label="Running in T3 Code"
            className="rounded-[4px] bg-info-soft px-1 text-2xs leading-[14px] font-medium text-info">T3</span>}
          {waiting && <span className="size-1.5 rounded-full bg-warn" role="img" aria-label={waiting} title={waiting} />}
          {unread && <span className="size-1.5 rounded-full bg-info" role="img" aria-label="Unread" />}
        </span>}
    </button>
    {unread
      ? <button type="button" className={actionClass}
        title="Mark read" aria-label={`Mark ${title} read`} onClick={onMarkRead}><Check size={11} /></button>
      : <button type="button" className={actionClass}
        title="Archive chat" aria-label={`Archive ${title}`} onClick={onArchive}><Archive size={10} /></button>}
  </div>;
}

/** Chat and a light project lens on the existing board. */
export function AgentsNav(_props: { onCreate?: () => void } = {}) {
  const { primaryCount, modHeld, scopeDisplay, section, threadId, threads, runs, messages, projects, tasks, activeProjectId,
    openChat, openThread, openChatList, bulkUpdateThreads, notify, navigate, setActiveProject, openProjectModal, secretRequests, hasNative, t3Watches } = useHelmStore(useShallow((s) => ({
    primaryCount: resolveSidebarItems(s.webApps, s.sidebarOrder).length,
    modHeld: s.navModHeld, scopeDisplay: navScopeDisplay(s), section: s.section, threadId: s.threadId,
    threads: s.threads, runs: s.runs, messages: s.messages, projects: s.projects, tasks: s.tasks, activeProjectId: s.activeProjectId,
    openChat: s.openChat, openThread: s.openThread, openChatList: s.openChatList, bulkUpdateThreads: s.bulkUpdateThreads, notify: s.notify,
    navigate: s.navigate, setActiveProject: s.setActiveProject, openProjectModal: s.openProjectModal,
    secretRequests: s.secretRequests, hasNative: canPopOut(s), t3Watches: s.t3Watches,
  })));
  const [chatMenu, setChatMenu] = useState<MenuAnchor>();
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const closeChatMenu = useCallback(() => setChatMenu(undefined), []);
  useSidebarMenuDismiss(!!chatMenu, closeChatMenu, chatMenuRef);
  const chatKey = popoutKeyForSection("agents");
  const pending = { secretRequests };
  const waiting = [helmWaiting(pending)].filter(isWaiting);
  // Unread chats, the same set the Chats rail's `Unread` tab lists (plus main threads, which `Chat` itself opens).
  const recent = sidebarRecentChats(threads);
  const count = recent.totalUnread;
  const live = new Set(runs.filter((run) => !isTerminalRunStatus(run.status)).map((run) => run.threadId));
  const t3Live = liveT3ThreadIds({ t3Watches });
  const t3Waiting = waitingT3ThreadIds({ t3Watches });
  const fail = (error: unknown) => notify(errorText(error));
  // Like the Browser group: an open nested chat carries the highlight; otherwise (main thread) the `Chat` row does.
  const chatOpen = section === "agents" && recent.items.some((thread) => thread.id === threadId);
  const headerActive = section === "agents" && !chatOpen;
  // ⌘1–9 locked onto Chat (like a multi-tab Web App): ⌘1 = main thread, ⌘2… = the nested recent chats.
  const locked = scopeDisplay === "item" && section === "agents";
  const itemBadges = modHeld && locked;
  const globalBadges = modHeld && scopeDisplay !== "item";
  const shortcut = locked ? `  ${shortcutKeycap(0, modKey)}` : primaryCount < 9 ? `  ${modKey}${primaryCount + 1}` : "";
  return <nav aria-label="Chat and projects" className="flex flex-col gap-px px-1.5">
    <div data-sidebar-key="section:agents" data-scope-locked={locked || undefined} className={cx("flex flex-col gap-px rounded-md", locked && scopeGroupRing)}>
      <div className="group relative flex items-center rounded-md"
        onContextMenu={(event) => { if (!hasNative) return; event.preventDefault(); setChatMenu(anchorOf(event.currentTarget)); }}>
        <button type="button" title={`Chat${shortcut}${locked ? `\n${stepUpHint}` : ""}${hasNative ? "\nRight-click for options" : ""}`} data-waiting={waiting.length > 0 || undefined} aria-current={headerActive ? "page" : undefined}
          onClick={() => openChat()}
          className={cx(row, hasNative && !modHeld && "group-hover:pr-7", headerActive ? "bg-active text-fg" : section === "agents" ? "text-fg hover:bg-hover" : "text-fg-2 hover:bg-hover hover:text-fg")}>
          <MessageSquare size={15} strokeWidth={section === "agents" ? 2 : 1.75} className={cx("shrink-0", section === "agents" ? "text-fg" : "text-fg-3 group-hover:text-fg-2")} />
          <span className="min-w-0 flex-1 truncate text-left">Chat</span>
          <PoppedOutMark popoutKey={chatKey} />
          {waiting.length > 0 && <span className="size-1.5 shrink-0 rounded-full bg-warn" aria-label={waiting.map(waitingLabel).join(", ")} title={waiting.map(waitingLabel).join(", ")} />}
          {itemBadges ? <ScopeBadge index={0} />
            : globalBadges ? <ScopeBadge index={primaryCount} />
            : count > 0 && <span className="tnum shrink-0 rounded-[5px] bg-info-soft px-1 text-2xs font-semibold text-info" aria-label={`${count} unread ${count === 1 ? "chat" : "chats"}`}>{count}</span>}
        </button>
        <div className="absolute right-1.5 flex items-center gap-0.5">
          <SidebarPopoutButton popoutKey={chatKey} label="Chat" />
        </div>
      </div>
      {chatMenu && <SidebarMenu ref={chatMenuRef} anchor={chatMenu} label="Chat options">
        <PopoutMenuItem popoutKey={chatKey} onPicked={closeChatMenu} />
      </SidebarMenu>}
      {recent.items.length > 0 && <div role="group" aria-label="Recent chats" data-sidebar-chats
        className="mt-0.5 mb-1 ml-[15px] flex flex-col gap-px border-l border-line pl-2">
        {recent.items.map((thread, chatIndex) => {
          const blocked = threadWaiting(pending, thread);
          const linkedTask = thread.taskId ? tasks.find((task) => task.id === thread.taskId) : undefined;
          const { title } = chatLabel(thread, earliestOwnerMessage(messages[thread.id]), linkedTask);
          const hasT3Live = t3Live.has(thread.id);
          const helmWaitingLabel = isWaiting(blocked) ? waitingLabel(blocked) : undefined;
          const t3WaitingLabel = !hasT3Live && t3Waiting.has(thread.id) ? "T3 waiting for input" : undefined;
          return <SidebarChatRow key={thread.id} thread={thread} title={title} live={live.has(thread.id) || hasT3Live} t3Live={hasT3Live}
            active={section === "agents" && threadId === thread.id}
            waiting={helmWaitingLabel && t3WaitingLabel ? `${helmWaitingLabel}, ${t3WaitingLabel}` : helmWaitingLabel ?? t3WaitingLabel}
            badgeIndex={itemBadges ? chatIndex + 1 : undefined} modHeld={modHeld}
            onOpen={() => openThread(thread.id)}
            onMarkRead={() => void markThreadRead(thread.id).catch(fail)}
            onArchive={() => void bulkUpdateThreads([thread.id], "archive").catch(fail)} />;
        })}
        {recent.overflowUnread > 0 && <button type="button" data-sidebar-chats-more onClick={() => openChatList("unread")}
          title="Show every unread chat"
          className="flex h-[22px] w-full items-center rounded-md pl-[26px] text-left text-2xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2">
          +{recent.overflowUnread} more unread
        </button>}
      </div>}
    </div>
    <div className="mt-3"><SectionHeader title="Projects" addLabel="New project" onAdd={() => openProjectModal({ mode: "create" })} /></div>
    {projects.filter(p => !p.archivedAt).map(p => <button key={p.id} className={cx(row,
        section === "board" && activeProjectId === p.id ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}
        onClick={() => { setActiveProject(p.id); navigate("board"); }}>
      <FolderOpen size={15} strokeWidth={1.75} className="shrink-0" style={{ color: p.color }} />
      <span className="min-w-0 flex-1 truncate">{p.name}</span>
      <span className="tnum shrink-0 text-2xs text-fg-3">{tasks.filter(t => t.projectId === p.id).length || ""}</span>
    </button>)}
  </nav>;
}
