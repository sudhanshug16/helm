import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import {
  ArrowDownToLine, ArrowUpFromLine, Boxes, Brain, Check, Download, Globe, Inbox, Laptop, LayoutGrid, Minus, Monitor, Moon, MoonStar, Plus, Search, Settings2, Square, Sun, X,
  type LucideIcon,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isQuietTime, isUpdateActive } from "@helm/protocol";
import { DEFAULT_DAEMON, normalizeDaemonUrl, readPodBookmarks, removePodBookmark, savePodBookmark, type PodBookmark } from "../lib/helm-client";
import { canUpdateClient } from "../lib/desktop-updates";
import { useHelmStore, type Section } from "../store/useHelmStore";
import { BoardView } from "../views/BoardView";
import { CommandPalette } from "./CommandPalette";
import { ConnectPodScreen } from "./ConnectPodScreen";
import { activeSyncs, etaText, syncCounts, syncPeerName, syncPillText } from "../lib/presentation";
import { cx, Dot, Kbd, Modal, ProgressBar, Segmented, Spinner, useAction } from "./ui";
import logo from "../../src-tauri/icons/128x128.png";

const AgentsView = lazy(() => import("../views/AgentsView").then((module) => ({ default: module.AgentsView })));
const InboxView = lazy(() => import("../views/InboxView").then((module) => ({ default: module.InboxView })));
const MemoryView = lazy(() => import("../views/MemoryView").then((module) => ({ default: module.MemoryView })));
const SystemView = lazy(() => import("../views/SystemView").then((module) => ({ default: module.SystemView })));

const sections = [
  { id: "board", label: "Board", icon: LayoutGrid },
  { id: "inbox", label: "Inbox", icon: Inbox },
  { id: "agents", label: "Agents", icon: Boxes },
  { id: "memory", label: "Memory", icon: Brain },
  { id: "system", label: "System", icon: Settings2 },
] as const satisfies readonly { id: Section; label: string; icon: LucideIcon }[];

type ThemePref = "dark" | "light" | "system";
const platform = isTauri() ? (/Mac/.test(navigator.userAgent) ? "mac" : "desktop") : "web";
const isMac = /Mac/.test(navigator.userAgent);
const mod = isMac ? "⌘" : "Ctrl";

function savedTheme(): ThemePref {
  try {
    const value = localStorage.getItem("helm.theme");
    return value === "light" || value === "system" ? value : "dark";
  } catch { return "dark"; }
}

