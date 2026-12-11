import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowLeft, ArrowRight, Bot, Clock, Copy, Download, ExternalLink, Globe, Hand, Lock, Pin, PinOff, Play, Plus, Puzzle, RotateCw, Search, ShieldAlert, Sparkles, SquareTerminal, Star, Undo2, Volume2, VolumeX, X,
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
import { currentTab, sortTabs, urlHost } from "../lib/browser";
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
 * Agent / takeover status, laid out above the native viewport (never over it: a `WebContentsView` would paint on top).
 * The remote-stream canvas renders its own banner.
 */
export function TabStatusBanner({ tab }: { tab: PodBrowserTab }) {
  const updateBrowserTab = useHelmStore((state) => state.updateBrowserTab);
  const action = useAction();
  if (!tab.paused && !tab.agentActive) return null;
  const paused = tab.paused;
  return <div role="status" data-tab-status={paused ? "paused" : "agent"}
    className={cx("flex h-9 shrink-0 items-center gap-2.5 border-b px-3 text-xs",
      paused ? "border-[color-mix(in_srgb,var(--c-warn)_30%,transparent)] bg-warn-soft text-fg" : "border-line bg-info-soft text-fg")}>
    {paused ? <Hand size={13} className="shrink-0 text-warn" /> : <Bot size={13} className="shrink-0 text-info" />}
    <span className="min-w-0 flex-1 truncate">
      {paused ? "Human takeover active — agent actions are paused on this tab." : "Agent is acting on this tab…"}</span>
    <button type="button" className="btn btn-ghost h-6 shrink-0 px-2 text-xs" disabled={action.busy}
      onClick={() => void action.run(() => updateBrowserTab({ tabId: tab.tabId, paused: !paused }))}>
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
    hidden: state.overlayModalCount > 0 || (state.section !== "browser" && state.section !== "app") || state.mode !== "live",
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

/** Main stage + optional FindBar + BrowserSidePanel + docked Agent Drawer + TargetUrlBar. */
function Stage({ tab, empty, frameless = false, onOpenUrl }: {
  tab?: PodBrowserTab; empty: ReactNode; frameless?: boolean; onOpenUrl?: (url: string, background?: boolean) => void;
}) {
  const { drawerOpen, findOpen, native } = useHelmStore(useShallow((state) => ({
    drawerOpen: state.agentDrawerOpen, findOpen: state.browserFindOpen, native: !!state.nativeBrowser,
  })));
  useRefocusTabOnClose(drawerOpen, native ? tab?.tabId : undefined);
  useRefocusTabOnClose(findOpen, native ? tab?.tabId : undefined);
  const view = tab && (native
    ? <><TabStatusBanner tab={tab} /><FindBar tabId={tab.tabId} /><NativeBrowserViewport key={tab.tabId} tabId={tab.tabId} /><TargetUrlBar /></>
    : <BrowserCanvas key={tab.tabId} tabId={tab.tabId} />);
  return <div className="relative flex min-h-0 flex-1">
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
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

function AddressBar({ tab, onSuggestionsChange }: {
  tab: PodBrowserTab;
  onSuggestionsChange: (state: { items: OmniboxSuggestion[]; selected: number; onPick: (item: OmniboxSuggestion) => void } | undefined) => void;
}) {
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

  useEffect(() => {
    if (editing && suggestions.length > 0) {
      onSuggestionsChange({ items: suggestions, selected: Math.min(selectedIdx, suggestions.length - 1), onPick: pickSuggestion });
    } else {
      onSuggestionsChange(undefined);
    }
  }, [editing, suggestions, selectedIdx]);

  useEffect(() => () => onSuggestionsChange(undefined), []);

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

  return <form onSubmit={submit} className="field flex h-7 min-w-0 flex-1 items-center gap-1.5 px-2 focus-within:border-line-2">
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
  </form>;
}

/** In-flow Omnibox suggestions list rendered between the Address Bar and the native viewport (zero WebContentsView occlusion). */
function OmniboxSuggestionsStrip({ state }: {
  state?: { items: OmniboxSuggestion[]; selected: number; onPick: (item: OmniboxSuggestion) => void };
}) {
  if (!state || state.items.length === 0) return null;
  return <div role="listbox" aria-label="Address suggestions" data-omnibox-suggestions
    className="flex shrink-0 flex-col border-b border-line bg-surface px-3 py-1 text-xs">
    {state.items.map((item, idx) => (
      <button key={`${item.kind}:${item.tabId ?? ""}:${item.url}:${idx}`} type="button" role="option"
        aria-selected={idx === state.selected}
        onMouseDown={(event) => { event.preventDefault(); state.onPick(item); }}
        className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left transition-colors",
          idx === state.selected ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
        {item.kind === "search" ? <Search size={12} className="shrink-0 text-fg-3" />
          : item.kind === "bookmark" ? <Star size={12} className="shrink-0 text-warn" />
            : item.kind === "history" ? <Clock size={12} className="shrink-0 text-fg-3" />
              : <Globe size={12} className="shrink-0 text-fg-3" />}
        <span className="truncate font-medium">{item.title}</span>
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
  onTabContext?: (tab: PodBrowserTab) => void;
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
        if (onTabContext) onTabContext(tab);
        else onTogglePin(tab);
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

/** In-flow tab actions strip opened on tab right-click (never covered by WebContentsView). */
function TabContextBar({ tab, muted, onCloseMenu, onAction }: {
  tab?: PodBrowserTab;
  muted: boolean;
  onCloseMenu: () => void;
  onAction: (kind: "reload" | "duplicate" | "pin" | "mute" | "copy" | "close" | "close-others" | "close-right" | "reopen") => void;
}) {
  if (!tab) return null;
  const run = (kind: Parameters<typeof onAction>[0]) => { onCloseMenu(); onAction(kind); };
  return <div role="menu" aria-label="Tab options" data-tab-context-bar
    className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-raised px-3 text-xs">
    <span className="max-w-[140px] truncate pr-1 font-medium text-fg-3">{tab.title || urlHost(tab.url) || "Tab"}</span>
    <button type="button" role="menuitem" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => run("reload")}><RotateCw size={11} /> Reload</button>
    <button type="button" role="menuitem" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => run("duplicate")}><Copy size={11} /> Duplicate</button>
    <button type="button" role="menuitem" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => run("pin")}>
      {tab.pinned ? <><PinOff size={11} /> Unpin</> : <><Pin size={11} /> Pin</>}
    </button>
    <button type="button" role="menuitem" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => run("mute")}>
      {muted ? <><Volume2 size={11} /> Unmute</> : <><VolumeX size={11} /> Mute</>}
    </button>
    <button type="button" role="menuitem" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => run("copy")}>Copy URL</button>
    <span className="mx-0.5 h-3.5 w-px bg-line" />
    <button type="button" role="menuitem" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => run("close-others")}>Close others</button>
    <button type="button" role="menuitem" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => run("close-right")}>Close to right</button>
    <button type="button" role="menuitem" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => run("reopen")}><Undo2 size={11} /> Reopen closed</button>
    <span className="flex-1" />
    <button type="button" className="icon-btn size-6" aria-label="Close tab menu" onClick={onCloseMenu}><X size={12} /></button>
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
  const [omnibox, setOmnibox] = useState<{ items: OmniboxSuggestion[]; selected: number; onPick: (item: OmniboxSuggestion) => void }>();
  const [contextTabId, setContextTabId] = useState<number>();

  // Web App tabs live behind their sidebar entries; the strip holds everything else.
  const tabs = allTabs.filter((tab) => !tab.appId);
  const active = currentTab({ section: "browser", browserTabs: allTabs, activeBrowserTabId });
  const contextTab = contextTabId !== undefined ? tabs.find((t) => t.tabId === contextTabId) : undefined;
  const pin = (tab: PodBrowserTab) => void action.run(() => updateBrowserTab({ tabId: tab.tabId, pinned: !tab.pinned }));
  const open = (url?: string, background = false) => openBrowserTab({ ...(url && { url }), activate: !background });

  const openUrlFromChrome = (url: string, background = false) => {
    if (!background && active) {
      void navigateBrowserTab({ tabId: active.tabId, url }).catch((err) => notify(errorText(err)));
    } else {
      void open(url, background).catch((err) => notify(errorText(err)));
    }
  };

  const runTabContextAction = (kind: "reload" | "duplicate" | "pin" | "mute" | "copy" | "close" | "close-others" | "close-right" | "reopen") => {
    if (!contextTab) return;
    if (kind === "reload") void navigateBrowserTab({ tabId: contextTab.tabId, action: "reload" });
    else if (kind === "duplicate") void duplicateBrowserTab(contextTab.tabId);
    else if (kind === "pin") pin(contextTab);
    else if (kind === "mute") void toggleTabMute(contextTab.tabId);
    else if (kind === "copy") void navigator.clipboard?.writeText(contextTab.url).then(() => notify("Copied tab URL"), () => {});
    else if (kind === "close") void closeBrowserTab(contextTab.tabId);
    else if (kind === "close-others") void native?.closeOtherTabs?.(contextTab.tabId);
    else if (kind === "close-right") void native?.closeTabsToRight?.(contextTab.tabId);
    else if (kind === "reopen") void reopenClosedBrowserTab();
  };

  return <div className="flex min-h-0 flex-1 flex-col">
    <header data-drag-region className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pr-[calc(0.75rem+var(--wc-pad,0px))] pl-3">
      <TabStrip
        tabs={tabs}
        activeId={active?.tabId}
        tabMeta={tabMeta}
        onSelect={(tabId) => { setContextTabId(undefined); openBrowser(tabId); void updateBrowserTab({ tabId, active: true }).catch(() => {}); }}
        onNew={() => void action.run(() => open())}
        onClose={(tabId) => void action.run(() => closeBrowserTab(tabId))}
        onTogglePin={pin}
        onToggleMute={(tabId) => void toggleTabMute(tabId)}
        onTabContext={(tab) => setContextTabId((cur) => (cur === tab.tabId ? undefined : tab.tabId))}
      />
    </header>
    <TabContextBar
      tab={contextTab}
      muted={!!(contextTab && tabMeta[contextTab.tabId]?.muted)}
      onCloseMenu={() => setContextTabId(undefined)}
      onAction={runTabContextAction}
    />
    {active && <div className="relative flex h-11 shrink-0 items-center gap-1.5 border-b border-line px-3">
      <NavButtons tab={active} />
      <AddressBar key={active.tabId} tab={active} onSuggestionsChange={setOmnibox} />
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
    <OmniboxSuggestionsStrip state={omnibox} />
    <BookmarksBar onOpen={openUrlFromChrome} />
    <Stage tab={active} onOpenUrl={openUrlFromChrome} empty={<StartPage podName={podName} apps={webApps} onOpen={(url) => open(url)} />} />
  </div>;
}

function WebAppMode() {
  const { app, tab, session, poppedOut, openBrowserTab, openWebAppModal, popOutWebApp, dockWebApp } = useHelmStore(useShallow((state) => {
    const app = state.webApps.find((item) => item.id === state.activeAppId);
    const tab = app ? currentTab({ section: "app", browserTabs: state.browserTabs, activeAppId: app.id, activeAppTabs: state.activeAppTabs }) : undefined;
    return {
      app, tab, session: state.session,
      poppedOut: !!app && state.poppedOutApps.includes(app.id),
      openBrowserTab: state.openBrowserTab, openWebAppModal: state.openWebAppModal,
      popOutWebApp: state.popOutWebApp, dockWebApp: state.dockWebApp,
    };
  }));
  const [error, setError] = useState<string>();
  const appId = app?.id;
  // Open (or focus) the app's persistent pod tab, so leaving and coming back keeps you signed in.
  useEffect(() => {
    if (!appId || poppedOut) return;
    let cancelled = false;
    setError(undefined);
    openBrowserTab({ appId, activate: true }).catch((reason: unknown) => { if (!cancelled) setError(errorText(reason)); });
    return () => { cancelled = true; };
  }, [appId, poppedOut, session, openBrowserTab]);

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
