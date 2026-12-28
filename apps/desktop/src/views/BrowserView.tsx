import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import {
  ArrowLeft, ArrowRight, Bot, Clock, Columns2, Download, ExternalLink, Globe, Hand, House, Lock, PanelLeftClose, PanelTop, PictureInPicture2, Pin, PinOff, Play, Plus, Puzzle, RotateCw,
  Search, ShieldAlert, Sparkles, SquareTerminal, Star, X,
} from "lucide-react";
import type { PodBrowserTab, WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { BrowserCanvas } from "../components/BrowserCanvas";
import {
  BookmarksBar, BookmarkStarButton, BrowserSidePanel, ExtensionActionButtons, FindBar, TargetUrlBar,
} from "../components/BrowserChrome";
import { SidebarDrawerTrigger } from "../components/WorkSidebar";
import { WebAppIcon } from "../components/WebAppIcon";
import { MeshTabsPopover } from "../components/MeshTabsPopover";
import { HorizontalTabBar, popoutTabs, popoutTitlebarPad, showsHorizontalTabBar, type TabBarApp } from "../components/HorizontalTabBar";
import { PoppedOutPlaceholder } from "../components/PoppedOutPlaceholder";
import { cx, EmptyState, openExternal, Spinner, useAction } from "../components/ui";
import { nativeViewportHidden, useElementRect, useNativeOverlay, useNativeOverlaySupport } from "../components/NativeOverlay";
import { findSplitForKey, otherSplitSide, splitSideOfKey, type SplitSide } from "../lib/split-tabs";
import { currentTab, urlHost, webAppNeedsTab } from "../lib/browser";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { effectiveNavScope } from "../lib/nav-scope";
import { omniboxOverlayBounds, statusOverlayBounds, type OmniboxOverlayItem } from "../lib/browser-overlays";
import {
  formatZoomPercent, normalizeAddressWithPrefs, rankOmniboxSuggestions, searchEngineOf,
  type BrowserHistoryEntry, type OmniboxSuggestion,
} from "../lib/browser-features";
import { clearSentDraft, useDraft } from "../lib/drafts";
import { activePodName } from "../lib/pod-config";
import { isMac, modKey } from "../lib/presentation";
import { navShortcutLabel } from "../lib/nav-history";
import { popoutKeyForApp, type PopoutKey, type PopoutTarget } from "../lib/popout";
import { isAwayFromHome } from "../lib/web-app-routing";
import { canPopOut, errorText, shownElsewhere, useHelmStore } from "../store/useHelmStore";

function ChromeButton({ label, onClick, disabled, active, children }: { label: string; onClick: (event: React.MouseEvent<HTMLButtonElement>) => void; disabled?: boolean; active?: boolean; children: ReactNode }) {
  return <button type="button" data-no-drag className={cx("no-drag icon-btn relative size-7", active && "bg-active text-fg")} title={label} aria-label={label} aria-pressed={active}
    disabled={disabled} onClick={onClick}>{children}</button>;
}

/**
 * Back / Forward / Reload-or-Stop for a pod tab: the tab's own page history only (bare ← → ↻, unlike the sidebar's
 * ‹ › app-stack capsule). Shift+Click Reload performs a hard cache-bypassing reload.
 */
function NavButtons({ tab }: { tab?: PodBrowserTab }) {
  const navigateBrowserTab = useHelmStore((state) => state.navigateBrowserTab);
  const action = useAction();
  const go = (kind: "back" | "forward" | "reload" | "hard-reload" | "stop") => {
    if (tab) void action.run(() => navigateBrowserTab({ tabId: tab.tabId, action: kind }));
  };
  return <div className="flex items-center gap-0.5">
    <ChromeButton label={`Back in tab (${navShortcutLabel("back", isMac, "tab")})`} disabled={!tab?.canGoBack} onClick={() => go("back")}><ArrowLeft size={14} /></ChromeButton>
    <ChromeButton label={`Forward in tab (${navShortcutLabel("forward", isMac, "tab")})`} disabled={!tab?.canGoForward} onClick={() => go("forward")}><ArrowRight size={14} /></ChromeButton>
    {tab?.loading
      ? <ChromeButton label="Stop loading (Esc)" onClick={() => go("stop")}><X size={14} /></ChromeButton>
      : <ChromeButton label={`Reload (${modKey}R · Shift+click hard reload)`} disabled={!tab}
          onClick={(event) => go(event.shiftKey ? "hard-reload" : "reload")}><RotateCw size={13} /></ChromeButton>}
  </div>;
}

/**
 * Go to the Web App's home URL. It leaves the current page, so it asks first: the first click turns the button into an
 * inline "Go to {app} home?" confirm (kept in the chrome row, so the native page view can't cover it). It cancels on
 * Esc, on blur, or after a few seconds.
 */
function HomeButton({ appName, disabled, onConfirm }: { appName: string; disabled: boolean; onConfirm: () => void }) {
  const [arming, setArming] = useState(false);
  useEffect(() => {
    if (!arming) return;
    const timer = window.setTimeout(() => setArming(false), 4000);
    return () => window.clearTimeout(timer);
  }, [arming]);
  useEffect(() => { if (disabled) setArming(false); }, [disabled]);
  const label = `Back to ${appName} home`;
  if (!arming) return <ChromeButton label={label} disabled={disabled} onClick={() => setArming(true)}><House size={13} /></ChromeButton>;
  return <button type="button" autoFocus data-no-drag data-home-confirm className="no-drag btn btn-ghost h-7 shrink-0 px-2 text-xs text-warn"
    title={`Leave this page and go to ${appName} home`} aria-label={`Confirm: go to ${appName} home`}
    onBlur={() => setArming(false)} onKeyDown={(event) => { if (event.key === "Escape") setArming(false); }}
    onClick={() => { setArming(false); onConfirm(); }}>
    <House size={12} /> Go to {appName} home?
  </button>;
}

function TakeoverButton({ tab }: { tab?: PodBrowserTab }) {
  const updateBrowserTab = useHelmStore((state) => state.updateBrowserTab);
  const action = useAction();
  if (!tab) return null;
  return <button type="button" data-no-drag className={cx("no-drag btn btn-ghost h-7 px-2 text-xs", tab.paused && "text-warn")} disabled={action.busy}
    title={tab.paused ? "Let agents act on this tab again" : "Pause agent actions on this tab and drive it yourself"}
    onClick={() => void action.run(() => updateBrowserTab({ tabId: tab.tabId, paused: !tab.paused }))}>
    {tab.paused ? <><Play size={12} /> Resume agent</> : <><Hand size={12} /> Take over</>}
  </button>;
}

/** Open Chromium DevTools for a native tab (Helm Desktop only, Developer Mode only). */
function InspectButton({ tab }: { tab?: PodBrowserTab }) {
  const developerMode = useIsDeveloperMode();
  const native = useHelmStore((state) => state.nativeBrowser);
  const action = useAction();
  if (!developerMode || !native || !tab) return null;
  return <ChromeButton label="Inspect (DevTools · F12)" onClick={() => void action.run(() => native.openDevTools(tab.tabId))}><SquareTerminal size={13} /></ChromeButton>;
}

function ExternalButton({ tab }: { tab?: PodBrowserTab }) {
  const action = useAction();
  if (!tab) return null;
  const web = /^https?:/i.test(tab.url);
  return <ChromeButton label="Open in external browser" disabled={!web} onClick={() => void action.run(() => openExternal(tab.url))}>
    <ExternalLink size={13} /></ChromeButton>;
}

/** Docked in the main window: move this Web App / the Browser into its own window (keeping every tab and session). */
function PopOutButton({ popoutKey }: { popoutKey: PopoutKey }) {
  const popOutTarget = useHelmStore((state) => state.popOutTarget);
  const action = useAction();
  return <button type="button" data-no-drag className="no-drag icon-btn relative size-7" data-popout-button={popoutKey}
    title="Pop out into separate window" aria-label="Pop out into separate window"
    onClick={() => void action.run(() => popOutTarget(popoutKey))}><PictureInPicture2 size={13} /></button>;
}

/** In a pop-out window: close it and show the target in the main window again. */
function DockButton({ popoutKey }: { popoutKey: PopoutKey }) {
  const dockTarget = useHelmStore((state) => state.dockTarget);
  const action = useAction();
  return <button type="button" data-no-drag className="no-drag icon-btn relative size-7" data-dock-button={popoutKey}
    title="Dock back into Helm" aria-label="Dock back into Helm"
    onClick={() => void action.run(() => dockTarget(popoutKey))}><PanelLeftClose size={13} /></button>;
}

function BrowserPanelButtons() {
  const { panel, togglePanel, downloads, extensions, native } = useHelmStore(useShallow((state) => ({
    panel: state.browserPanel,
    togglePanel: state.toggleBrowserPanel,
    downloads: state.browserDownloads,
    extensions: state.browserExtensions,
    native: !!state.nativeBrowser,
  })));
  if (!native) return null;
  const activeDownloads = downloads.filter((d) => d.state === "progressing").length;
  const loadedExts = extensions.filter((e) => e.loaded).length;

  return <div className="flex items-center gap-0.5">
    <ChromeButton label={`Downloads (⇧${modKey}J)`} active={panel === "downloads"} onClick={() => togglePanel("downloads")}>
      <Download size={13} />
      {activeDownloads > 0 && <span className="absolute right-0.5 bottom-0.5 size-1.5 rounded-full bg-info" />}
    </ChromeButton>
    <ChromeButton label={`History (${modKey}Y)`} active={panel === "history"} onClick={() => togglePanel("history")}>
      <Clock size={13} />
    </ChromeButton>
    <ChromeButton label={`Extensions (${loadedExts} active)`} active={panel === "extensions"} onClick={() => togglePanel("extensions")}>
      <Puzzle size={13} />
    </ChromeButton>
  </div>;
}

/** Thin indeterminate loading bar overlaid along a header's bottom edge (never in-flow, zero layout shift). */
export function LoadingStrip({ loading }: { loading?: boolean }) {
  if (!loading) return null;
  return <div role="progressbar" aria-label="Loading page" data-loading-strip
    className="pointer-events-none absolute inset-x-0 bottom-0 z-20 h-[2px] overflow-hidden">
    <div className="absolute inset-y-0 left-0 w-[35%] animate-indeterminate bg-info" />
  </div>;
}

/**
 * Agent / takeover status: a compact pill floating at the top-center of the page viewport (never
 * in-flow, so the page never shifts when an agent starts or a takeover begins). In Helm Desktop it
 * renders into an overlay `WebContentsView` above the tab; otherwise it is an absolute pill over the
 * stage. The remote-stream canvas renders its own banner.
 */
export function TabStatusBanner({ tab, stageRef }: { tab: PodBrowserTab; stageRef: RefObject<HTMLElement | null> }) {
  const updateBrowserTab = useHelmStore((state) => state.updateBrowserTab);
  const action = useAction();
  const overlay = useNativeOverlaySupport();
  const shown = tab.paused || tab.agentActive;
  const paused = tab.paused;
  const stage = useElementRect(stageRef, shown && overlay);
  const toggle = () => { if (!action.busy) void action.run(() => updateBrowserTab({ tabId: tab.tabId, paused: !paused })); };
  useNativeOverlay("status", shown && stage
    ? { bounds: statusOverlayBounds(stage), state: { kind: "status", paused, busy: action.busy } }
    : undefined, (event) => { if (event.type === "toggle") toggle(); });
  if (!shown || overlay) return null;
  return <div role="status" data-tab-status={paused ? "paused" : "agent"}
    className={cx("absolute top-2 left-1/2 z-20 flex h-9 w-[440px] max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-2 rounded-full border bg-raised pr-1.5 pl-3 text-xs text-fg shadow-pop animate-pop-in",
      paused ? "border-[color-mix(in_srgb,var(--c-warn)_40%,transparent)]" : "border-[color-mix(in_srgb,var(--c-info)_35%,transparent)]")}>
    {paused ? <Hand size={13} className="shrink-0 text-warn" /> : <Bot size={13} className="shrink-0 text-info" />}
    <span className="min-w-0 flex-1 truncate">
      {paused ? "Human takeover active — agent actions are paused on this tab." : "Agent is acting on this tab…"}</span>
    <button type="button" className="btn btn-ghost h-6 shrink-0 rounded-full px-2.5 text-xs" disabled={action.busy} onClick={toggle}>
      {paused ? <><Play size={12} /> Resume agent</> : <><Hand size={12} /> Take over</>}
    </button>
  </div>;
}

const hiddenBounds = (tabId: number, paneId?: string) => ({ tabId, x: 0, y: 0, width: 0, height: 0, visible: false, ...(paneId && { paneId }) });

/**
 * Placeholder that Helm Desktop's native `WebContentsView` tab is laid over, pixel-aligned via
 * `ResizeObserver` + window resize. Native views always paint above the page, so the tab hides
 * whenever a modal / palette is open or the shell shows another view.
 * In Split Tabs, `paneId` (`"left"` | `"right"`) lets two native tabs stay visible side-by-side.
 */
export function NativeBrowserViewport({ tabId, paneId, activePane }: { tabId: number; paneId?: string; activePane?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const { native, hidden, overlayCovering, snapshot, snapshots } = useHelmStore(useShallow((state) => ({
    native: state.nativeBrowser,
    hidden: nativeViewportHidden(state),
    overlayCovering: state.sidebarOverlayCovering,
    snapshot: state.sidebarOverlaySnapshot,
    snapshots: state.sidebarOverlaySnapshots,
  })));
  useLayoutEffect(() => {
    const element = ref.current;
    if (!native || !element) return;
    if (hidden) {
      native.setBounds(hiddenBounds(tabId, paneId));
      return;
    }
    let frame = 0;
    let lastKey = "";
    const place = () => {
      const rect = element.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0;
      const key = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)},${visible},${paneId ?? "main"},${activePane ?? ""}`;
      if (key === lastKey) return;
      lastKey = key;
      native.setBounds({
        tabId, x: rect.left, y: rect.top, width: rect.width, height: rect.height, visible,
        ...(paneId && { paneId }),
        ...(activePane !== undefined && { active: activePane }),
      });
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
    place();
    // `ResizeObserver` already runs once per frame right after layout: calling `place()` directly avoids a 1-frame lag
    // behind docked sidebar resizes while `lastKey` suppresses redundant IPCs on unchanged integer bounds.
    const observer = new ResizeObserver(place);
    observer.observe(element);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      native.setBounds(hiddenBounds(tabId, paneId));
    };
  }, [native, tabId, hidden, paneId, activePane]);
  const freezeSrc = overlayCovering
    ? (snapshots?.[tabId] ?? (snapshot?.tabId === tabId ? snapshot.url : undefined))
    : undefined;
  return <div ref={ref} data-native-tab={tabId} data-native-pane={paneId} className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-canvas">
    {freezeSrc && <img src={freezeSrc} alt="" draggable={false} data-native-tab-snapshot={tabId}
      className="pointer-events-none block size-full select-none object-fill" />}
  </div>;
}

/**
 * When a shell overlay that took keyboard focus from the page (Find bar, docked Agent Drawer) closes,
 * hand focus back to the on-screen tab — only on a real open → closed transition, never on mount
 * (a fresh Browser tab keeps its autofocused address bar).
 */
export function useRefocusTabOnClose(open: boolean, tabId: number | undefined): void {
  const native = useHelmStore((state) => state.nativeBrowser);
  const wasOpen = useRef(open);
  useEffect(() => {
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (closed && tabId !== undefined) native?.focusTab?.(tabId);
  }, [open, tabId, native]);
}

/**
 * Main stage: the page viewport with its floating chrome (Find card, agent status pill, hover-link
 * preview) — none of them in-flow, so the viewport never moves or resizes
 * when they appear — plus the docked BrowserSidePanel beside it.
 */
function Stage({ tab, empty, onOpenUrl, paneId, activePane = true }: {
  tab?: PodBrowserTab; empty: ReactNode; onOpenUrl?: (url: string, background?: boolean) => void;
  paneId?: string; activePane?: boolean;
}) {
  const { findOpen, native } = useHelmStore(useShallow((state) => ({
    findOpen: state.browserFindOpen, native: !!state.nativeBrowser,
  })));
  useRefocusTabOnClose(findOpen, activePane && native ? tab?.tabId : undefined);
  const stageRef = useRef<HTMLDivElement>(null);
  const view = tab && (native
    ? <>
      <NativeBrowserViewport key={tab.tabId} tabId={tab.tabId} paneId={paneId} activePane={paneId ? activePane : undefined} />
      {activePane && <TabStatusBanner tab={tab} stageRef={stageRef} />}
      {activePane && <FindBar tabId={tab.tabId} stageRef={stageRef} />}
      {activePane && <TargetUrlBar />}
    </>
    : <BrowserCanvas key={tab.tabId} tabId={tab.tabId} />);
  return <div className="relative flex min-h-0 flex-1">
    <div ref={stageRef} data-browser-stage className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {view ?? empty}
    </div>
    {onOpenUrl && activePane && <BrowserSidePanel onOpenUrl={onOpenUrl} />}
  </div>;
}

/** Security badge inside the Address Bar: HTTPS lock, insecure HTTP warning, or Chrome Extension indicator. */
function SecurityIndicator({ url }: { url: string }) {
  if (!url || url === "about:blank") return <Search size={12} className="shrink-0 text-fg-3" />;
  if (url.startsWith("chrome-extension://")) {
    return <span title="Chrome Extension page" className="shrink-0 text-info"><Puzzle size={12} /></span>;
  }
  if (/^https:\/\//i.test(url)) {
    return <span title="Connection is secure (HTTPS)" className="shrink-0 text-ok/80"><Lock size={11} /></span>;
  }
  if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(url)) {
    return <span title="Local connection" className="shrink-0 text-fg-3"><Globe size={12} /></span>;
  }
  return <span title="Not secure (HTTP)" className="shrink-0 text-warn"><ShieldAlert size={12} /></span>;
}

function AddressBar({ tab }: { tab: PodBrowserTab }) {
  const { navigateBrowserTab, openBrowser, openWebApp, updateBrowserTab, prefs, bookmarks, allTabs, popoutTarget, meta, setTabZoom, native } = useHelmStore(useShallow((state) => ({
    navigateBrowserTab: state.navigateBrowserTab,
    openBrowser: state.openBrowser,
    openWebApp: state.openWebApp,
    updateBrowserTab: state.updateBrowserTab,
    prefs: state.browserPrefs,
    bookmarks: state.browserBookmarks,
    allTabs: state.browserTabs,
    popoutTarget: state.popoutTarget,
    meta: state.browserTabMeta[tab.tabId],
    setTabZoom: state.setTabZoom,
    native: state.nativeBrowser,
  })));
  // "Switch to tab" only offers tabs this window can show (a pop-out hosts just its own).
  const tabs = useMemo(() => (popoutTarget ? popoutTabs(allTabs, popoutTarget) : allTabs), [allTabs, popoutTarget]);
  // A fresh tab shows an empty, focused field rather than `about:blank`.
  const shown = tab.url === "about:blank" ? "" : tab.url;
  const [value, setValue] = useState(shown);
  const [editing, setEditing] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [history, setHistory] = useState<BrowserHistoryEntry[]>([]);
  const formRef = useRef<HTMLFormElement>(null);
  const action = useAction();

  useEffect(() => { if (!editing) setValue(shown); }, [shown, editing]);

  useEffect(() => {
    if (!editing || !native?.listHistory) return;
    let cancelled = false;
    void native.listHistory({ query: value === shown ? "" : value, limit: 40 }).then((items) => {
      if (!cancelled) setHistory(items);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [editing, value, shown, native]);

  const suggestions = useMemo(() => {
    if (!editing) return [];
    const q = value === shown && value.startsWith("http") ? "" : value;
    return rankOmniboxSuggestions(q, { tabs, bookmarks, history, prefs }, 7);
  }, [editing, value, shown, tabs, bookmarks, history, prefs]);

  const pickSuggestion = (item: OmniboxSuggestion) => {
    setEditing(false);
    (document.activeElement as HTMLElement | null)?.blur();
    if (item.kind === "tab" && item.tabId !== undefined) {
      const appId = tabs.find((candidate) => candidate.tabId === item.tabId)?.appId;
      if (appId) openWebApp(appId, item.tabId);
      else {
        openBrowser(item.tabId);
        void updateBrowserTab({ tabId: item.tabId, active: true }).catch(() => {});
      }
      return;
    }
    void action.run(() => navigateBrowserTab({ tabId: tab.tabId, url: item.url }));
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const picked = suggestions[selectedIdx];
    if (picked && selectedIdx > 0) {
      pickSuggestion(picked);
      return;
    }
    const url = normalizeAddressWithPrefs(value, prefs);
    if (!url) return;
    setEditing(false);
    (document.activeElement as HTMLElement | null)?.blur();
    void action.run(() => navigateBrowserTab({ tabId: tab.tabId, url }));
  };

  const zoom = meta?.zoomFactor ?? 1;
  const zoomed = Math.abs(zoom - 1) > 0.01;

  return <form ref={formRef} onSubmit={submit} className="field relative flex h-7 min-w-0 flex-1 items-center gap-1.5 px-2 focus-within:border-line-2">
    <SecurityIndicator url={tab.url} />
    <input aria-label="Address" spellCheck={false} value={value} placeholder={searchEngineOf(prefs).placeholder} autoFocus={!shown}
      onFocus={(event) => { setEditing(true); setSelectedIdx(0); event.currentTarget.select(); }}
      onBlur={() => setTimeout(() => setEditing(false), 120)}
      onChange={(event) => { setValue(event.target.value); setSelectedIdx(0); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") { setValue(shown); setEditing(false); event.currentTarget.blur(); }
        else if (event.key === "ArrowDown" && suggestions.length > 0) {
          event.preventDefault();
          setSelectedIdx((i) => (i + 1) % suggestions.length);
        } else if (event.key === "ArrowUp" && suggestions.length > 0) {
          event.preventDefault();
          setSelectedIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
        }
      }}
      className="min-w-0 flex-1 bg-transparent font-mono text-xs text-fg outline-none placeholder:text-fg-3" />
    {zoomed && <button type="button" data-zoom-pill
      title={`Page zoom ${formatZoomPercent(zoom)} — click to reset (${modKey}0)`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => void setTabZoom(tab.tabId, "reset")}
      className="tnum shrink-0 rounded bg-active px-1.5 py-0.5 text-[10px] font-medium text-fg-2 hover:text-fg">
      {formatZoomPercent(zoom)}
    </button>}
    <BookmarkStarButton tab={tab} />
    <OmniboxSuggestions anchorRef={formRef} items={editing ? suggestions : []}
      selected={Math.min(selectedIdx, Math.max(0, suggestions.length - 1))} onPick={pickSuggestion} onHover={setSelectedIdx} />
  </form>;
}

const toOverlayItem = ({ kind, title, url }: OmniboxSuggestion): OmniboxOverlayItem => ({ kind, title, url });

/**
 * Omnibox suggestions dropdown, floating directly beneath the Address Bar over the page (zero layout
 * shift: the viewport never moves). In Helm Desktop it is drawn by an overlay `WebContentsView`
 * stacked above the tab that never takes focus, so typing / arrows / Enter / Esc stay in the field;
 * otherwise it is an absolutely positioned DOM listbox anchored to the field.
 */
export function OmniboxSuggestions({ anchorRef, items, selected, onPick, onHover }: {
  anchorRef: RefObject<HTMLElement | null>;
  items: readonly OmniboxSuggestion[];
  selected: number;
  onPick: (item: OmniboxSuggestion) => void;
  onHover: (index: number) => void;
}) {
  const overlay = useNativeOverlaySupport();
  const open = items.length > 0;
  const anchor = useElementRect(anchorRef, open && overlay);
  useNativeOverlay("omnibox", open && anchor ? {
    bounds: omniboxOverlayBounds(anchor, items.length),
    state: { kind: "omnibox", items: items.map(toOverlayItem), selected },
  } : undefined, (action) => {
    const item = "index" in action ? items[action.index] : undefined;
    if (!item) return;
    if (action.type === "pick") onPick(item);
    else if (action.type === "hover") onHover(action.index);
  });
  if (!open || overlay) return null;
  return <div role="listbox" aria-label="Address suggestions" data-omnibox-suggestions
    className="absolute top-[calc(100%+4px)] right-0 left-0 z-30 flex flex-col rounded-[10px] border border-line-2 bg-raised p-1 text-xs shadow-pop">
    {items.map((item, idx) => (
      <button key={`${item.kind}:${item.tabId ?? ""}:${item.url}:${idx}`} type="button" role="option"
        aria-selected={idx === selected}
        onMouseDown={(event) => { event.preventDefault(); onPick(item); }}
        onMouseEnter={() => onHover(idx)}
        className={cx("flex h-[30px] shrink-0 items-center gap-2 rounded-md px-2 text-left transition-colors",
          idx === selected ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
        {item.kind === "search" ? <Search size={12} className="shrink-0 text-fg-3" />
          : item.kind === "bookmark" ? <Star size={12} className="shrink-0 text-warn" />
            : item.kind === "history" ? <Clock size={12} className="shrink-0 text-fg-3" />
              : <Globe size={12} className="shrink-0 text-fg-3" />}
        <span className="max-w-[55%] shrink-0 truncate font-medium">{item.title}</span>
        {item.kind !== "search" && <span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg-3">{item.url}</span>}
        {item.kind === "tab" && <span className="shrink-0 rounded bg-info-soft px-1.5 py-px text-[10px] font-medium text-info">Switch to tab</span>}
      </button>
    ))}
  </div>;
}

const START_PAGE_DRAFT = "browser.start";

function StartPage({ podName, apps, isPopout = false, onOpen }: { podName: string; apps: readonly WebApp[]; isPopout?: boolean; onOpen: (url: string) => Promise<unknown> }) {
  const { openWebApp, openWebAppModal, popOutTarget, browserError, native, bookmarks, prefs } = useHelmStore(useShallow((state) => ({
    openWebApp: state.openWebApp,
    openWebAppModal: state.openWebAppModal,
    popOutTarget: state.popOutTarget,
    browserError: state.browserError,
    native: !!state.nativeBrowser,
    bookmarks: state.browserBookmarks,
    prefs: state.browserPrefs,
  })));
  const [value, setValue] = useDraft(START_PAGE_DRAFT);
  const action = useAction();
  const engine = searchEngineOf(prefs);
  return <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto px-6">
    <div className="flex w-full max-w-[540px] flex-col items-center gap-5 text-center">
      <span className="grid size-10 place-items-center rounded-xl border border-line bg-surface text-fg-2 shadow-card"><Globe size={18} strokeWidth={1.6} /></span>
      <div className="flex flex-col gap-1">
        <p className="text-base font-medium text-fg">{native ? "Open a tab" : `Open a tab on ${podName}`}</p>
        <p className="text-sm text-fg-3">{native
          ? `Pages run in Helm’s built-in browser with uBlock Origin protection, stay signed in, and ${podName}’s agents can work in them with you.`
          : "Pages run in your pod’s browser, stay signed in, and agents can work in them with you."}</p>
        {browserError && <p className="text-xs text-bad">{browserError}</p>}
      </div>
      <form className="flex w-full gap-2" onSubmit={(event) => {
        event.preventDefault();
        const url = normalizeAddressWithPrefs(value, prefs);
        if (url) void action.run(async () => { await onOpen(url); clearSentDraft(START_PAGE_DRAFT, value); });
      }}>
        <input aria-label="Open URL" autoFocus spellCheck={false} value={value} onChange={(event) => setValue(event.target.value)}
          placeholder={engine.placeholder} className="field h-9 min-w-0 flex-1 text-sm" />
        <button className="btn btn-primary h-9" disabled={action.busy || !value.trim()}>Open</button>
      </form>
      {bookmarks.length > 0 && <div className="flex flex-wrap justify-center gap-1.5">
        {bookmarks.slice(0, 8).map((bm) => <button key={bm.id} type="button" onClick={() => void onOpen(bm.url)}
          className="flex h-7 max-w-[180px] items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs text-fg-2 transition-colors hover:border-line-2 hover:text-fg">
          <Star size={11} className="shrink-0 text-warn" />
          <span className="truncate">{bm.title || urlHost(bm.url)}</span>
        </button>)}
      </div>}
      {apps.length > 0 ? <div className="flex flex-wrap justify-center gap-2">
        {apps.map((app) => <button key={app.id} type="button"
          onClick={() => {
            if (isPopout) {
              if (native) void popOutTarget(popoutKeyForApp(app.id)).catch(() => {});
              else void onOpen(app.url);
              return;
            }
            openWebApp(app.id);
          }}
          className="flex h-8 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-sm text-fg-2 transition-colors hover:border-line-2 hover:text-fg">
          <WebAppIcon app={app} /> {app.name}</button>)}
      </div> : <button type="button" className="btn btn-ghost text-xs" onClick={() => openWebAppModal({})}><Plus size={12} /> Add web app (Slack, Admin, Gmail…)</button>}
    </div>
  </div>;
}

/** Subtle 1px top-edge light on the workspace while ⌘1–9 is locked onto it (box-shadow: zero layout shift). */
const scopeEdge = "shadow-[inset_0_1px_0_color-mix(in_srgb,var(--c-fg)_22%,transparent)]";

const BROWSER_POPOUT: PopoutTarget = { kind: "section", section: "browser", key: "section:browser" };

function AskHelmToolbarButton({ active, hasChat, onClick }: { active: boolean; hasChat: boolean; onClick: () => void }) {
  return <button
    type="button"
    data-no-drag
    data-toolbar-ask-helm
    aria-pressed={active}
    title={active ? `Hide Ask Helm (${modKey}J)` : hasChat ? `Show attached Ask Helm chat (${modKey}J)` : `Ask Helm about this page (${modKey}J)`}
    onClick={onClick}
    className={cx(
      "no-drag inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-[6px] border px-2 text-xs font-medium whitespace-nowrap transition-colors",
      active
        ? "border-[color-mix(in_srgb,var(--c-info)_42%,transparent)] bg-[color-mix(in_srgb,var(--c-info)_14%,transparent)] text-info"
        : "border-line-2 bg-surface text-fg-2 hover:bg-hover hover:text-fg",
    )}
  >
    <Sparkles size={12} className={active || hasChat ? "text-info" : "text-fg-3"} />
    <span>Ask Helm</span>
    <span className={cx("font-mono text-[10px] leading-none", active ? "text-info" : "text-fg-3")}>{modKey}J</span>
  </button>;
}

function SplitToolbarButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  const shortcut = isMac ? "⇧⌘\\" : "Ctrl+Shift+\\";
  return <button
    type="button"
    data-no-drag
    data-toolbar-split-view
    aria-pressed={active}
    title={active ? `Cancel split view (${shortcut})` : `Open in split view (${shortcut})`}
    onClick={onClick}
    className={cx(
      "no-drag inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-[6px] border px-2 text-xs font-medium whitespace-nowrap transition-colors",
      active
        ? "border-[color-mix(in_srgb,var(--c-info)_42%,transparent)] bg-[color-mix(in_srgb,var(--c-info)_14%,transparent)] text-info"
        : "border-line-2 bg-surface text-fg-2 hover:bg-hover hover:text-fg",
    )}
  >
    <Columns2 size={12} className={active ? "text-info" : "text-fg-3"} />
    <span>Split</span>
  </button>;
}

/**
 * Top chrome row padding. In a pop-out it clears the window controls (`--wc-pad` + macOS traffic lights);
 * in the main window it sits cleanly below the 48px Top Places bar as a crisp 40px contextual toolbar.
 */
function chromeRowClass(isPopout: boolean, belowTabBar: boolean): string {
  if (!isPopout) return "h-[40px] px-3";
  if (belowTabBar) return "h-[44px] px-3";
  return cx("h-[52px]", popoutTitlebarPad());
}

function BrowserMode({
  popoutTarget,
  forcedTabId,
  splitSide,
  isActiveSplitPane = true,
  splitActions,
}: {
  popoutTarget?: PopoutTarget;
  forcedTabId?: number;
  splitSide?: SplitSide;
  isActiveSplitPane?: boolean;
  splitActions?: ReactNode;
}) {
  const state = useHelmStore(useShallow((store) => ({
    tabs: store.browserTabs,
    activeBrowserTabId: store.activeBrowserTabId,
    webApps: store.webApps,
    podName: activePodName(store),
    openBrowser: store.openBrowser,
    openBrowserTab: store.openBrowserTab,
    updateBrowserTab: store.updateBrowserTab,
    navigateBrowserTab: store.navigateBrowserTab,
    pinTabToTopBar: store.pinTabToTopBar,
    notify: store.notify,
    scope: effectiveNavScope(store),
    hasNative: canPopOut(store),
    elsewhere: !popoutTarget && shownElsewhere(store, BROWSER_POPOUT.key),
    splitGroups: store.splitGroups,
    openAskSplitForTarget: store.openAskSplitForTarget,
    openSplitPicker: store.openSplitPicker,
  })));
  const {
    tabs: allTabs, activeBrowserTabId, webApps, podName,
    openBrowser, openBrowserTab, updateBrowserTab, navigateBrowserTab, pinTabToTopBar, notify, scope, hasNative, elsewhere,
    splitGroups, openAskSplitForTarget, openSplitPicker,
  } = state;
  const action = useAction();
  const isPopout = !!popoutTarget;
  const inSplit = !!splitSide;

  // Regular Browser tabs live in the left sidebar `Tabs` list in the main window (horizontal strip in pop-outs only).
  const active = forcedTabId !== undefined
    ? allTabs.find((tab) => tab.tabId === forcedTabId && !tab.appId)
    : currentTab({ section: "browser", browserTabs: allTabs, activeBrowserTabId });
  const pin = (tab: PodBrowserTab) => void action.run(() => updateBrowserTab({ tabId: tab.tabId, pinned: !tab.pinned }));
  const open = (url?: string, background = false) => openBrowserTab({ ...(url && { url }), activate: !background });

  const openUrlFromChrome = (url: string, background = false) => {
    if (!background && active) {
      void navigateBrowserTab({ tabId: active.tabId, url }).catch((err) => notify(errorText(err)));
    } else {
      void open(url, background).catch((err) => notify(errorText(err)));
    }
  };

  if (elsewhere) return <PoppedOutPlaceholder target={BROWSER_POPOUT} />;

  const popOut = !isPopout && !inSplit && hasNative && <PopOutButton popoutKey={BROWSER_POPOUT.key} />;
  const hasTabBar = isPopout;
  const activeSplit = active ? findSplitForKey(splitGroups, `tab:${active.tabId}`) : undefined;
  const splitPeer = active && activeSplit
    ? activeSplit[otherSplitSide(splitSideOfKey(activeSplit, `tab:${active.tabId}`) ?? "left")]
    : undefined;
  const askOpen = splitPeer?.kind === "chat" || splitPeer?.kind === "draft";
  const pickerOpen = splitPeer?.kind === "picker";
  const toggleAsk = () => {
    if (!active) return;
    openAskSplitForTarget({ kind: "tab", tabId: active.tabId });
  };

  return <div className="flex min-h-0 flex-1 flex-col" data-nav-scope={scope}>
    {popoutTarget && <HorizontalTabBar target={popoutTarget} />}
    {active
      ? <header data-drag-region data-browser-chrome
        className={cx("relative flex shrink-0 items-center gap-1.5 border-b border-line bg-rail", chromeRowClass(isPopout, hasTabBar),
          !isPopout && !inSplit && scope === "item" && scopeEdge)}>
        {!isPopout && (!inSplit || splitSide === "left") && <SidebarDrawerTrigger />}
        <NavButtons tab={active} />
        <AddressBar key={active.tabId} tab={active} />
        {!isPopout && (!inSplit || pickerOpen) && <SplitToolbarButton active={pickerOpen} onClick={() => openSplitPicker({ kind: "tab", tabId: active.tabId })} />}
        {!isPopout && <AskHelmToolbarButton active={askOpen} hasChat={splitPeer?.kind === "chat"} onClick={toggleAsk} />}
        {!inSplit && <ExtensionActionButtons tab={active} />}
        {!inSplit && <BrowserPanelButtons />}
        {!inSplit && <MeshTabsPopover inPopout={isPopout} />}
        <ChromeButton label={active.pinned ? "Unpin tab" : "Pin tab"} active={active.pinned} onClick={() => pin(active)}>
          {active.pinned ? <PinOff size={13} /> : <Pin size={13} />}</ChromeButton>
        {!isPopout && /^https?:\/\//i.test(active.url) && <button
          type="button"
          data-no-drag
          data-pin-tab-top-bar
          title="Pin to top bar (make top-nav app)"
          aria-label="Pin to top bar"
          disabled={action.busy}
          onClick={() => void action.run(() => pinTabToTopBar(active.tabId))}
          className="no-drag icon-btn relative size-7"
        ><PanelTop size={13} /></button>}
        <InspectButton tab={active} />
        <ExternalButton tab={active} />
        {!inSplit && <TakeoverButton tab={active} />}
        {popOut}
        {splitActions}

        <LoadingStrip loading={active.loading} />
      </header>
      : !isPopout && <header data-drag-region data-browser-chrome="empty"
        className="flex h-[40px] shrink-0 items-center gap-2 border-b border-line bg-rail px-3">
        {(!inSplit || splitSide === "left") && <SidebarDrawerTrigger />}
        <button type="button" data-no-drag className="no-drag btn btn-ghost h-7 px-2 text-xs" title={`New tab (${modKey}T)`} aria-label="New tab"
          disabled={action.busy} onClick={() => void action.run(async () => { const opened = await open(); openBrowser(opened.tabId); })}>
          <Plus size={12} /> New tab
        </button>
        <div data-drag-region className="h-full flex-1" />
        {!inSplit && <MeshTabsPopover inPopout={isPopout} />}
        {popOut}
        {splitActions}
      </header>}
    {!inSplit && <BookmarksBar onOpen={openUrlFromChrome} />}
    <Stage tab={active} paneId={splitSide} activePane={isActiveSplitPane} onOpenUrl={inSplit ? undefined : openUrlFromChrome} empty={<StartPage podName={podName} apps={webApps} isPopout={isPopout} onOpen={(url) => open(url)} />} />
  </div>;
}

/**
 * A focused Web App (Slack, Gmail, Linear…) with full browser chrome: Back / Forward / Reload, Home, the Address Bar, and
 * Extensions / DevTools / External / Take over, plus Pop out (docked) or `+` / Dock (single-tab pop-out). A pop-out with
 * 2+ tabs adds the Chrome-style tab strip above it.
 */
function WebAppMode({
  popoutTarget,
  forcedAppId,
  splitSide,
  isActiveSplitPane = true,
  splitActions,
}: {
  popoutTarget?: PopoutTarget;
  forcedAppId?: string;
  splitSide?: SplitSide;
  isActiveSplitPane?: boolean;
  splitActions?: ReactNode;
}) {
  const { found, tab, appTabCount, needsTab, session, poppedOut, hasNative, browserTabs, openBrowserTab, openWebAppModal, revertWebAppTab, newWebAppTab, notify, scope, splitGroups, openAskSplitForTarget, openSplitPicker } = useHelmStore(useShallow((state) => {
    const targetAppId = forcedAppId ?? state.activeAppId;
    const app = state.webApps.find((item) => item.id === targetAppId);
    const tab = targetAppId ? currentTab({ section: "app", browserTabs: state.browserTabs, activeAppId: targetAppId, activeAppTabs: state.activeAppTabs }) : undefined;
    return {
      found: app, tab, session: state.session, browserTabs: state.browserTabs,
      appTabCount: targetAppId ? state.browserTabs.filter((item) => item.appId === targetAppId).length : 0,
      needsTab: !!app && webAppNeedsTab(state.browserTabs, app.id),
      poppedOut: !popoutTarget && !!targetAppId && shownElsewhere(state, popoutKeyForApp(targetAppId)),
      hasNative: canPopOut(state),
      openBrowserTab: state.openBrowserTab, openWebAppModal: state.openWebAppModal,
      revertWebAppTab: state.revertWebAppTab, newWebAppTab: state.newWebAppTab, notify: state.notify,
      scope: effectiveNavScope(state),
      splitGroups: state.splitGroups,
      openAskSplitForTarget: state.openAskSplitForTarget,
      openSplitPicker: state.openSplitPicker,
    };
  }));
  const isPopout = !!popoutTarget;
  const inSplit = !!splitSide;
  const popoutAppId = popoutTarget?.kind === "app" ? popoutTarget.appId : undefined;
  // A pop-out can show before the pod lists its Web Apps: it still knows its app id and live tabs.
  const fallbackHost = !found && popoutAppId ? urlHost(tab?.url ?? "") : "";
  const app: TabBarApp | undefined = useMemo(() => found
    ?? (popoutAppId ? { id: popoutAppId, name: fallbackHost || popoutAppId, url: "" } : undefined), [found, popoutAppId, fallbackHost]);
  const [error, setError] = useState<string>();
  const appId = found?.id;
  // Open the app's persistent tab only when it has none yet (leaving and coming back keeps you signed in).
  // An app that already has tabs shows exactly the one chosen in `activeAppTabs` — e.g. a sub-tab
  // clicked in the sidebar — and must never be bounced back to its main tab. A pop-out never opens one: it closes with its last tab.
  useEffect(() => {
    if (!appId || poppedOut || isPopout || !needsTab) return;
    let cancelled = false;
    setError(undefined);
    openBrowserTab({ appId, activate: true }).catch((reason: unknown) => { if (!cancelled) setError(errorText(reason)); });
    return () => { cancelled = true; };
  }, [appId, poppedOut, isPopout, needsTab, session, openBrowserTab]);

  if (!app) return <div className="grid min-h-0 flex-1 place-items-center">
    <EmptyState icon={Globe} title="Web app not found" action={<button className="btn btn-primary" onClick={() => openWebAppModal({})}><Plus size={13} /> Add web app</button>}>
      It may have been removed on another device.
    </EmptyState>
  </div>;

  const key = popoutKeyForApp(app.id);
  if (poppedOut) return <PoppedOutPlaceholder target={{ kind: "app", appId: app.id, key: `app:${app.id}` }} />;

  const appTarget: PopoutTarget = popoutTarget ?? { kind: "app", appId: app.id, key: `app:${app.id}` };
  const popoutTabBar = isPopout && showsHorizontalTabBar(popoutTarget, browserTabs);
  const dockedTabBar = !isPopout && appTabCount > 1;
  const tabBar = popoutTabBar || dockedTabBar;
  const fail = (reason: unknown) => notify(errorText(reason));
  const away = !!tab && !!app.url && isAwayFromHome(tab.url, app.url);
  const appSplit = findSplitForKey(splitGroups, `app:${app.id}`);
  const appSplitPeer = appSplit
    ? appSplit[otherSplitSide(splitSideOfKey(appSplit, `app:${app.id}`) ?? "left")]
    : undefined;
  const appAskOpen = appSplitPeer?.kind === "chat" || appSplitPeer?.kind === "draft";
  const appPickerOpen = appSplitPeer?.kind === "picker";
  const toggleAppAsk = () => {
    openAskSplitForTarget({ kind: "app", appId: app.id });
  };

  return <div className="flex min-h-0 flex-1 flex-col" data-webapp-mode={app.id} data-nav-scope={scope}>
    {popoutTabBar && popoutTarget && <HorizontalTabBar target={popoutTarget} app={app} />}
    {dockedTabBar && <HorizontalTabBar target={appTarget} app={app} docked />}
    <header data-drag-region data-webapp-chrome={app.id}
      className={cx("relative flex shrink-0 items-center gap-1.5 border-b border-line bg-rail", chromeRowClass(isPopout, tabBar),
        !isPopout && !inSplit && scope === "item" && scopeEdge)}>
      {!isPopout && (!inSplit || splitSide === "left") && <SidebarDrawerTrigger />}
      <NavButtons tab={tab} />
      <HomeButton appName={app.name} disabled={!away}
        onConfirm={() => { if (tab) void revertWebAppTab(app.id, tab.tabId).catch(fail); }} />
      {tab
        ? <AddressBar key={tab.tabId} tab={tab} />
        // Opening: the same field shape, so nothing moves when the tab arrives.
        : <div data-address-placeholder className="field flex h-7 min-w-0 flex-1 items-center gap-1.5 px-2 text-xs text-fg-3">
          <WebAppIcon app={app} size={13} />
          <span className="min-w-0 flex-1 truncate">{error ? `Couldn’t open ${app.name}` : `Opening ${app.name}…`}</span>
        </div>}
      {!isPopout && (!inSplit || appPickerOpen) && <SplitToolbarButton active={appPickerOpen} onClick={() => openSplitPicker({ kind: "app", appId: app.id })} />}
      {!isPopout && <AskHelmToolbarButton active={appAskOpen} hasChat={appSplitPeer?.kind === "chat"} onClick={toggleAppAsk} />}
      {!inSplit && <ExtensionActionButtons tab={tab} />}
      <InspectButton tab={tab} />
      <ExternalButton tab={tab} />
      {!inSplit && <TakeoverButton tab={tab} />}
      {!isPopout && !inSplit && hasNative && <PopOutButton popoutKey={key} />}
      {isPopout && appTabCount <= 1 && <>
        <ChromeButton label={`New tab (${modKey}T)`} onClick={() => void newWebAppTab(app.id).catch(fail)}><Plus size={14} /></ChromeButton>
        <DockButton popoutKey={key} />
      </>}
      {splitActions}
      <LoadingStrip loading={tab?.loading} />
    </header>
    <Stage tab={tab} paneId={splitSide} activePane={isActiveSplitPane} empty={<div className="grid min-h-0 flex-1 place-items-center">
      {error ? <EmptyState icon={Globe} title={`Couldn’t open ${app.name}`}>{error}</EmptyState>
        : <div className="flex items-center gap-2 text-sm text-fg-3"><Spinner /> Opening {app.name}…</div>}
    </div>} />
  </div>;
}

/** Embeddable Browser tab pane used inside SplitStage (supports live dual native WebContentsViews). */
export function BrowserTabPane({
  tabId, splitSide, isActiveSplitPane, splitActions,
}: { tabId: number; splitSide: SplitSide; isActiveSplitPane: boolean; splitActions?: ReactNode }) {
  return <BrowserMode forcedTabId={tabId} splitSide={splitSide} isActiveSplitPane={isActiveSplitPane} splitActions={splitActions} />;
}

/** Embeddable Web App pane used inside SplitStage (Slack/Gmail/Admin beside a chat or browser tab). */
export function WebAppTabPane({
  appId, splitSide, isActiveSplitPane, splitActions,
}: { appId: string; splitSide: SplitSide; isActiveSplitPane: boolean; splitActions?: ReactNode }) {
  return <WebAppMode forcedAppId={appId} splitSide={splitSide} isActiveSplitPane={isActiveSplitPane} splitActions={splitActions} />;
}

/**
 * Browser (address bar + bookmarks + extensions + panels; its tabs live in the sidebar) or a focused Web App, each with the
 * docked Agent Drawer. In a pop-out window (`popoutTarget`) it shows that Web App / the Browser with its own tab strip.
 */
export function BrowserView({ popoutTarget }: { popoutTarget?: PopoutTarget } = {}) {
  const { section, refreshBrowserState, session, storeTarget } = useHelmStore(useShallow((state) => ({
    section: state.section, refreshBrowserState: state.refreshBrowserState, session: state.session, storeTarget: state.popoutTarget,
  })));
  useEffect(() => { void refreshBrowserState().catch(() => {}); }, [refreshBrowserState, session]);
  const target = popoutTarget ?? storeTarget;
  const showApp = target ? target.kind === "app" : section === "app";
  return showApp ? <WebAppMode popoutTarget={target} /> : <BrowserMode popoutTarget={target} />;
}
