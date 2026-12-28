import type { MouseEvent as ReactMouseEvent } from "react";
import { Bot, Globe, Hand, PanelLeftClose, Pin, Plus, Volume2, VolumeX, X } from "lucide-react";
import type { PodBrowserTab, WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { currentTab, focusAddressBar, sortTabs, urlHost } from "../lib/browser";
import { desktopPlatform } from "../lib/desktop-bridge";
import { navScopeDisplay } from "../lib/nav-scope";
import { modKey } from "../lib/presentation";
import type { PopoutTarget } from "../lib/popout";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { useBrowserTabMenu } from "./BrowserTabMenu";
import { ScopeBadge } from "./SidebarNav";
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

/**
 * Chrome-style tab strip at the very top of a pop-out window (the window has no sidebar to list its tabs in): every tab of
 * the popped-out Web App, or every regular Browser tab, with live agent / takeover / audio indicators, then `+` and
 * Dock back into Helm. The empty bar space drags the window; every tab and button is `no-drag`.
 */
export function HorizontalTabBar({ target, app, docked = false }: { target: PopoutTarget; app?: TabBarApp; docked?: boolean }) {
  const { browserTabs, active, meta, native, modHeld, scopeDisplay, section, activeAppId, openWebApp, openBrowser, openBrowserTab, newWebAppTab, updateBrowserTab, closeBrowserTab, toggleTabMute, dockTarget, notify } =
    useHelmStore(useShallow((state) => ({
      browserTabs: state.browserTabs,
      active: currentTab(state)?.tabId,
      meta: state.browserTabMeta,
      native: state.nativeBrowser,
      modHeld: state.navModHeld,
      scopeDisplay: navScopeDisplay(state),
      section: state.section,
      activeAppId: state.activeAppId,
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
  const fail = (error: unknown) => notify(errorText(error));
  const isApp = target.kind === "app";
  const showShortcutBadges = modHeld && (docked
    ? scopeDisplay === "item" && (isApp ? section === "app" && activeAppId === target.appId : section === "browser")
    : tabs.length >= 2);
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
    native?.showTabContextMenu?.({ tabId: tab.tabId, x: event.clientX, y: event.clientY });
  };

  return <div data-drag-region data-horizontal-tab-bar={target.key}
    className={cx("relative flex h-[40px] shrink-0 items-center gap-1 border-b border-line bg-rail",
      docked ? "pl-2 pr-[calc(0.5rem+var(--wc-pad,0px))]" : popoutTitlebarPad())}
    data-docked={docked || undefined}>
    <div role="tablist" aria-label={isApp ? `${fallbackLabel} tabs` : "Browser tabs"}
      className="flex min-w-0 shrink items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {tabs.map((tab, tabIndex) => {
        const selected = tab.tabId === active;
        const label = tab.title || urlHost(tab.url) || fallbackLabel;
        const pinned = !isApp && !!tab.pinned;
        const closable = !pinned && (!isApp || canCloseAppTab);
        const audible = !!meta[tab.tabId]?.audible;
        const muted = !!meta[tab.tabId]?.muted;
        const sleeping = !!meta[tab.tabId]?.sleeping;
        const frozen = !!meta[tab.tabId]?.frozen && !sleeping;
        const lifecycleHint = sleeping
          ? "\nSleeping to save memory · Click to reload (scroll & drafts restored)"
          : frozen
            ? "\nPaused to save CPU · Click to resume instantly"
            : "";
        return <div key={tab.tabId} role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1} data-no-drag data-horizontal-tab={tab.tabId}
          data-pinned={pinned || undefined} data-sleeping={sleeping || undefined} data-frozen={frozen || undefined}
          title={`${label}\n${tab.url}${lifecycleHint}`}
          onClick={() => select(tab)}
          onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(tab); } }}
          onContextMenu={(event) => onContext(event, tab)}
          // Middle-click closes a non-pinned tab, like Chrome (mousedown is swallowed so it doesn't start autoscroll).
          onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
          onAuxClick={(event) => { if (event.button === 1 && closable) { event.preventDefault(); close(tab); } }}
          className={cx("no-drag group/tab relative flex h-[30px] cursor-default items-center gap-1.5 rounded-md text-xs transition-colors duration-100",
            pinned ? "w-10 shrink-0 justify-center px-1" : "w-[200px] min-w-[96px] shrink pr-1 pl-2",
            selected ? "bg-active text-fg shadow-[0_1px_0_rgb(255_255_255/0.03)_inset]" : "text-fg-3 hover:bg-hover hover:text-fg-2")}>
          {showShortcutBadges && pinned ? (
            <ScopeBadge index={tabIndex} />
          ) : <>
            <span className={cx("inline-flex shrink-0", !selected && (sleeping ? "opacity-50" : frozen && "opacity-70"))}><TabFavicon tab={tab} app={isApp ? app : undefined} /></span>
            {!pinned && <span className={cx("min-w-0 flex-1 truncate", !selected && (sleeping ? "opacity-75" : frozen && "opacity-85"))}>{label}</span>}
            {pinned && <Pin size={10} className="shrink-0 text-fg-3" aria-label="Pinned" />}
            {tab.paused
              ? <Hand size={12} className="shrink-0 text-warn" aria-label="Human takeover active" />
              : tab.agentActive && <span title="Agent is working on this tab" className="inline-flex shrink-0">
                <Bot size={12} className="shrink-0 text-info animate-pulse" aria-label="Agent is working on this tab" /></span>}
            {(audible || muted) && !showShortcutBadges && <button type="button" className="no-drag icon-btn size-5 shrink-0 text-fg-3 hover:text-fg"
              title={muted ? "Unmute tab" : "Mute tab"} aria-label={muted ? `Unmute ${label}` : `Mute ${label}`}
              onClick={(event) => { event.stopPropagation(); void toggleTabMute(tab.tabId).catch(fail); }}>
              {muted ? <VolumeX size={11} className="text-warn" /> : <Volume2 size={11} />}
            </button>}
            {showShortcutBadges ? (
              <ScopeBadge index={tabIndex} />
            ) : closable && <button type="button"
              className={cx("no-drag icon-btn size-5 shrink-0", selected ? "opacity-100" : "opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100")}
              title={`Close ${label}`} aria-label={`Close ${label}`}
              onClick={(event) => { event.stopPropagation(); close(tab); }}>
              <X size={11} />
            </button>}
          </>}
        </div>;
      })}
    </div>
    <button type="button" data-no-drag className="no-drag icon-btn size-7 shrink-0" title={`New tab (${modKey}T)`} aria-label="New tab" data-tab-bar-new onClick={newTab}>
      <Plus size={14} />
    </button>
    <div data-drag-region className="h-full min-w-6 flex-1" />
    {!docked && <button type="button" data-no-drag data-dock-button={target.key} title="Dock back into Helm" aria-label="Dock back into Helm"
      onClick={() => void dockTarget(target.key).catch(fail)}
      className="no-drag btn btn-ghost h-7 shrink-0 gap-1.5 px-2 text-xs text-fg-3 hover:text-fg">
      <PanelLeftClose size={13} /> <span className="hidden sm:inline">Dock</span>
    </button>}
    {!isApp && browserMenu.menu}
  </div>;
}