function resolveTheme(pref: ThemePref): "dark" | "light" {
  if (pref !== "system") return pref;
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function WindowControls() {
  const action = useAction();
  if (platform !== "desktop") return null;
  const win = () => getCurrentWindow();
  return <div className="fixed top-0 right-0 z-40 flex h-[52px] items-center gap-0.5 pr-2">
    <button className="icon-btn" title="Minimize" aria-label="Minimize window" onClick={() => void action.run(() => win().minimize())}><Minus size={14} /></button>
    <button className="icon-btn" title="Maximize" aria-label="Maximize or restore window" onClick={() => void action.run(() => win().toggleMaximize())}><Square size={11} /></button>
    <button className="icon-btn hover:bg-bad-soft hover:text-bad" title="Close" aria-label="Close window" onClick={() => void action.run(() => win().close())}><X size={15} /></button>
  </div>;
}

function NavItem({ icon: Icon, label, active, count, shortcut, onClick }: {
  icon: LucideIcon; label: string; active: boolean; count?: number; shortcut?: string; onClick: () => void;
}) {
  return <button type="button" onClick={onClick} aria-current={active ? "page" : undefined} title={shortcut ? `${label}  ${shortcut}` : label}
    className={cx("group flex h-[30px] w-full items-center gap-2.5 rounded-md px-2 text-[13px] font-medium transition-colors duration-100",
      active ? "bg-active text-fg shadow-[0_1px_0_rgb(255_255_255/0.03)_inset]" : "text-fg-2 hover:bg-hover hover:text-fg")}>
    <Icon size={15} strokeWidth={active ? 2 : 1.75} className={active ? "text-fg" : "text-fg-3 group-hover:text-fg-2"} />
    <span className="flex-1 text-left">{label}</span>
    {!!count && <span className="tnum min-w-[18px] rounded-[5px] bg-info-soft px-1 text-center text-2xs font-semibold text-info">{count}</span>}
  </button>;
}

const opsFormat = new Intl.NumberFormat("en-US");

/** Compact sidebar indicator while any peer backfill / sync is in flight. Opens System → Pods. */
export function SyncProgressPill() {
  const { syncProgress, openPods } = useHelmStore(useShallow((state) => ({ syncProgress: state.syncProgress, openPods: state.openPods })));
  const active = activeSyncs(syncProgress);
  const lead = active[0];
  if (!lead) return null;
  const { done, total, direction } = syncCounts(lead);
  const extra = active.length - 1;
  const title = `${syncPillText(lead)}${extra ? ` · +${extra} more` : ""}`;
  const Icon = direction === "push" ? ArrowUpFromLine : ArrowDownToLine;
  const eta = etaText(lead.etaSec);
  return <div className="px-2.5 pb-2">
    <button type="button" onClick={openPods} title={`${title}\nOpen System → Pods`} aria-label={`${title}. Open System, Pods.`}
      className="group flex w-full animate-fade-in flex-col gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-2 text-left shadow-[0_1px_0_rgb(255_255_255/0.04)_inset] transition-colors hover:border-line-2 hover:bg-hover">
      <span className="flex items-center gap-1.5 text-2xs">
        <Icon size={11} strokeWidth={2} className="shrink-0 text-fg-3 group-hover:text-fg-2" />
        <span className="min-w-0 flex-1 truncate font-medium text-fg-2">
          {lead.phase === "connecting" ? `Connecting to ${syncPeerName(lead)}` : `Syncing ${direction === "push" ? "to" : "from"} ${syncPeerName(lead)}`}
        </span>
        {lead.percent !== undefined && <span className="tnum font-medium text-fg">{Math.floor(lead.percent)}%</span>}
      </span>
      <ProgressBar percent={lead.phase === "connecting" ? undefined : lead.percent} label={title} />
      <span className="flex items-center gap-1 text-2xs text-fg-3 tnum">
        <span className="truncate">{total ? `${opsFormat.format(done)} / ${opsFormat.format(total)} ops` : `${opsFormat.format(done)} ops`}</span>
        {eta && <span className="ml-auto shrink-0">{eta}</span>}
        {extra > 0 && <span className={cx("shrink-0", !eta && "ml-auto")}>+{extra}</span>}
      </span>
    </button>
  </div>;
}

function UpdatePill() {
  const status = useHelmStore((state) => state.updateStatus);
  const clientUpdating = useHelmStore((state) => state.clientUpdating);
  const openUpdates = useHelmStore((state) => state.openUpdates);
  if (!status) return null;
  const busy = status.pods.some((pod) => isUpdateActive(pod.phase));
  const available = status.pods.some((pod) => pod.updateAvailable) || status.clients.some((client) => canUpdateClient(status, client));
  if (!busy && !clientUpdating && !available) return null;
  const title = busy ? "Updating mesh…" : clientUpdating ? "Updating Helm Desktop…" : `Update ${status.releaseTag ?? `v${status.latestVersion}`} available`;
  return <div className="px-2.5 pb-2">
    <button type="button" onClick={openUpdates} title="Open System → Updates"
      className="flex w-full items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-left text-xs font-medium text-fg-2 transition-colors hover:border-line-2 hover:bg-hover">
      <Download size={13} className={cx("shrink-0 text-fg-3", (busy || clientUpdating) && "animate-pulse")} />{title}
    </button>
  </div>;
}

function SettingsDialog({ close, theme, setTheme }: { close: () => void; theme: ThemePref; setTheme: (value: ThemePref) => void }) {
  const { origin, connect, disconnect, streamOnline, pods, hasToken } = useHelmStore(useShallow((state) => ({
    origin: state.origin, connect: state.connect, disconnect: state.disconnect, streamOnline: state.streamOnline, pods: state.pods, hasToken: state.hasToken,
  })));
  const pod = pods.find((item) => item.baseUrl === origin) ?? pods.find((item) => item.isAnchor);
  const [url, setUrl] = useState(origin);
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [bookmarks, setBookmarks] = useState<PodBookmark[]>(readPodBookmarks);
  const bookmarked = new Set(bookmarks.map((item) => item.origin));
  // Mesh pods this pod knows about make one-click candidates (they still need their own pairing token).
  const meshPods = pods.flatMap((item) => {
    try {
      const target = normalizeDaemonUrl(item.baseUrl);
      return bookmarked.has(target) ? [] : [{ origin: target, name: item.name }];
    } catch { return []; }
  });

  function switchTo(target: string, name?: string) {
    setError("");
    try {
      const normalized = normalizeDaemonUrl(target);
      connect(normalized, token.trim() || undefined);
      setBookmarks(savePodBookmark(normalized, name ?? (normalized === origin ? pod?.name : undefined)));
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  return <Modal title="Settings" description="Pod connection and appearance." onClose={close} width={480}>
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-3">
        <p className="section-title">Pod</p>
        <div className="flex items-center gap-3 rounded-lg border border-line bg-field px-3 py-2.5">
          <Dot tone={streamOnline ? "ok" : "warn"} pulse={streamOnline} />
          <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium">{pod?.name ?? "helmd"}</p>
            <p className="truncate font-mono text-2xs text-fg-3">{origin}{hasToken ? " · token" : ""}</p></div>
          <span className="text-xs text-fg-3">{streamOnline ? "Live" : "Reconnecting"}</span>
        </div>
        <div role="list" aria-label="Saved pods" className="flex flex-col overflow-hidden rounded-lg border border-line">
          {[...bookmarks, ...meshPods.map((item) => ({ ...item, suggested: true }))].map((item) => {
            const current = item.origin === origin;
            const local = item.origin === DEFAULT_DAEMON;
            const suggested = "suggested" in item;
            return <div role="listitem" key={item.origin} className="group flex items-center gap-2.5 border-b border-line px-3 py-2 last:border-0 hover:bg-hover">
              <span className="grid size-6 shrink-0 place-items-center rounded-md border border-line bg-surface text-fg-3">{local ? <Laptop size={12} /> : <Globe size={12} />}</span>
              <button type="button" className="min-w-0 flex-1 text-left" disabled={current} onClick={() => switchTo(item.origin, item.name)}
                title={current ? "Connected" : `Switch to ${item.origin}`}>
                <span className="block truncate text-sm text-fg">{item.name ?? item.origin.replace(/^https?:\/\//, "")}
                  {suggested && <span className="ml-1.5 text-2xs text-fg-3">mesh pod</span>}</span>
                <span className="block truncate font-mono text-2xs text-fg-3">{item.origin}</span>
              </button>
              {current ? <Check size={13} className="shrink-0 text-ok" aria-label="Connected" />
                : <span className="text-2xs text-fg-3 opacity-0 group-hover:opacity-100">Switch</span>}
              {!local && !suggested && <button type="button" className="icon-btn size-6 opacity-0 group-hover:opacity-100" aria-label={`Forget ${item.origin}`}
                title="Forget this pod" onClick={() => setBookmarks(removePodBookmark(item.origin))}><X size={12} /></button>}
              {suggested && <button type="button" className="icon-btn size-6 opacity-0 group-hover:opacity-100" aria-label={`Save ${item.origin}`}
                title="Save to the list" onClick={() => setBookmarks(savePodBookmark(item.origin, item.name))}><Plus size={12} /></button>}
            </div>;
          })}
        </div>
        <form className="flex flex-col gap-2.5" onSubmit={(event) => { event.preventDefault(); switchTo(url); }}>
          <label className="label">Pod address<input className="field font-mono text-sm" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false}
            placeholder={DEFAULT_DAEMON} /></label>
          <label className="label">Pairing token<input className="field font-mono text-sm" type="password" value={token} autoComplete="off"
            onChange={(e) => setToken(e.target.value)} placeholder="Only for remote pods · used when you switch" /></label>
          {error && <p role="alert" className="text-xs text-bad">{error}</p>}
          <div className="flex items-center gap-2 pt-1">
            <button type="button" className="btn btn-ghost text-fg-3" onClick={() => { disconnect(); close(); }}>Disconnect</button>
            {origin !== DEFAULT_DAEMON && <button type="button" className="btn btn-ghost ml-auto" onClick={() => switchTo(DEFAULT_DAEMON)}>Local pod</button>}
            <button className={cx("btn btn-primary", origin === DEFAULT_DAEMON && "ml-auto")}>Switch & save</button>
          </div>
        </form>
      </section>
      <section className="flex flex-col gap-3 border-t border-line pt-4">
        <p className="section-title">Appearance</p>
        <Segmented label="Theme" value={theme} onChange={setTheme} options={[
          { value: "dark", label: <><Moon size={12} /> Dark</> },
          { value: "light", label: <><Sun size={12} /> Light</> },
          { value: "system", label: <><Monitor size={12} /> System</> },
        ]} />
      </section>
    </div>
  </Modal>;
}

export function AppShell() {
  const shell = useHelmStore(useShallow((state) => ({
    section: state.section, navigate: state.navigate, quiet: state.quiet, mode: state.mode, streamOnline: state.streamOnline,
    origin: state.origin, connect: state.connect, stop: state.stop, session: state.session, notices: state.notices,
    dismissNotice: state.dismissNotice, pods: state.pods,
    count: state.decisions.filter((decision) => decision.status === "pending").length,
  })));
  const { section, navigate, quiet, mode, streamOnline, origin, connect, stop, session, notices, dismissNotice, pods, count } = shell;
  const [theme, setTheme] = useState<ThemePref>(savedTheme);
  const [palette, setPalette] = useState(false);
  const [settings, setSettings] = useState(false);
  const [focus, setFocus] = useState(0);
  const [quietFocus, setQuietFocus] = useState(0);
  const [clock, setClock] = useState(() => new Date());
  const pod = pods.find((item) => item.baseUrl === origin) ?? pods.find((item) => item.isAnchor);
  let quietActive = false;
  try { quietActive = isQuietTime(quiet, clock); } catch { /* The Quiet Time settings can correct an invalid timezone. */ }

  useEffect(() => { connect(useHelmStore.getState().origin); return stop; }, [connect, stop]);
  useEffect(() => {
    const apply = () => {
      const resolved = resolveTheme(theme);
      document.documentElement.dataset.theme = resolved;
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", resolved === "dark" ? "#090a0d" : "#fafafb");
    };
    apply();
    try { localStorage.setItem("helm.theme", theme); } catch { /* storage may be disabled */ }
    if (theme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        if (useHelmStore.getState().mode === "live") setPalette((value) => !value);
        return;
      }
      const index = Number(key) - 1;
      if (index >= 0 && index < sections.length && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        useHelmStore.getState().navigate(sections[index]!.id);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);
  useEffect(() => {
    if (!notices.length) return;
    const timer = setTimeout(dismissNotice, 4800);
    return () => clearTimeout(timer);
  }, [notices, dismissNotice]);
  const newTask = useCallback(() => { navigate("board"); setFocus((value) => value + 1); }, [navigate]);

  const toast = notices.length > 0 && createPortal(
    <div role="status" className="fixed bottom-5 left-1/2 z-[100] flex max-w-[min(520px,calc(100vw-32px))] -translate-x-1/2 items-center gap-3 rounded-lg border border-line-2 bg-raised py-2 pr-2 pl-3.5 text-sm text-fg shadow-pop animate-pop-in">
      <span className="min-w-0 flex-1">{notices[0]}</span>
      <button className="icon-btn size-6" aria-label="Dismiss notification" onClick={dismissNotice}><X size={13} /></button>
    </div>,
    [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body,
  );

  if (mode !== "live") return <>
    <ConnectPodScreen />
    <WindowControls />
    {toast}
  </>;

  return <div className="grid h-full grid-cols-[228px_minmax(0,1fr)] bg-canvas" style={{ ["--wc-pad" as string]: platform === "desktop" ? "100px" : "0px" }}>
    <aside className="flex min-h-0 flex-col border-r border-line bg-rail">
      <div data-tauri-drag-region className={cx("flex h-[52px] shrink-0 items-center gap-2.5 pr-3", platform === "mac" ? "pl-[84px]" : "pl-4")}>
        <img src={logo} alt="" draggable={false} className="size-[22px] rounded-[6px] shadow-[0_0_0_1px_rgb(255_255_255/0.08)]" />
        <span data-tauri-drag-region className="text-[14px] font-semibold tracking-[-0.01em] text-fg">Helm</span>
        <button type="button" onClick={() => setSettings(true)} title={streamOnline ? `Live · ${origin}` : "Event stream reconnecting"}
          className="ml-auto flex h-6 items-center gap-1.5 rounded-md px-1.5 text-2xs text-fg-3 hover:bg-hover hover:text-fg-2">
          <Dot tone={streamOnline ? "ok" : "warn"} pulse={streamOnline} />{streamOnline ? "Live" : "Syncing"}
        </button>
      </div>
      <div className="px-2.5 pt-1 pb-3">
        <button type="button" onClick={() => setPalette(true)}
          className="flex h-8 w-full items-center gap-2 rounded-lg border border-line bg-field px-2.5 text-sm text-fg-3 transition-colors hover:border-line-2 hover:text-fg-2">
          <Search size={14} /><span className="flex-1 text-left">Search</span><Kbd>{mod}</Kbd><Kbd>K</Kbd>
        </button>
      </div>
      <nav aria-label="Workspace" className="flex flex-col gap-px px-2.5">
        {sections.map(({ id, label, icon }, index) => <NavItem key={id} icon={icon} label={label} active={section === id}
          count={id === "inbox" ? count : undefined} shortcut={`${mod}${index + 1}`} onClick={() => navigate(id)} />)}
      </nav>
      <div className="mt-auto" />
      <UpdatePill />
      <SyncProgressPill />
      <div className="flex flex-col gap-1 border-t border-line p-2.5">
        <button type="button" onClick={() => { navigate("inbox"); setQuietFocus((value) => value + 1); }}
          className="flex h-[30px] items-center gap-2.5 rounded-md px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
          <MoonStar size={15} strokeWidth={1.75} className="text-fg-3" /><span className="flex-1 text-left">Quiet Time</span>
          <span className={cx("pill", quietActive ? "pill-info" : "")}>{quietActive ? "On" : quiet.enabled ? `${String(quiet.startHour).padStart(2, "0")}–${String(quiet.endHour).padStart(2, "0")}` : "Off"}</span>
        </button>
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => setSettings(true)} title="Pod & appearance settings" aria-label="Pod and appearance settings"
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-hover">
            <span className="grid size-[26px] shrink-0 place-items-center rounded-md border border-line bg-surface"><Settings2 size={13} className="text-fg-2" /></span>
            <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium text-fg">{pod?.name ?? "helmd"}</span>
              <span className="block truncate font-mono text-2xs text-fg-3">{origin.replace(/^https?:\/\//, "")}</span></span>
          </button>
          <button type="button" aria-label="Toggle theme" title="Toggle theme"
            onClick={() => setTheme(resolveTheme(theme) === "dark" ? "light" : "dark")}
            className="icon-btn">{resolveTheme(theme) === "dark" ? <Sun size={14} /> : <Moon size={14} />}</button>
        </div>
      </div>
    </aside>
    <main className="relative flex min-h-0 min-w-0 flex-col" key={session}>
      <Suspense fallback={<div className="grid flex-1 place-items-center"><Spinner /></div>}>
        {section === "board" ? <BoardView addFocus={focus} /> : section === "inbox" ? <InboxView quietFocus={quietFocus} /> : section === "agents" ? <AgentsView />
          : section === "memory" ? <MemoryView /> : <SystemView openSettings={() => setSettings(true)} />}
      </Suspense>
    </main>
    <WindowControls />
    {palette && <CommandPalette close={() => setPalette(false)} newTask={newTask} />}
    {settings && <SettingsDialog close={() => setSettings(false)} theme={theme} setTheme={setTheme} />}
    {toast}
  </div>;
}
