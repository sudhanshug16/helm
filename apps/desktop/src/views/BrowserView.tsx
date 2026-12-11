import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import {
  ArrowLeft, ArrowRight, Bot, Clock, Download, ExternalLink, Globe, Hand, Lock, Pin, PinOff, Play, Plus, Puzzle, RotateCw, Search, ShieldAlert, Sparkles, SquareTerminal, Star, Volume2, VolumeX, X,
} from "lucide-react";
import type { PodBrowserTab, WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { AgentDrawer } from "../components/AgentDrawer";
import { BrowserCanvas } from "../components/BrowserCanvas";
import {
  BookmarksBar, BookmarkStarButton, BrowserSidePanel, ExtensionActionButtons, FindBar, TargetUrlBar,
} from "../components/BrowserChrome";
import { WebAppIcon } from "../components/WebAppIcon";
import { cx, EmptyState, openExternal, Spinner, useAction } from "../components/ui";
import { nativeViewportHidden, useElementRect, useNativeOverlay, useNativeOverlaySupport } from "../components/NativeOverlay";
import { currentTab, sortTabs, urlHost, webAppNeedsTab } from "../lib/browser";
import {
  omniboxOverlayBounds, statusOverlayBounds, tabContextMenuItems, type OmniboxOverlayItem, type TabMenuAction, type TabMenuEntry,
} from "../lib/browser-overlays";
import {
  formatZoomPercent, normalizeAddressWithPrefs, rankOmniboxSuggestions, searchEngineOf,
  type BrowserHistoryEntry, type BrowserTabMeta, type OmniboxSuggestion,
} from "../lib/browser-features";
import { activePodName } from "../lib/pod-config";
import { modKey } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";

function TabFavicon({ tab, size = 13 }: { tab: Pick<PodBrowserTab, "favIconUrl" | "loading">; size?: number }) {
  if (tab.loading) return <Spinner size={size - 1} />;
  if (tab.favIconUrl && /^(https?:|data:image\/(png|x-icon|vnd\.microsoft\.icon|jpeg|gif|webp);)/.test(tab.favIconUrl)) {
    return <img src={tab.favIconUrl} alt="" width={size} height={size} draggable={false} className="shrink-0 rounded-[3px]" />;
  }
  return <Globe size={size} strokeWidth={1.75} className="shrink-0 text-fg-3" />;
}

function ChromeButton({ label, onClick, disabled, active, children }: { label: string; onClick: (event: React.MouseEvent<HTMLButtonElement>) => void; disabled?: boolean; active?: boolean; children: ReactNode }) {
  return <button type="button" className={cx("icon-btn relative size-7", active && "bg-active text-fg")} title={label} aria-label={label} aria-pressed={active}
    disabled={disabled} onClick={onClick}>{children}</button>;
}

/** Back / Forward / Reload-or-Stop for a pod tab. Shift+Click Reload performs a hard cache-bypassing reload. */
function NavButtons({ tab }: { tab?: PodBrowserTab }) {
  const navigateBrowserTab = useHelmStore((state) => state.navigateBrowserTab);
  const action = useAction();
  const go = (kind: "back" | "forward" | "reload" | "hard-reload" | "stop") => {
    if (tab) void action.run(() => navigateBrowserTab({ tabId: tab.tabId, action: kind }));
  };
  return <div className="flex items-center gap-0.5">
    <ChromeButton label={`Back (${modKey}[)`} disabled={!tab?.canGoBack} onClick={() => go("back")}><ArrowLeft size={14} /></ChromeButton>
    <ChromeButton label={`Forward (${modKey}])`} disabled={!tab?.canGoForward} onClick={() => go("forward")}><ArrowRight size={14} /></ChromeButton>
    {tab?.loading
      ? <ChromeButton label="Stop loading (Esc)" onClick={() => go("stop")}><X size={14} /></ChromeButton>
      : <ChromeButton label={`Reload (${modKey}R · Shift+click hard reload)`} disabled={!tab}
          onClick={(event) => go(event.shiftKey ? "hard-reload" : "reload")}><RotateCw size={13} /></ChromeButton>}
  </div>;
}

/** Take over (pause the agent) / Resume agent. */
function TakeoverButton({ tab }: { tab?: PodBrowserTab }) {
  const updateBrowserTab = useHelmStore((state) => state.updateBrowserTab);
  const action = useAction();
  if (!tab) return null;
  return <button type="button" className={cx("btn btn-ghost h-7 px-2 text-xs", tab.paused && "text-warn")} disabled={action.busy}
    title={tab.paused ? "Let agents act on this tab again" : "Pause agent actions on this tab and drive it yourself"}
    onClick={() => void action.run(() => updateBrowserTab({ tabId: tab.tabId, paused: !tab.paused }))}>
    {tab.paused ? <><Play size={12} /> Resume agent</> : <><Hand size={12} /> Take over</>}
  </button>;
}

function AskAgentButton() {
  const { open, toggle } = useHelmStore(useShallow((state) => ({ open: state.agentDrawerOpen, toggle: state.toggleAgentDrawer })));
  return <button type="button" aria-pressed={open} onClick={() => toggle()} title={`Ask Agent (${modKey}J)`}
    className={cx("btn h-7 px-2 text-xs", open ? "btn-primary" : "btn-ghost")}>
    <Sparkles size={12} /> Ask Agent <span className="ml-0.5 opacity-60">{modKey}J</span>
  </button>;
}

/** Open Chromium DevTools for a native tab (Helm Desktop only). */
function InspectButton({ tab }: { tab?: PodBrowserTab }) {
  const native = useHelmStore((state) => state.nativeBrowser);
  const action = useAction();
  if (!native || !tab) return null;
  return <ChromeButton label="Inspect (DevTools · F12)" onClick={() => void action.run(() => native.openDevTools(tab.tabId))}><SquareTerminal size={13} /></ChromeButton>;
}

/** Open the tab's page in the system browser. */
function ExternalButton({ tab }: { tab?: PodBrowserTab }) {
  const action = useAction();
  if (!tab) return null;
  const web = /^https?:/i.test(tab.url);
  return <ChromeButton label="Open in external browser" disabled={!web} onClick={() => void action.run(() => openExternal(tab.url))}>
    <ExternalLink size={13} /></ChromeButton>;
}

/** Downloads / History / Extensions quick-panel toggles in the browser toolbar. */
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

/** Thin indeterminate loading bar overlaid along a header's bottom edge or a frameless viewport's top edge (never in-flow, zero layout shift; native frameless tabs also paint a fixed Shadow DOM bar inside `tab-preload.ts`). */
export function LoadingStrip({ loading, edge = "bottom" }: { loading?: boolean; edge?: "top" | "bottom" }) {
  if (!loading) return null;
  return <div role="progressbar" aria-label="Loading page" data-loading-strip
    className={cx("pointer-events-none absolute inset-x-0 z-20 h-[2px] overflow-hidden",
      edge === "top" ? "top-0 bg-line/40" : "bottom-0")}>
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

const hiddenBounds = (tabId: number) => ({ tabId, x: 0, y: 0, width: 0, height: 0, visible: false });

/**
 * Placeholder that Helm Desktop's native `WebContentsView` tab is laid over, pixel-aligned via
 * `ResizeObserver` + window resize. Native views always paint above the page, so the tab hides
 * whenever a modal / palette is open or the shell shows another view.
 */
export function NativeBrowserViewport({ tabId }: { tabId: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const { native, hidden } = useHelmStore(useShallow((state) => ({
    native: state.nativeBrowser,
    hidden: nativeViewportHidden(state),
  })));
  useLayoutEffect(() => {
    const element = ref.current;
    if (!native || !element) return;
    if (hidden) {
      native.setBounds(hiddenBounds(tabId));
      return;
    }
    let frame = 0;
    const place = () => {
      const rect = element.getBoundingClientRect();
      native.setBounds({ tabId, x: rect.left, y: rect.top, width: rect.width, height: rect.height, visible: rect.width > 0 && rect.height > 0 });
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
    place();
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      native.setBounds(hiddenBounds(tabId));
    };
  }, [native, tabId, hidden]);
  return <div ref={ref} data-native-tab={tabId} className="min-h-0 min-w-0 flex-1 bg-canvas" />;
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
 * preview, frameless loading bar) — none of them in-flow, so the viewport never moves or resizes
 * when they appear — plus the docked BrowserSidePanel and Agent Drawer beside it.
 */
function Stage({ tab, empty, frameless = false, onOpenUrl }: {
  tab?: PodBrowserTab; empty: ReactNode; frameless?: boolean; onOpenUrl?: (url: string, background?: boolean) => void;
}) {
  const { drawerOpen, findOpen, native } = useHelmStore(useShallow((state) => ({
    drawerOpen: state.agentDrawerOpen, findOpen: state.browserFindOpen, native: !!state.nativeBrowser,
  })));
  useRefocusTabOnClose(drawerOpen, native ? tab?.tabId : undefined);
  useRefocusTabOnClose(findOpen, native ? tab?.tabId : undefined);
  const stageRef = useRef<HTMLDivElement>(null);
  const view = tab && (native
    ? <>
      <NativeBrowserViewport key={tab.tabId} tabId={tab.tabId} />
      <TabStatusBanner tab={tab} stageRef={stageRef} />
      <FindBar tabId={tab.tabId} stageRef={stageRef} />
      <TargetUrlBar />
    </>
    : <BrowserCanvas key={tab.tabId} tabId={tab.tabId} />);
  return <div className="relative flex min-h-0 flex-1">
    <div ref={stageRef} data-browser-stage className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {frameless && <LoadingStrip loading={tab?.loading} edge="top" />}
      {view ?? empty}
    </div>
    {!frameless && onOpenUrl && <BrowserSidePanel onOpenUrl={onOpenUrl} />}
    {drawerOpen && <AgentDrawer contextTabId={tab?.tabId} />}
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
  const { navigateBrowserTab, openBrowser, updateBrowserTab, prefs, bookmarks, tabs, meta, setTabZoom, native } = useHelmStore(useShallow((state) => ({
    navigateBrowserTab: state.navigateBrowserTab,
    openBrowser: state.openBrowser,
    updateBrowserTab: state.updateBrowserTab,
    prefs: state.browserPrefs,
    bookmarks: state.browserBookmarks,
    tabs: state.browserTabs,
    meta: state.browserTabMeta[tab.tabId],
    setTabZoom: state.setTabZoom,
    native: state.nativeBrowser,
  })));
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
      openBrowser(item.tabId);
      void updateBrowserTab({ tabId: item.tabId, active: true }).catch(() => {});
      return;
    }
    void action.run(() => navigateBrowserTab({ tabId: tab.tabId, url: item.url }));
  };

  useEffect(() => {
    setSelectedIdx(0);
  }, [value, editing]);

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
      onFocus={(event) => { setEditing(true); event.currentTarget.select(); }}
      onBlur={() => setTimeout(() => setEditing(false), 120)}
      onChange={(event) => setValue(event.target.value)}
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

const toOverlayItem = (item: OmniboxSuggestion): OmniboxOverlayItem => ({
  kind: item.kind === "search" || item.kind === "bookmark" || item.kind === "history" || item.kind === "tab" ? item.kind : "url",
  title: item.title, url: item.url,
});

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

/** Pinned tabs, a divider, then regular tabs, audio mute toggles, close buttons, `+`, and right-click menu trigger. */
export function TabStrip({ tabs, activeId, tabMeta, onSelect, onNew, onClose, onTogglePin, onToggleMute, onTabContext }: {
  tabs: readonly PodBrowserTab[];
  activeId?: number;
  tabMeta?: Readonly<Record<number, BrowserTabMeta>>;
  onSelect: (tabId: number) => void;
  onNew: () => void;
  onClose: (tabId: number) => void;
  onTogglePin: (tab: PodBrowserTab) => void;
  onToggleMute?: (tabId: number) => void;
  /** Right-click on a tab: `point` is in window coordinates, `anchor` the tab's rect. */
  onTabContext?: (tab: PodBrowserTab, point: { x: number; y: number }, anchor: { x: number; y: number; width: number; height: number }) => void;
}) {
  const ordered = sortTabs(tabs);
  const pinned = ordered.filter((tab) => tab.pinned);
  const regular = ordered.filter((tab) => !tab.pinned);
  const item = (tab: PodBrowserTab) => {
    const active = tab.tabId === activeId;
    const meta = tabMeta?.[tab.tabId];
    const showAudio = !!(meta?.audible || meta?.muted);
    return <div key={tab.tabId} role="tab" aria-selected={active} data-tab-id={tab.tabId} data-pinned={tab.pinned || undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        if (onTabContext) {
          onTabContext(tab, { x: event.clientX, y: event.clientY }, { x: rect.left, y: rect.top, width: rect.width, height: rect.height });
        } else onTogglePin(tab);
      }}
      // Middle-click closes a regular tab, like Chrome (mousedown is swallowed so it doesn't start autoscroll).
      onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
      onAuxClick={(event) => { if (event.button === 1 && !tab.pinned) { event.preventDefault(); onClose(tab.tabId); } }}
      className={cx("group relative flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors",
        tab.pinned ? "max-w-[44px]" : "w-[180px]",
        active ? "border-line-2 bg-surface text-fg" : "border-transparent text-fg-2 hover:bg-hover hover:text-fg")}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" onClick={() => onSelect(tab.tabId)}
        title={`${tab.title || tab.url}\n${tab.url}${tab.pinned ? "\nRight-click to unpin or manage tab" : "\nRight-click for tab options"}`}>
        <TabFavicon tab={tab} />
        {tab.pinned ? <Pin size={9} className="shrink-0 text-fg-3" aria-label="Pinned" /> : <span className="min-w-0 flex-1 truncate">{tab.title || urlHost(tab.url) || "New tab"}</span>}
        {tab.agentActive && <Bot size={11} className="shrink-0 text-info" aria-label="Agent active" />}
      </button>
      {showAudio && onToggleMute && <button type="button"
        className="icon-btn size-5 shrink-0 text-fg-2 hover:text-fg"
        title={meta?.muted ? "Unmute tab" : "Mute tab"}
        aria-label={meta?.muted ? "Unmute tab" : "Mute tab"}
        onClick={(event) => { event.stopPropagation(); onToggleMute(tab.tabId); }}>
        {meta?.muted ? <VolumeX size={11} className="text-warn" /> : <Volume2 size={11} />}
      </button>}
      {!tab.pinned && <>
        <button type="button" className="icon-btn size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100" title="Pin tab" aria-label={`Pin ${tab.title || "tab"}`}
          onClick={() => onTogglePin(tab)}><Pin size={10} /></button>
        <button type="button" className="icon-btn size-5" title="Close tab" aria-label={`Close ${tab.title || "tab"}`} onClick={() => onClose(tab.tabId)}><X size={11} /></button>
      </>}
    </div>;
  };
  return <div role="tablist" aria-label="Browser tabs" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
    {pinned.map(item)}
    {pinned.length > 0 && regular.length > 0 && <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-line" />}
    {regular.map(item)}
    <button type="button" className="icon-btn size-7 shrink-0" title={`New tab (${modKey}T)`} aria-label="New tab" onClick={onNew}><Plus size={14} /></button>
  </div>;
}

/**
 * Tab right-click menu (DOM fallback; Helm Desktop pops up a native OS menu instead). A fixed-position
 * popover anchored below the tab: it never pushes the Address Bar or page down.
 */
export function TabContextMenu({ tab, entries, anchor, onClose, onAction }: {
  tab: PodBrowserTab;
  entries: readonly TabMenuEntry[];
  anchor: { x: number; y: number };
  onClose: () => void;
  onAction: (action: TabMenuAction) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(anchor);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof window === "undefined") return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      x: Math.max(8, Math.min(anchor.x, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(anchor.y, window.innerHeight - height - 8)),
    });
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
  return <div ref={ref} role="menu" aria-label={`${tab.title || urlHost(tab.url) || "Tab"} options`} data-tab-context-menu
    style={{ left: pos.x, top: pos.y }}
    className="fixed z-50 flex w-[220px] flex-col gap-px rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop animate-pop-in">
    {entries.map((entry, idx) => entry.type === "separator"
      ? <div key={`sep-${idx}`} role="separator" className="my-0.5 h-px bg-line" />
      : <button key={entry.action} type="button" role="menuitem" disabled={!entry.enabled}
        onClick={() => { onClose(); onAction(entry.action); }}
        className="flex h-7 items-center rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent">
        {entry.label}
      </button>)}
  </div>;
}

function StartPage({ podName, apps, onOpen }: { podName: string; apps: readonly WebApp[]; onOpen: (url: string) => Promise<unknown> }) {
  const { openWebApp, openWebAppModal, browserError, native, bookmarks, prefs } = useHelmStore(useShallow((state) => ({
    openWebApp: state.openWebApp,
    openWebAppModal: state.openWebAppModal,
    browserError: state.browserError,
    native: !!state.nativeBrowser,
    bookmarks: state.browserBookmarks,
    prefs: state.browserPrefs,
  })));
  const [value, setValue] = useState("");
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
        if (url) void action.run(async () => { await onOpen(url); setValue(""); });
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
        {apps.map((app) => <button key={app.id} type="button" onClick={() => openWebApp(app.id)}
          className="flex h-8 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-sm text-fg-2 transition-colors hover:border-line-2 hover:text-fg">
          <WebAppIcon app={app} /> {app.name}</button>)}
      </div> : <button type="button" className="btn btn-ghost text-xs" onClick={() => openWebAppModal({})}><Plus size={12} /> Add web app (Slack, Admin, Gmail…)</button>}
    </div>
  </div>;
}

