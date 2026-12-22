import { useEffect, useRef, useState, type RefObject } from "react";
import {
  ChevronDown, ChevronUp, Clock, Download, ExternalLink, FolderOpen, Globe, Pause, Play, Plus, Puzzle, Search, Settings2, Shield, ShieldCheck, ShieldOff, Star, Trash2, X,
} from "lucide-react";
import type { PodBrowserTab } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { urlHost } from "../lib/browser";
import { findOverlayBounds } from "../lib/browser-overlays";
import { formatBytes, type BrowserBookmark, type BrowserExtensionInfo, type BrowserHistoryEntry } from "../lib/browser-features";
import { useDraft } from "../lib/drafts";
import { age, modKey } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { useElementRect, useNativeOverlay, useNativeOverlaySupport } from "./NativeOverlay";
import { cx, Toggle, useAction } from "./ui";

function SmallFavicon({ url, size = 12 }: { url?: string; size?: number }) {
  if (url && /^(https?:|data:image\/)/.test(url)) {
    return <img src={url} alt="" width={size} height={size} draggable={false} className="shrink-0 rounded-[2px]" />;
  }
  return <Globe size={size} strokeWidth={1.75} className="shrink-0 text-fg-3" />;
}

/**
 * Toolbar buttons for loaded Chrome extensions (pre-installed uBlock Origin + any custom unpacked extensions).
 * Left-click opens the extension's real native popup (`popup-fenix.html` for uBlock Origin) anchored directly
 * below the button; right-click opens Dashboard / Logger / Disable / Manage Extensions.
 */
export function ExtensionActionButtons({ tab }: { tab?: PodBrowserTab }) {
  const { native, extensions } = useHelmStore(useShallow((state) => ({
    native: state.nativeBrowser,
    extensions: state.browserExtensions,
  })));
  const loaded = extensions.filter((ext) => ext.loaded && ext.enabled);
  if (!native || loaded.length === 0) return null;

  const rectOf = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };

  return <div className="flex items-center gap-0.5" data-extension-actions>
    {loaded.map((ext) => {
      const badge = ext.badgeText?.trim();
      return <button key={ext.key} type="button"
        data-extension-button={ext.key}
        title={`${ext.title || ext.name}${badge ? ` (${badge})` : ""}\nClick for controls · Right-click for options`}
        aria-label={`${ext.name} controls`}
        onClick={(event) => {
          void native.openExtensionPopup?.({ id: ext.key, tabId: tab?.tabId, anchorRect: rectOf(event.currentTarget) });
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          void native.openExtensionMenu?.({ id: ext.key, anchorRect: rectOf(event.currentTarget) });
        }}
        className="icon-btn relative size-7">
        {ext.iconDataUrl
          ? <img src={ext.iconDataUrl} alt="" width={16} height={16} draggable={false} className="size-4 rounded-[3px]" />
          : <Shield size={14} />}
        {badge && <span
          style={ext.badgeColor ? { backgroundColor: ext.badgeColor } : undefined}
          className="tnum pointer-events-none absolute -right-0.5 -bottom-0.5 min-w-[14px] rounded-[4px] bg-bad px-1 text-center text-[9px] leading-[13px] font-semibold text-white shadow-sm">
          {badge}
        </span>}
      </button>;
    })}
  </div>;
}

/** Slim in-flow Bookmarks Bar directly below the Address Bar (never occluded by WebContentsView). */
export function BookmarksBar({ onOpen }: { onOpen: (url: string, background?: boolean) => void }) {
  const { bookmarks, showBar, native } = useHelmStore(useShallow((state) => ({
    bookmarks: state.browserBookmarks,
    showBar: state.browserPrefs.showBookmarksBar,
    native: state.nativeBrowser,
  })));
  const [editing, setEditing] = useState<BrowserBookmark>();
  const [editTitle, setEditTitle] = useState("");

  if (!showBar || bookmarks.length === 0) return null;

  return <div role="toolbar" aria-label="Bookmarks bar" data-bookmarks-bar
    className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-surface/40 px-3 text-xs">
    {bookmarks.map((bm) => (
      editing?.id === bm.id ? <form key={bm.id} className="flex items-center gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          void native?.updateBookmark?.({ id: bm.id, title: editTitle });
          setEditing(undefined);
        }}>
        <input autoFocus value={editTitle} onChange={(e) => setEditTitle(e.target.value)}
          onBlur={() => setEditing(undefined)}
          onKeyDown={(e) => { if (e.key === "Escape") setEditing(undefined); }}
          className="field h-6 w-36 px-1.5 text-xs" />
      </form> : <div key={bm.id} className="group flex shrink-0 items-center rounded-md hover:bg-hover">
        <button type="button"
          onClick={(event) => onOpen(bm.url, event.metaKey || event.ctrlKey)}
          onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
          onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onOpen(bm.url, true); } }}
          onContextMenu={(event) => { event.preventDefault(); setEditing(bm); setEditTitle(bm.title); }}
          title={`${bm.title}\n${bm.url}\nMiddle-click for background tab · Right-click to rename`}
          className="flex h-6 max-w-[170px] items-center gap-1.5 rounded-md px-2 text-fg-2 transition-colors hover:text-fg">
          <SmallFavicon url={bm.favIconUrl} size={12} />
          <span className="truncate">{bm.title || urlHost(bm.url)}</span>
        </button>
        <button type="button" title={`Remove ${bm.title}`} aria-label={`Remove bookmark ${bm.title}`}
          onClick={() => void native?.removeBookmark?.(bm.id)}
          className="icon-btn mr-0.5 size-4 opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
          <X size={10} />
        </button>
      </div>
    ))}
  </div>;
}

