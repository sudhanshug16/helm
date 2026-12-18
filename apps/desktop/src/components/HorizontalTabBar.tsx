import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Bot, Globe, Hand, PanelLeftClose, Pin, Plus, RotateCcw, RotateCw, Volume2, VolumeX, X } from "lucide-react";
import type { PodBrowserTab, WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { currentTab, focusAddressBar, sortTabs, urlHost } from "../lib/browser";
import { desktopPlatform } from "../lib/desktop-bridge";
import { modKey } from "../lib/presentation";
import { isAwayFromHome } from "../lib/web-app-routing";
import type { PopoutTarget } from "../lib/popout";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { useBrowserTabMenu } from "./BrowserTabMenu";
import { WebAppIcon } from "./WebAppIcon";
import { cx, Spinner } from "./ui";

/** A Web App as far as its tab strip needs it (a pop-out may show before the pod listed its Web Apps). */
export type TabBarApp = Pick<WebApp, "id" | "name" | "url"> & { icon?: WebApp["icon"] };

/** The tabs a pop-out window hosts, in strip order: a Web App's tabs (main tab first), or every regular Browser tab (pinned first). */
export function popoutTabs(tabs: readonly PodBrowserTab[], target: PopoutTarget): PodBrowserTab[] {
  if (target.kind === "app") return tabs.filter((tab) => tab.appId === target.appId);
  return target.section === "browser" ? sortTabs(tabs.filter((tab) => !tab.appId)) : [];
}

/** Whether a pop-out window shows the Chrome-style strip: always for the Browser, for a Web App only with 2+ tabs. */
export function showsHorizontalTabBar(target: PopoutTarget | undefined, tabs: readonly PodBrowserTab[]): boolean {
  if (!target) return false;
  if (target.kind === "section") return target.section === "browser";
  return popoutTabs(tabs, target).length > 1;
}

/**
 * Padding of the top-most bar in a pop-out window: macOS traffic lights sit at `{ x: 16, y: 14 }`, and Windows / Linux
 * draw `WindowControls` over the right edge (`--wc-pad`).
 */
export function popoutTitlebarPad(platform = desktopPlatform()): string {
  return cx(platform === "mac" ? "pl-[80px]" : "pl-2", platform === "desktop" ? "pr-[calc(0.75rem+var(--wc-pad,0px))]" : "pr-3");
}

function TabFavicon({ tab, app }: { tab: PodBrowserTab; app?: TabBarApp }) {
  if (tab.loading) return <Spinner size={12} className="shrink-0" />;
  if (app) return <WebAppIcon app={app} favIconUrl={tab.favIconUrl} size={14} />;
  if (tab.favIconUrl && /^(https?:|data:image\/)/i.test(tab.favIconUrl)) {
    return <img src={tab.favIconUrl} alt="" width={14} height={14} draggable={false} className="shrink-0 rounded-[3px]" />;
  }
  return <Globe size={13} strokeWidth={1.75} className="shrink-0 text-fg-3" />;
}

/** Right-click menu of a Web App tab in the strip (Browser tabs use the shared Browser tab menu). */
function AppTabMenu({ tab, app, canClose, anchor, onClose }: {
  tab: PodBrowserTab; app: TabBarApp; canClose: boolean; anchor: { x: number; y: number }; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(anchor);
  const { navigateBrowserTab, revertWebAppTab, closeBrowserTab, notify } = useHelmStore(useShallow((state) => ({
    navigateBrowserTab: state.navigateBrowserTab, revertWebAppTab: state.revertWebAppTab, closeBrowserTab: state.closeBrowserTab, notify: state.notify,
  })));
  const fail = (error: unknown) => notify(errorText(error));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof window === "undefined") return;
    const { width, height } = el.getBoundingClientRect();
    setPos({ x: Math.max(8, Math.min(anchor.x, window.innerWidth - width - 8)), y: Math.max(8, Math.min(anchor.y, window.innerHeight - height - 8)) });
  }, [anchor.x, anchor.y]);
  useEffect(() => {
    const onDown = (event: MouseEvent) => { if (ref.current && !ref.current.contains(event.target as Node)) onClose(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);
  const item = "flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent";
  return <div ref={ref} role="menu" aria-label={`${tab.title || urlHost(tab.url) || app.name} options`} data-tab-context-menu
    style={{ left: pos.x, top: pos.y }}
    className="no-drag fixed z-50 flex w-[200px] flex-col gap-px rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop animate-pop-in">
    <button type="button" role="menuitem" className={item}
      onClick={() => { onClose(); void navigateBrowserTab({ tabId: tab.tabId, action: "reload" }).catch(fail); }}>
      <RotateCw size={12} /> Reload
    </button>
    <button type="button" role="menuitem" className={item} disabled={!isAwayFromHome(tab.url, app.url)}
      onClick={() => { onClose(); void revertWebAppTab(app.id, tab.tabId).catch(fail); }}>
      <RotateCcw size={12} /> Revert to home URL
    </button>
    <button type="button" role="menuitem" className={item} disabled={!canClose}
      onClick={() => { onClose(); void closeBrowserTab(tab.tabId).catch(fail); }}>
      <X size={12} /> Close tab
    </button>
  </div>;
}

/**
 * Chrome-style tab strip at the very top of a pop-out window (the window has no sidebar to list its tabs in): every tab of
 * the popped-out Web App, or every regular Browser tab, with live agent / takeover / audio indicators, then `+` and
 * Dock back into Helm. The empty bar space drags the window; every tab and button is `no-drag`.
 */
export function HorizontalTabBar({ target, app }: { target: PopoutTarget; app?: TabBarApp }) {
  const { browserTabs, active, meta, native, openWebApp, openBrowser, openBrowserTab, newWebAppTab, updateBrowserTab, closeBrowserTab, toggleTabMute, dockTarget, notify } =
    useHelmStore(useShallow((state) => ({
      browserTabs: state.browserTabs,
      active: currentTab(state)?.tabId,
      meta: state.browserTabMeta,
      native: state.nativeBrowser,
      openWebApp: state.openWebApp,
      openBrowser: state.openBrowser,
      openBrowserTab: state.openBrowserTab,
      newWebAppTab: state.newWebAppTab,
      updateBrowserTab: state.updateBrowserTab,
      closeBrowserTab: state.closeBrowserTab,
      toggleTabMute: state.toggleTabMute,
      dockTarget: state.dockTarget,
      notify: state.notify,
    })));
  const tabs = popoutTabs(browserTabs, target);
  const browserMenu = useBrowserTabMenu();
  const [appMenu, setAppMenu] = useState<{ tabId: number; x: number; y: number }>();
  const fail = (error: unknown) => notify(errorText(error));
  const isApp = target.kind === "app";
  const fallbackLabel = isApp ? (app?.name ?? target.appId) : "New tab";
  const canCloseAppTab = tabs.length > 1;

  const select = (tab: PodBrowserTab) => {
    if (isApp) openWebApp(target.appId, tab.tabId);
    else {
      openBrowser(tab.tabId);
      void updateBrowserTab({ tabId: tab.tabId, active: true }).catch(() => {});
    }
  };
  const newTab = () => {
    if (isApp) {
      void newWebAppTab(target.appId).catch(fail);
      return;
    }
    void openBrowserTab({ activate: true }).then((opened) => {
      useHelmStore.getState().openBrowser(opened.tabId);
      requestAnimationFrame(() => focusAddressBar());
    }, fail);
  };
  const close = (tab: PodBrowserTab) => void closeBrowserTab(tab.tabId).catch(fail);
  const onContext = (event: ReactMouseEvent<HTMLDivElement>, tab: PodBrowserTab) => {
    event.preventDefault();
    if (!isApp) {
      const rect = event.currentTarget.getBoundingClientRect();
      browserMenu.open(tab, { x: event.clientX, y: event.clientY }, { x: rect.left, y: rect.top, height: rect.height });
      return;
    }
    // Native OS menu in Electron so the popup draws above the WebContentsView (never clipped).
    if (native?.showTabContextMenu) {
      native.showTabContextMenu({ tabId: tab.tabId, x: event.clientX, y: event.clientY });
      return;
    }
    setAppMenu((current) => (current?.tabId === tab.tabId ? undefined : { tabId: tab.tabId, x: event.clientX, y: event.clientY }));
  };
  const menuTab = appMenu ? tabs.find((tab) => tab.tabId === appMenu.tabId) : undefined;

  return <div data-drag-region data-horizontal-tab-bar={target.key}
    className={cx("relative flex h-[40px] shrink-0 items-center gap-1 border-b border-line bg-rail", popoutTitlebarPad())}>
    <div role="tablist" aria-label={isApp ? `${fallbackLabel} tabs` : "Browser tabs"} className="flex min-w-0 shrink items-center gap-1 overflow-hidden">
      {tabs.map((tab) => {
        const selected = tab.tabId === active;
        const label = tab.title || urlHost(tab.url) || fallbackLabel;
        const pinned = !isApp && !!tab.pinned;
        const closable = !pinned && (!isApp || canCloseAppTab);
        const audible = !!meta[tab.tabId]?.audible;
        const muted = !!meta[tab.tabId]?.muted;
        const sleeping = !!meta[tab.tabId]?.sleeping;
        return <div key={tab.tabId} role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1} data-horizontal-tab={tab.tabId}
          data-pinned={pinned || undefined} data-sleeping={sleeping || undefined}
          title={`${label}\n${tab.url}${sleeping ? "\nSleeping to save memory · Click to reload" : ""}`}
          onClick={() => select(tab)}
          onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(tab); } }}
          onContextMenu={(event) => onContext(event, tab)}
          // Middle-click closes a non-pinned tab, like Chrome (mousedown is swallowed so it doesn't start autoscroll).
          onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
          onAuxClick={(event) => { if (event.button === 1 && closable) { event.preventDefault(); close(tab); } }}
          className={cx("no-drag group/tab relative flex h-[30px] cursor-default items-center gap-1.5 rounded-md text-xs transition-colors duration-100",
            pinned ? "w-10 shrink-0 justify-center px-1" : "w-[200px] min-w-[72px] shrink pr-1 pl-2",
            selected ? "bg-active text-fg shadow-[0_1px_0_rgb(255_255_255/0.03)_inset]" : "text-fg-3 hover:bg-hover hover:text-fg-2")}>
          <span className={cx("inline-flex shrink-0", sleeping && !selected && "opacity-50")}><TabFavicon tab={tab} app={isApp ? app : undefined} /></span>
          {!pinned && <span className={cx("min-w-0 flex-1 truncate", sleeping && !selected && "opacity-75")}>{label}</span>}
          {pinned && <Pin size={10} className="shrink-0 text-fg-3" aria-label="Pinned" />}
          {tab.paused
            ? <Hand size={12} className="shrink-0 text-warn" aria-label="Human takeover active" />
            : tab.agentActive && <span title="Agent is working on this tab" className="inline-flex shrink-0">
              <Bot size={12} className="shrink-0 text-info animate-pulse" aria-label="Agent is working on this tab" /></span>}
          {(audible || muted) && <button type="button" className="no-drag icon-btn size-5 shrink-0 text-fg-3 hover:text-fg"
            title={muted ? "Unmute tab" : "Mute tab"} aria-label={muted ? `Unmute ${label}` : `Mute ${label}`}
            onClick={(event) => { event.stopPropagation(); void toggleTabMute(tab.tabId).catch(fail); }}>
            {muted ? <VolumeX size={11} className="text-warn" /> : <Volume2 size={11} />}
          </button>}
          {closable && <button type="button"
            className={cx("no-drag icon-btn size-5 shrink-0", selected ? "opacity-100" : "opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100")}
            title={`Close ${label}`} aria-label={`Close ${label}`}
            onClick={(event) => { event.stopPropagation(); close(tab); }}>
            <X size={11} />
          </button>}
        </div>;
      })}
    </div>
    <button type="button" className="no-drag icon-btn size-7 shrink-0" title={`New tab (${modKey}T)`} aria-label="New tab" data-tab-bar-new onClick={newTab}>
      <Plus size={14} />
    </button>
    <div data-drag-region className="h-full min-w-6 flex-1" />
    <button type="button" data-dock-button={target.key} title="Dock back into Helm" aria-label="Dock back into Helm"
      onClick={() => void dockTarget(target.key).catch(fail)}
      className="no-drag btn btn-ghost h-7 shrink-0 gap-1.5 px-2 text-xs text-fg-3 hover:text-fg">
      <PanelLeftClose size={13} /> <span className="hidden sm:inline">Dock</span>
    </button>
    {!isApp && browserMenu.menu}
    {isApp && app && menuTab && appMenu && <AppTabMenu tab={menuTab} app={app} canClose={canCloseAppTab} anchor={appMenu}
      onClose={() => setAppMenu(undefined)} />}
  </div>;
}