function BrowserMode() {
  const state = useHelmStore(useShallow((store) => ({
    tabs: store.browserTabs,
    activeBrowserTabId: store.activeBrowserTabId,
    webApps: store.webApps,
    podName: activePodName(store),
    tabMeta: store.browserTabMeta,
    native: store.nativeBrowser,
    openBrowser: store.openBrowser,
    openBrowserTab: store.openBrowserTab,
    closeBrowserTab: store.closeBrowserTab,
    updateBrowserTab: store.updateBrowserTab,
    navigateBrowserTab: store.navigateBrowserTab,
    duplicateBrowserTab: store.duplicateBrowserTab,
    reopenClosedBrowserTab: store.reopenClosedBrowserTab,
    toggleTabMute: store.toggleTabMute,
    notify: store.notify,
  })));
  const {
    tabs: allTabs, activeBrowserTabId, webApps, podName, tabMeta, native,
    openBrowser, openBrowserTab, closeBrowserTab, updateBrowserTab, navigateBrowserTab,
    duplicateBrowserTab, reopenClosedBrowserTab, toggleTabMute, notify,
  } = state;
  const action = useAction();
  const [contextMenu, setContextMenu] = useState<{ tabId: number; x: number; y: number }>();
  const closeContextMenu = useCallback(() => setContextMenu(undefined), []);

  // Web App tabs live behind their sidebar entries; the strip holds everything else.
  const tabs = allTabs.filter((tab) => !tab.appId);
  const active = currentTab({ section: "browser", browserTabs: allTabs, activeBrowserTabId });
  const contextTab = contextMenu ? tabs.find((t) => t.tabId === contextMenu.tabId) : undefined;
  const pin = (tab: PodBrowserTab) => void action.run(() => updateBrowserTab({ tabId: tab.tabId, pinned: !tab.pinned }));
  const open = (url?: string, background = false) => openBrowserTab({ ...(url && { url }), activate: !background });

  const openUrlFromChrome = (url: string, background = false) => {
    if (!background && active) {
      void navigateBrowserTab({ tabId: active.tabId, url }).catch((err) => notify(errorText(err)));
    } else {
      void open(url, background).catch((err) => notify(errorText(err)));
    }
  };

  const runTabContextAction = (kind: TabMenuAction, target: PodBrowserTab) => {
    const fail = (err: unknown) => notify(errorText(err));
    if (kind === "reload") void navigateBrowserTab({ tabId: target.tabId, action: "reload" }).catch(fail);
    else if (kind === "duplicate") void duplicateBrowserTab(target.tabId).catch(fail);
    else if (kind === "pin") pin(target);
    else if (kind === "mute") void toggleTabMute(target.tabId).catch(fail);
    else if (kind === "copy") void navigator.clipboard?.writeText(target.url).then(() => notify("Copied tab URL"), () => {});
    else if (kind === "close") void closeBrowserTab(target.tabId).catch(fail);
    else if (kind === "close-others") void native?.closeOtherTabs?.(target.tabId);
    else if (kind === "close-right") void native?.closeTabsToRight?.(target.tabId);
    else if (kind === "reopen") void reopenClosedBrowserTab().catch(fail);
  };
  // Items picked from the native tab menu come back here, so both menus share one implementation.
  const runRef = useRef(runTabContextAction);
  runRef.current = runTabContextAction;
  useEffect(() => native?.onTabContextAction?.(({ tabId, action: kind }) => {
    const target = useHelmStore.getState().browserTabs.find((item) => item.tabId === tabId && !item.appId);
    if (target) runRef.current(kind, target);
  }), [native]);
  const openTabContext = (tab: PodBrowserTab, point: { x: number; y: number }, anchor: { x: number; y: number; height: number }) => {
    if (native?.showTabContextMenu) {
      native.showTabContextMenu({ tabId: tab.tabId, x: point.x, y: point.y });
      return;
    }
    setContextMenu((cur) => (cur?.tabId === tab.tabId ? undefined : { tabId: tab.tabId, x: anchor.x, y: anchor.y + anchor.height + 4 }));
  };
  const contextEntries = (target: PodBrowserTab): TabMenuEntry[] => {
    const ordered = sortTabs(tabs);
    const index = ordered.findIndex((item) => item.tabId === target.tabId);
    return tabContextMenuItems({
      pinned: target.pinned,
      muted: !!tabMeta[target.tabId]?.muted,
      url: target.url,
      hasOthers: ordered.some((item) => item.tabId !== target.tabId && !item.pinned),
      hasRight: ordered.slice(index + 1).some((item) => !item.pinned),
      canReopen: !!native?.reopenClosedTab,
    });
  };

  return <div className="flex min-h-0 flex-1 flex-col">
    <header data-drag-region className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pr-[calc(0.75rem+var(--wc-pad,0px))] pl-3">
      <TabStrip
        tabs={tabs}
        activeId={active?.tabId}
        tabMeta={tabMeta}
        onSelect={(tabId) => { setContextMenu(undefined); openBrowser(tabId); void updateBrowserTab({ tabId, active: true }).catch(() => {}); }}
        onNew={() => void action.run(() => open())}
        onClose={(tabId) => void action.run(() => closeBrowserTab(tabId))}
        onTogglePin={pin}
        onToggleMute={(tabId) => void toggleTabMute(tabId)}
        onTabContext={openTabContext}
      />
    </header>
    {contextTab && contextMenu && <TabContextMenu tab={contextTab} entries={contextEntries(contextTab)} anchor={contextMenu}
      onClose={closeContextMenu} onAction={(kind) => runTabContextAction(kind, contextTab)} />}
    {active && <div className="relative flex h-11 shrink-0 items-center gap-1.5 border-b border-line px-3">
      <NavButtons tab={active} />
      <AddressBar key={active.tabId} tab={active} />
      <ExtensionActionButtons tab={active} />
      <BrowserPanelButtons />
      <ChromeButton label={active.pinned ? "Unpin tab" : "Pin tab"} active={active.pinned} onClick={() => pin(active)}>
        {active.pinned ? <PinOff size={13} /> : <Pin size={13} />}</ChromeButton>
      <InspectButton tab={active} />
      <ExternalButton tab={active} />
      <TakeoverButton tab={active} />
      <AskAgentButton />
      <LoadingStrip loading={active.loading} />
    </div>}
    <BookmarksBar onOpen={openUrlFromChrome} />
    <Stage tab={active} onOpenUrl={openUrlFromChrome} empty={<StartPage podName={podName} apps={webApps} onOpen={(url) => open(url)} />} />
  </div>;
}