/**
 * Chrome-style Find in Page card (⌘F / ⌘G / ⇧⌘G / Enter / Shift+Enter / Esc), floating at the top-right
 * of the page viewport with zero layout shift. In Helm Desktop it renders into a focusable overlay
 * `WebContentsView` stacked above the tab (a shell DOM node there would be painted over); otherwise
 * it is an absolutely positioned card over the stage. Works in both Browser and Web App modes.
 */
export function FindBar({ tabId, stageRef }: { tabId?: number; stageRef: RefObject<HTMLElement | null> }) {
  const { open, seq, result, native, setOpen } = useHelmStore(useShallow((state) => ({
    open: state.browserFindOpen,
    seq: state.browserFindSeq,
    result: state.browserFindResult,
    native: state.nativeBrowser,
    setOpen: state.setBrowserFindOpen,
  })));
  const [query, setQuery] = useDraft("browser.find");
  const [matchCase, setMatchCase] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const overlay = useNativeOverlaySupport();
  const shown = open && tabId !== undefined;
  const stage = useElementRect(stageRef, shown && overlay);

  const runFind = (text: string, opts: { forward?: boolean; findNext?: boolean; matchCase?: boolean } = {}) => {
    if (tabId === undefined || !native?.findInPage) return;
    void native.findInPage({ tabId, text, forward: opts.forward ?? true, findNext: opts.findNext ?? false, matchCase: opts.matchCase ?? matchCase });
  };
  const close = () => {
    if (tabId !== undefined) void native?.stopFindInPage?.(tabId);
    setOpen(false);
  };
  const changeQuery = (next: string) => { setQuery(next); runFind(next, { findNext: false }); };
  const toggleCase = () => { const next = !matchCase; setMatchCase(next); if (query) runFind(query, { findNext: false, matchCase: next }); };

  useEffect(() => {
    if (open) {
      if (overlay) return; // The overlay focuses its own input on every new `seq`.
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    } else if (tabId !== undefined) {
      void native?.stopFindInPage?.(tabId);
    }
  }, [open, seq, tabId, native, overlay]);

  const activeResult = result?.tabId === tabId ? result : undefined;
  const countText = activeResult
    ? activeResult.matches > 0
      ? `${activeResult.activeMatchOrdinal} / ${activeResult.matches}`
      : query ? "No matches" : ""
    : "";
  const noMatches = activeResult?.matches === 0 && !!query;

  useNativeOverlay("find", shown && stage ? {
    bounds: findOverlayBounds(stage),
    focusToken: seq,
    state: { kind: "find", query, matchCase, count: countText, noMatches, mod: modKey },
  } : undefined, (action) => {
    if (action.type === "query") changeQuery(action.value);
    else if (action.type === "next" || action.type === "prev") { if (query) runFind(query, { forward: action.type === "next", findNext: true }); }
    else if (action.type === "match-case") toggleCase();
    else if (action.type === "close") close();
  });

  if (!shown || overlay) return null;

  return <div role="search" aria-label="Find in page" data-find-bar
    className="absolute top-2.5 right-3 z-20 flex h-[42px] w-[392px] max-w-[calc(100%-24px)] items-center gap-1.5 rounded-[10px] border border-line-2 bg-raised pr-1.5 pl-2.5 text-xs shadow-pop animate-pop-in">
    <Search size={13} className="shrink-0 text-fg-3" />
    <input ref={inputRef} aria-label="Find in page" value={query} placeholder="Find in page…"
      onChange={(event) => changeQuery(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); close(); }
        else if (event.key === "Enter") { event.preventDefault(); runFind(query, { forward: !event.shiftKey, findNext: true }); }
      }}
      className="field h-[26px] min-w-0 flex-1 text-xs" />
    {countText && <span className={cx("tnum shrink-0 text-2xs", noMatches ? "text-bad" : "text-fg-3")}>{countText}</span>}
    <button type="button" aria-pressed={matchCase} title="Match case" onClick={toggleCase}
      className={cx("icon-btn h-[26px] shrink-0 px-1.5 font-mono text-2xs", matchCase && "bg-active text-fg")}>Aa</button>
    <span aria-hidden className="h-4 w-px shrink-0 bg-line-2" />
    <button type="button" className="icon-btn size-[26px] shrink-0" title={`Previous match (⇧${modKey}G)`} aria-label="Previous match" disabled={!query}
      onClick={() => runFind(query, { forward: false, findNext: true })}><ChevronUp size={14} /></button>
    <button type="button" className="icon-btn size-[26px] shrink-0" title={`Next match (${modKey}G)`} aria-label="Next match" disabled={!query}
      onClick={() => runFind(query, { forward: true, findNext: true })}><ChevronDown size={14} /></button>
    <button type="button" className="icon-btn size-[26px] shrink-0" title="Close find (Esc)" aria-label="Close find" onClick={close}><X size={13} /></button>
  </div>;
}

