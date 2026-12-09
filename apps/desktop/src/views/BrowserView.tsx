import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowLeft, ArrowRight, Bot, Check, ExternalLink, Globe, Hand, Pencil, Pin, PinOff, Play, Plus, RotateCw, Sparkles, SquareTerminal, X,
} from "lucide-react";
import type { PodBrowserTab, WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { AgentDrawer } from "../components/AgentDrawer";
import { BrowserCanvas } from "../components/BrowserCanvas";
import { WebAppIcon } from "../components/WebAppIcon";
import { cx, EmptyState, openExternal, Spinner, useAction } from "../components/ui";
import { currentTab, normalizeAddress, sortTabs, urlHost } from "../lib/browser";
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

function ChromeButton({ label, onClick, disabled, active, children }: { label: string; onClick: () => void; disabled?: boolean; active?: boolean; children: ReactNode }) {
  return <button type="button" className={cx("icon-btn size-7", active && "bg-active text-fg")} title={label} aria-label={label} aria-pressed={active}
    disabled={disabled} onClick={onClick}>{children}</button>;
}

/** Back / Forward / Reload for a pod tab. */
function NavButtons({ tab }: { tab?: PodBrowserTab }) {
  const navigateBrowserTab = useHelmStore((state) => state.navigateBrowserTab);
  const action = useAction();
  const go = (kind: "back" | "forward" | "reload") => { if (tab) void action.run(() => navigateBrowserTab({ tabId: tab.tabId, action: kind })); };
  return <div className="flex items-center gap-0.5">
    <ChromeButton label="Back" disabled={!tab?.canGoBack} onClick={() => go("back")}><ArrowLeft size={14} /></ChromeButton>
    <ChromeButton label="Forward" disabled={!tab?.canGoForward} onClick={() => go("forward")}><ArrowRight size={14} /></ChromeButton>
    <ChromeButton label="Reload" disabled={!tab} onClick={() => go("reload")}><RotateCw size={13} /></ChromeButton>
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
  return <ChromeButton label="Inspect (DevTools)" onClick={() => void action.run(() => native.openDevTools(tab.tabId))}><SquareTerminal size={13} /></ChromeButton>;
}

/** Open the tab's page in the system browser. */
function ExternalButton({ tab }: { tab?: PodBrowserTab }) {
  const action = useAction();
  if (!tab) return null;
  const web = /^https?:/i.test(tab.url);
  return <ChromeButton label="Open in external browser" disabled={!web} onClick={() => void action.run(() => openExternal(tab.url))}>
    <ExternalLink size={13} /></ChromeButton>;
}

/** Thin indeterminate strip along a header's bottom edge while the page loads (nothing — and no animation — otherwise). */
export function LoadingStrip({ loading }: { loading?: boolean }) {
  if (!loading) return null;
  return <div role="progressbar" aria-label="Loading page" data-loading-strip
    className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden">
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

/** Main stage + optional docked Agent Drawer. */
function Stage({ tab, empty }: { tab?: PodBrowserTab; empty: ReactNode }) {
  const { drawerOpen, native } = useHelmStore(useShallow((state) => ({ drawerOpen: state.agentDrawerOpen, native: !!state.nativeBrowser })));
  const view = tab && (native
    ? <><TabStatusBanner tab={tab} /><NativeBrowserViewport key={tab.tabId} tabId={tab.tabId} /></>
    : <BrowserCanvas key={tab.tabId} tabId={tab.tabId} />);
  return <div className="flex min-h-0 flex-1">
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">{view ?? empty}</div>
    {drawerOpen && <AgentDrawer contextTabId={tab?.tabId} />}
  </div>;
}

function AddressBar({ tab }: { tab: PodBrowserTab }) {
  const navigateBrowserTab = useHelmStore((state) => state.navigateBrowserTab);
  // A fresh tab shows an empty, focused field rather than `about:blank`.
  const shown = tab.url === "about:blank" ? "" : tab.url;
  const [value, setValue] = useState(shown);
  const [editing, setEditing] = useState(false);
  const action = useAction();
  useEffect(() => { if (!editing) setValue(shown); }, [shown, editing]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const url = normalizeAddress(value);
    if (!url) return;
    setEditing(false);
    (document.activeElement as HTMLElement | null)?.blur();
    void action.run(() => navigateBrowserTab({ tabId: tab.tabId, url }));
  };
  return <form onSubmit={submit} className="flex min-w-0 flex-1">
    <input aria-label="Address" spellCheck={false} value={value} placeholder="Search or enter address" autoFocus={!shown}
      onFocus={(event) => { setEditing(true); event.currentTarget.select(); }} onBlur={() => setEditing(false)}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Escape") { setValue(shown); event.currentTarget.blur(); } }}
      className="field h-7 min-w-0 flex-1 font-mono text-xs" />
  </form>;
}

/** Pinned tabs, a divider, then regular tabs, close buttons and `+`. */
export function TabStrip({ tabs, activeId, onSelect, onNew, onClose, onTogglePin }: {
  tabs: readonly PodBrowserTab[]; activeId?: number; onSelect: (tabId: number) => void; onNew: () => void;
  onClose: (tabId: number) => void; onTogglePin: (tab: PodBrowserTab) => void;
}) {
  const ordered = sortTabs(tabs);
  const pinned = ordered.filter((tab) => tab.pinned);
  const regular = ordered.filter((tab) => !tab.pinned);
  const item = (tab: PodBrowserTab) => {
    const active = tab.tabId === activeId;
    return <div key={tab.tabId} role="tab" aria-selected={active} data-tab-id={tab.tabId} data-pinned={tab.pinned || undefined}
      onContextMenu={(event) => { event.preventDefault(); onTogglePin(tab); }}
      // Middle-click closes a regular tab, like Chrome (mousedown is swallowed so it doesn't start autoscroll).
      onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
      onAuxClick={(event) => { if (event.button === 1 && !tab.pinned) { event.preventDefault(); onClose(tab.tabId); } }}
      className={cx("group relative flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors",
        tab.pinned ? "max-w-[44px]" : "w-[180px]",
        active ? "border-line-2 bg-surface text-fg" : "border-transparent text-fg-2 hover:bg-hover hover:text-fg")}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" onClick={() => onSelect(tab.tabId)}
        title={`${tab.title || tab.url}\n${tab.url}${tab.pinned ? "\nRight-click to unpin" : ""}`}>
        <TabFavicon tab={tab} />
        {tab.pinned ? <Pin size={9} className="shrink-0 text-fg-3" aria-label="Pinned" /> : <span className="min-w-0 flex-1 truncate">{tab.title || urlHost(tab.url) || "New tab"}</span>}
        {tab.agentActive && <Bot size={11} className="shrink-0 text-info" aria-label="Agent active" />}
      </button>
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
    <button type="button" className="icon-btn size-7 shrink-0" title="New tab" aria-label="New tab" onClick={onNew}><Plus size={14} /></button>
  </div>;
}

function StartPage({ podName, apps, onOpen }: { podName: string; apps: readonly WebApp[]; onOpen: (url: string) => Promise<unknown> }) {
  const { openWebApp, openWebAppModal, browserError, native } = useHelmStore(useShallow((state) => ({
    openWebApp: state.openWebApp, openWebAppModal: state.openWebAppModal, browserError: state.browserError, native: !!state.nativeBrowser,
  })));
  const [value, setValue] = useState("");
  const action = useAction();
  return <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto px-6">
    <div className="flex w-full max-w-[520px] flex-col items-center gap-5 text-center">
      <span className="grid size-10 place-items-center rounded-xl border border-line bg-surface text-fg-2 shadow-card"><Globe size={18} strokeWidth={1.6} /></span>
      <div className="flex flex-col gap-1">
        <p className="text-base font-medium text-fg">{native ? "Open a tab" : `Open a tab on ${podName}`}</p>
        <p className="text-sm text-fg-3">{native
          ? `Pages run in Helm’s built-in browser, stay signed in, and ${podName}’s agents can work in them with you.`
          : "Pages run in your pod’s browser, stay signed in, and agents can work in them with you."}</p>
        {browserError && <p className="text-xs text-bad">{browserError}</p>}
      </div>
      <form className="flex w-full gap-2" onSubmit={(event) => {
        event.preventDefault();
        const url = normalizeAddress(value);
        if (url) void action.run(async () => { await onOpen(url); setValue(""); });
      }}>
        <input aria-label="Open URL" autoFocus spellCheck={false} value={value} onChange={(event) => setValue(event.target.value)}
          placeholder="Search or enter address" className="field h-9 min-w-0 flex-1 text-sm" />
        <button className="btn btn-primary h-9" disabled={action.busy || !value.trim()}>Open</button>
      </form>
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
    tabs: store.browserTabs, activeBrowserTabId: store.activeBrowserTabId, webApps: store.webApps, podName: activePodName(store),
    openBrowser: store.openBrowser, openBrowserTab: store.openBrowserTab, closeBrowserTab: store.closeBrowserTab,
    updateBrowserTab: store.updateBrowserTab, notify: store.notify,
  })));
  const { tabs: allTabs, activeBrowserTabId, webApps, podName, openBrowser, openBrowserTab, closeBrowserTab, updateBrowserTab } = state;
  const action = useAction();
  // Web App tabs live behind their sidebar entries; the strip holds everything else.
  const tabs = allTabs.filter((tab) => !tab.appId);
  const active = currentTab({ section: "browser", browserTabs: allTabs, activeBrowserTabId });
  const pin = (tab: PodBrowserTab) => void action.run(() => updateBrowserTab({ tabId: tab.tabId, pinned: !tab.pinned }));
  const open = (url?: string) => openBrowserTab({ ...(url && { url }), activate: true });

  return <div className="flex min-h-0 flex-1 flex-col">
    <header data-drag-region className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pr-[calc(0.75rem+var(--wc-pad,0px))] pl-3">
      <TabStrip tabs={tabs} activeId={active?.tabId} onSelect={(tabId) => { openBrowser(tabId); void updateBrowserTab({ tabId, active: true }).catch(() => {}); }}
        onNew={() => void action.run(() => open())} onClose={(tabId) => void action.run(() => closeBrowserTab(tabId))} onTogglePin={pin} />
    </header>
    {active && <div className="relative flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
      <NavButtons tab={active} />
      <AddressBar key={active.tabId} tab={active} />
      <ChromeButton label={active.pinned ? "Unpin tab" : "Pin tab"} active={active.pinned} onClick={() => pin(active)}>
        {active.pinned ? <PinOff size={13} /> : <Pin size={13} />}</ChromeButton>
      <InspectButton tab={active} />
      <ExternalButton tab={active} />
      <TakeoverButton tab={active} />
      <AskAgentButton />
      <LoadingStrip loading={active.loading} />
    </div>}
    <Stage tab={active} empty={<StartPage podName={podName} apps={webApps} onOpen={(url) => open(url)} />} />
  </div>;
}