function WebAppMode() {
  const { app, tab, needsTab, session, poppedOut, openBrowserTab, openWebAppModal, popOutWebApp, dockWebApp } = useHelmStore(useShallow((state) => {
    const app = state.webApps.find((item) => item.id === state.activeAppId);
    const tab = app ? currentTab({ section: "app", browserTabs: state.browserTabs, activeAppId: app.id, activeAppTabs: state.activeAppTabs }) : undefined;
    return {
      app, tab, session: state.session,
      needsTab: !!app && webAppNeedsTab(state.browserTabs, app.id),
      poppedOut: !!app && state.poppedOutApps.includes(app.id),
      openBrowserTab: state.openBrowserTab, openWebAppModal: state.openWebAppModal,
      popOutWebApp: state.popOutWebApp, dockWebApp: state.dockWebApp,
    };
  }));
  const [error, setError] = useState<string>();
  const appId = app?.id;
  // Open the app's persistent tab only when it has none yet (leaving and coming back keeps you signed in).
  // An app that already has tabs shows exactly the one chosen in `activeAppTabs` — e.g. a sub-tab
  // clicked in the sidebar — and must never be bounced back to its main tab.
  useEffect(() => {
    if (!appId || poppedOut || !needsTab) return;
    let cancelled = false;
    setError(undefined);
    openBrowserTab({ appId, activate: true }).catch((reason: unknown) => { if (!cancelled) setError(errorText(reason)); });
    return () => { cancelled = true; };
  }, [appId, poppedOut, needsTab, session, openBrowserTab]);

  if (!app) return <div className="grid min-h-0 flex-1 place-items-center">
    <EmptyState icon={Globe} title="Web app not found" action={<button className="btn btn-primary" onClick={() => openWebAppModal({})}><Plus size={13} /> Add web app</button>}>
      It may have been removed on another device.
    </EmptyState>
  </div>;

  if (poppedOut) return <div className="grid min-h-0 flex-1 place-items-center px-6" data-webapp-popped-out={app.id}>
    <EmptyState icon={ExternalLink} title={`${app.name} is open in a separate window`} action={<div className="flex items-center gap-2">
      <button type="button" className="btn btn-primary" onClick={() => void popOutWebApp(app.id)}>Focus window</button>
      <button type="button" className="btn" onClick={() => void dockWebApp(app.id)}>Dock back into Helm</button>
    </div>}>
      Closing the pop-out window automatically brings {app.name} back here without losing your session.
    </EmptyState>
  </div>;

  return <div className="flex min-h-0 flex-1 flex-col" data-webapp-frameless={app.id}>
    <Stage frameless tab={tab} empty={<div className="grid min-h-0 flex-1 place-items-center">
      {error ? <EmptyState icon={Globe} title={`Couldn’t open ${app.name}`}>{error}</EmptyState>
        : <div className="flex items-center gap-2 text-sm text-fg-3"><Spinner /> Opening {app.name}…</div>}
    </div>} />
  </div>;
}

/** Browser (tab strip + address bar + bookmarks + extensions + panels) or a focused Web App, each with the docked Agent Drawer. */
export function BrowserView() {
  const { section, refreshBrowserState, session } = useHelmStore(useShallow((state) => ({
    section: state.section, refreshBrowserState: state.refreshBrowserState, session: state.session,
  })));
  useEffect(() => { void refreshBrowserState().catch(() => {}); }, [refreshBrowserState, session]);
  return section === "app" ? <WebAppMode /> : <BrowserMode />;
}