/** Floating bottom-left hover-link URL preview pill (absolute overlay — zero layout shift; native tabs also paint a fixed Shadow DOM pill inside `tab-preload.ts`). */
export function TargetUrlBar() {
  const targetUrl = useHelmStore((state) => state.browserTargetUrl);
  if (!targetUrl) return null;
  return <div data-target-url className="pointer-events-none absolute bottom-0 left-0 z-20 flex max-w-[min(65%,560px)] items-center rounded-tr-md border-t border-r border-line bg-surface/95 px-2.5 py-0.5 font-mono text-[11px] text-fg-2 shadow-sm">
    <span className="truncate">{targetUrl}</span>
  </div>;
}

/** In-flow right panel for History, Downloads, and Extensions (resizes WebContentsView cleanly beside it). */
export function BrowserSidePanel({ onOpenUrl }: { onOpenUrl: (url: string, background?: boolean) => void }) {
  const { panel, setPanel, downloads, extensions, native, openSettings, notify } = useHelmStore(useShallow((state) => ({
    panel: state.browserPanel,
    setPanel: state.setBrowserPanel,
    downloads: state.browserDownloads,
    extensions: state.browserExtensions,
    native: state.nativeBrowser,
    openSettings: state.openSettings,
    notify: state.notify,
  })));
  const [historyQuery, setHistoryQuery] = useDraft("browser.history.search");
  const [historyItems, setHistoryItems] = useState<BrowserHistoryEntry[]>([]);
  const action = useAction();

  useEffect(() => {
    if (panel !== "history" || !native?.listHistory) return;
    let cancelled = false;
    void native.listHistory({ query: historyQuery, limit: 200 }).then((items) => {
      if (!cancelled) setHistoryItems(items);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [panel, historyQuery, native]);

  if (!panel) return null;

  const tabs: Array<{ id: "history" | "downloads" | "extensions"; label: string }> = [
    { id: "history", label: "History" },
    { id: "downloads", label: "Downloads" },
    { id: "extensions", label: "Extensions" },
  ];

  return <aside aria-label={`Browser ${panel}`} data-browser-panel={panel}
    className="flex w-[320px] shrink-0 flex-col border-l border-line bg-canvas">
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-line px-2">
      {tabs.map((item) => (
        <button key={item.id} type="button" onClick={() => setPanel(item.id)}
          className={cx("h-7 rounded-md px-2 text-xs font-medium transition-colors",
            panel === item.id ? "bg-active text-fg" : "text-fg-3 hover:bg-hover hover:text-fg")}>
          {item.label}
        </button>
      ))}
      <span className="flex-1" />
      <button type="button" className="icon-btn size-7" aria-label="Close panel" onClick={() => setPanel(undefined)}><X size={13} /></button>
    </div>

    {panel === "history" && <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 border-b border-line p-2">
        <input aria-label="Search history" value={historyQuery} onChange={(e) => setHistoryQuery(e.target.value)}
          placeholder="Search history…" className="field h-7 min-w-0 flex-1 text-xs" />
        <button type="button" className="btn btn-ghost h-7 px-2 text-2xs" disabled={historyItems.length === 0}
          onClick={() => void native?.clearHistory?.().then((items) => { setHistoryItems(items); notify("Browsing history cleared"); })}>
          Clear
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-1.5">
        {historyItems.length === 0 ? <p className="px-3 py-8 text-center text-xs text-fg-3">No browsing history yet.</p>
          : historyItems.map((entry) => (
            <div key={entry.url} className="group flex items-center gap-1.5 rounded-md px-2 py-1.5 hover:bg-hover">
              <button type="button" onClick={(e) => onOpenUrl(entry.url, e.metaKey || e.ctrlKey)}
                className="flex min-w-0 flex-1 items-center gap-2 text-left">
                <SmallFavicon url={entry.favIconUrl} size={13} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs text-fg">{entry.title || urlHost(entry.url)}</p>
                  <p className="truncate text-2xs text-fg-3">{urlHost(entry.url)} · {age(entry.visitedAt)}</p>
                </div>
              </button>
              <button type="button" aria-label="Delete history entry"
                onClick={() => void native?.deleteHistory?.(entry.url).then(setHistoryItems)}
                className="icon-btn size-5 opacity-0 group-hover:opacity-100"><Trash2 size={11} /></button>
            </div>
          ))}
      </div>
    </div>}

    {panel === "downloads" && <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-line px-3 py-2 text-xs">
        <span className="text-fg-3">{downloads.length} {downloads.length === 1 ? "item" : "items"}</span>
        <button type="button" className="btn btn-ghost h-6 px-2 text-2xs" disabled={downloads.length === 0}
          onClick={() => void native?.downloadAction?.({ action: "clear" })}>Clear finished</button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
        {downloads.length === 0 ? <p className="px-3 py-8 text-center text-xs text-fg-3">No downloads yet.</p>
          : downloads.map((dl) => {
            const pct = dl.totalBytes > 0 ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100)) : undefined;
            return <div key={dl.id} className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-2.5 text-xs">
              <div className="flex items-start gap-2">
                <Download size={13} className="mt-0.5 shrink-0 text-fg-3" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-fg" title={dl.filename}>{dl.filename}</p>
                  <p className="tnum text-2xs text-fg-3">
                    {dl.state === "progressing"
                      ? `${formatBytes(dl.receivedBytes)}${dl.totalBytes > 0 ? ` / ${formatBytes(dl.totalBytes)}` : ""}${dl.paused ? " · Paused" : ""}`
                      : dl.state === "completed"
                        ? `${formatBytes(dl.totalBytes || dl.receivedBytes)} · Completed`
                        : dl.state === "cancelled" ? "Cancelled" : "Interrupted"}
                  </p>
                </div>
              </div>
              {dl.state === "progressing" && <div className="h-1 overflow-hidden rounded-full bg-line">
                <div className="h-full bg-info transition-all" style={{ width: `${pct ?? 35}%` }} />
              </div>}
              <div className="flex items-center gap-1">
                {dl.state === "progressing" ? <>
                  <button type="button" className="btn btn-ghost h-6 px-2 text-2xs"
                    onClick={() => void native?.downloadAction?.({ id: dl.id, action: dl.paused ? "resume" : "pause" })}>
                    {dl.paused ? <><Play size={10} /> Resume</> : <><Pause size={10} /> Pause</>}
                  </button>
                  <button type="button" className="btn btn-ghost h-6 px-2 text-2xs text-bad"
                    onClick={() => void native?.downloadAction?.({ id: dl.id, action: "cancel" })}>Cancel</button>
                </> : dl.state === "completed" && <>
                  <button type="button" className="btn btn-ghost h-6 px-2 text-2xs"
                    onClick={() => void native?.downloadAction?.({ id: dl.id, action: "open" })}>
                    <ExternalLink size={10} /> Open
                  </button>
                  <button type="button" className="btn btn-ghost h-6 px-2 text-2xs"
                    onClick={() => void native?.downloadAction?.({ id: dl.id, action: "reveal" })}>
                    <FolderOpen size={10} /> Show in folder
                  </button>
                </>}
              </div>
            </div>;
          })}
      </div>
    </div>}

    {panel === "extensions" && <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 border-b border-line p-2">
        <button type="button" className="btn btn-primary h-7 flex-1 text-xs" disabled={action.busy || !native?.loadUnpackedExtension}
          onClick={() => void action.run(async () => {
            const res = await native?.loadUnpackedExtension?.();
            if (res?.added) notify(`Loaded extension ${res.added.name}`);
          }).catch((err) => notify(errorText(err)))}>
          <Plus size={12} /> Load unpacked…
        </button>
        <button type="button" className="icon-btn size-7" title="Browser & Extension settings" aria-label="Browser settings"
          onClick={() => openSettings("browser")}><Settings2 size={13} /></button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
        {extensions.length === 0 ? <p className="px-3 py-8 text-center text-xs text-fg-3">No extensions loaded.</p>
          : extensions.map((ext) => <ExtensionCard key={ext.key} ext={ext} compact />)}
      </div>
    </div>}
  </aside>;
}

/** Shared card for uBlock Origin and any user-loaded unpacked Chrome extension. */
export function ExtensionCard({ ext, compact = false }: { ext: BrowserExtensionInfo; compact?: boolean }) {
  const { native, notify } = useHelmStore(useShallow((state) => ({ native: state.nativeBrowser, notify: state.notify })));
  const action = useAction();
  const isUbo = ext.key === "bundled:ublock-origin";

  return <div data-extension-card={ext.key}
    className={cx("flex flex-col gap-2 rounded-lg border border-line bg-surface", compact ? "p-2.5" : "p-3.5")}>
    <div className="flex items-start gap-2.5">
      <div className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-canvas">
        {ext.iconDataUrl
          ? <img src={ext.iconDataUrl} alt="" width={20} height={20} className="size-5 rounded-[3px]" />
          : isUbo
            ? (ext.enabled ? <ShieldCheck size={16} className="text-ok" /> : <ShieldOff size={16} className="text-fg-3" />)
            : <Puzzle size={16} className="text-fg-2" />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium text-fg">{ext.name}</span>
          <span className="tnum text-2xs text-fg-3">v{ext.version}</span>
          {ext.bundled && <span className="rounded bg-info-soft px-1.5 py-px text-[10px] font-medium text-info">Pre-installed</span>}
        </div>
        {ext.description && <p className="mt-0.5 line-clamp-2 text-2xs text-fg-3">{ext.description}</p>}
        {ext.error && <p className="mt-1 text-2xs text-bad">{ext.error}</p>}
      </div>
      <Toggle checked={ext.enabled}
        label=""
        onChange={(next) => {
          if (action.busy || !native?.setExtensionEnabled) return;
          void action.run(async () => {
            await native.setExtensionEnabled?.({ id: ext.key, enabled: next });
            notify(`${ext.name} ${next ? "enabled" : "disabled"}`);
          });
        }} />
    </div>
    <div className="flex flex-wrap items-center gap-1.5">
      {ext.loaded && ext.optionsUrl && <button type="button" className="btn btn-ghost h-6 px-2 text-2xs"
        onClick={() => void native?.openExtensionOptions?.({ id: ext.key })}>
        <Settings2 size={11} /> {isUbo ? "Dashboard & Filter Lists" : "Options"}
      </button>}
      {ext.loaded && isUbo && <button type="button" className="btn btn-ghost h-6 px-2 text-2xs"
        onClick={() => void native?.openExtensionOptions?.({ id: ext.key, page: "logger-ui.html" })}>
        <Clock size={11} /> Logger
      </button>}
      {!ext.bundled && <button type="button" className="btn btn-ghost ml-auto h-6 px-2 text-2xs text-bad"
        onClick={() => void action.run(async () => {
          await native?.removeExtension?.(ext.key);
          notify(`Removed ${ext.name}`);
        })}>
        <Trash2 size={11} /> Remove
      </button>}
    </div>
  </div>;
}

/** Bookmark star icon button rendered inside the Address Bar. */
export function BookmarkStarButton({ tab }: { tab: PodBrowserTab }) {
  const { bookmarks, toggleBookmark } = useHelmStore(useShallow((state) => ({
    bookmarks: state.browserBookmarks,
    toggleBookmark: state.toggleCurrentBookmark,
  })));
  if (!tab.url || tab.url === "about:blank" || tab.url.startsWith("chrome-extension://")) return null;
  const saved = bookmarks.some((b) => b.url === tab.url);
  return <button type="button"
    title={saved ? `Remove bookmark (${modKey}D)` : `Bookmark this page (${modKey}D)`}
    aria-label={saved ? "Remove bookmark" : "Bookmark this page"}
    aria-pressed={saved}
    onMouseDown={(event) => event.preventDefault()}
    onClick={() => void toggleBookmark(tab)}
    className={cx("icon-btn size-6 shrink-0", saved ? "text-warn" : "text-fg-3 hover:text-fg")}>
    <Star size={12} fill={saved ? "currentColor" : "none"} />
  </button>;
}