function WebAppMode() {
  const { app, tab, session, openBrowserTab, openWebAppModal, notify } = useHelmStore(useShallow((state) => {
    const app = state.webApps.find((item) => item.id === state.activeAppId);
    return {
      app, tab: app ? state.browserTabs.find((item) => item.appId === app.id) : undefined, session: state.session,
      openBrowserTab: state.openBrowserTab, openWebAppModal: state.openWebAppModal, notify: state.notify,
    };
  }));
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const appId = app?.id;
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  // Open (or focus) the app's persistent pod tab, so leaving and coming back keeps you signed in.
  useEffect(() => {
    if (!appId) return;
    let cancelled = false;
    setError(undefined);
    openBrowserTab({ appId, activate: true }).catch((reason: unknown) => { if (!cancelled) setError(errorText(reason)); });
    return () => { cancelled = true; };
  }, [appId, session, openBrowserTab]);

  if (!app) return <div className="grid min-h-0 flex-1 place-items-center">
    <EmptyState icon={Globe} title="Web app not found" action={<button className="btn btn-primary" onClick={() => openWebAppModal({})}><Plus size={13} /> Add web app</button>}>
      It may have been removed on another device.
    </EmptyState>
  </div>;

  return <div className="flex min-h-0 flex-1 flex-col">
    <header data-drag-region className="relative flex h-[52px] shrink-0 items-center gap-2 border-b border-line pr-[calc(0.75rem+var(--wc-pad,0px))] pl-4">
      <WebAppIcon app={app} favIconUrl={tab?.favIconUrl} size={18} />
      <h1 data-drag-region className="truncate text-base font-semibold tracking-[-0.01em] text-fg">{app.name}</h1>
      <NavButtons tab={tab} />
      <button type="button" className="pill min-w-0 max-w-[280px] font-mono text-2xs transition-colors hover:border-line-2 hover:text-fg"
        title={`${tab?.url || app.url}\nClick to copy URL`} aria-label="Copy URL"
        onClick={() => {
          const url = tab?.url || app.url;
          void navigator.clipboard.writeText(url).then(() => { setCopied(true); notify("Copied URL"); }, (reason: unknown) => notify(errorText(reason)));
        }}>
        {copied && <Check size={10} className="shrink-0 text-ok" />}
        <span className="truncate">{urlHost(tab?.url || app.url)}</span></button>
      <span data-drag-region className="flex-1" />
      <InspectButton tab={tab} />
      <ExternalButton tab={tab} />
      <TakeoverButton tab={tab} />
      <button type="button" className="icon-btn size-7" title="Edit web app" aria-label="Edit web app" onClick={() => openWebAppModal({ id: app.id })}><Pencil size={13} /></button>
      <AskAgentButton />
      <LoadingStrip loading={tab?.loading} />
    </header>
    <Stage tab={tab} empty={<div className="grid min-h-0 flex-1 place-items-center">
      {error ? <EmptyState icon={Globe} title={`Couldn’t open ${app.name}`}>{error}</EmptyState>
        : <div className="flex items-center gap-2 text-sm text-fg-3"><Spinner /> Opening {app.name}…</div>}
    </div>} />
  </div>;
}

/** Browser (tab strip + address bar) or a focused Web App, each with the docked Agent Drawer. */
export function BrowserView() {
  const { section, refreshBrowserState, session } = useHelmStore(useShallow((state) => ({
    section: state.section, refreshBrowserState: state.refreshBrowserState, session: state.session,
  })));
  useEffect(() => { void refreshBrowserState().catch(() => {}); }, [refreshBrowserState, session]);
  return section === "app" ? <WebAppMode /> : <BrowserMode />;
}

