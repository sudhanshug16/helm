import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import {
  ChevronRight, Command, Database, ExternalLink, Inbox, LayoutGrid, Minus, Moon, Orbit, Search, Settings2,
  Square, Sun, X,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isQuietTime } from "@helm/protocol";
import { useHelmStore, type Section } from "../store/useHelmStore";
import { BoardView } from "../views/BoardView";

import { CommandPalette } from "./CommandPalette";
import { useAction } from "./ui";
import mark from "../../src-tauri/icons/128x128.png";

const AgentsView = lazy(() => import("../views/AgentsView").then((module) => ({ default: module.AgentsView })));
const InboxView = lazy(() => import("../views/InboxView").then((module) => ({ default: module.InboxView })));
const MemoryView = lazy(() => import("../views/MemoryView").then((module) => ({ default: module.MemoryView })));
const SystemView = lazy(() => import("../views/SystemView").then((module) => ({ default: module.SystemView })));
const ConnectionDialog = lazy(() => import("../views/SystemView").then((module) => ({ default: module.ConnectionDialog })));

const sections = [
  { id: "board", label: "Board", icon: LayoutGrid },
  { id: "inbox", label: "Inbox", icon: Inbox },
  { id: "agents", label: "Agents", icon: Orbit },
  { id: "memory", label: "Memory", icon: Database },
  { id: "system", label: "System", icon: Settings2 },
] as const satisfies readonly { id: Section; label: string; icon: typeof Orbit }[];

function savedTheme() {
  try { return localStorage.getItem("helm.theme") === "light" ? "light" : "dark"; } catch { return "dark"; }
}

function WindowControls() {
  const action = useAction();
  if (!isTauri()) return null;
  return <div className="window-controls">
    <button className="icon-btn" title="Minimize" aria-label="Minimize window" onClick={() => void action.run(() => getCurrentWindow().minimize())}><Minus size={15} /></button>
    <button className="icon-btn" title="Maximize or restore" aria-label="Maximize or restore window" onClick={() => void action.run(() => getCurrentWindow().toggleMaximize())}><Square size={13} /></button>
    <button className="icon-btn window-close" title="Close window" aria-label="Close window" onClick={() => void action.run(() => getCurrentWindow().close())}><X size={16} /></button>
  </div>;
}

export function AppShell() {
  const shell = useHelmStore(useShallow((state) => ({
    section: state.section, navigate: state.navigate, quiet: state.quiet, mode: state.mode, streamOnline: state.streamOnline,
    origin: state.origin, connect: state.connect, stop: state.stop, session: state.session, notices: state.notices,
    dismissNotice: state.dismissNotice, pods: state.pods,
    count: state.decisions.filter((decision) => decision.status === "pending").length,
  })));
  const { section, navigate, quiet, mode, streamOnline, origin, connect, stop, session, notices, dismissNotice, pods, count } = shell;
  const [theme, setTheme] = useState<"light" | "dark">(savedTheme);
  const [palette, setPalette] = useState(false);
  const [connection, setConnection] = useState(false);
  const [focus, setFocus] = useState(0);
  const [quietFocus, setQuietFocus] = useState(0);
  const [clock, setClock] = useState(() => new Date());
  const local = pods.find((pod) => pod.baseUrl === origin) ?? pods.find((pod) => pod.isAnchor);
  let quietActive = false;
  try { quietActive = isQuietTime(quiet, clock); } catch { /* The settings panel can correct an invalid timezone. */ }

  useEffect(() => { connect(useHelmStore.getState().origin); return stop; }, [connect, stop]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#14151a" : "#f7f7fa");
    try { localStorage.setItem("helm.theme", theme); } catch { /* storage may be disabled */ }
  }, [theme]);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      setPalette((value) => !value);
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

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand" data-tauri-drag-region><img src={mark} alt="" /><strong data-tauri-drag-region>Helm</strong></div>
      <div className="side-main">
        <button className="search-trigger" onClick={() => setPalette(true)}><Search size={15} /><span>Search</span><kbd><Command size={11} /> K</kbd></button>
        <nav aria-label="Workspace">
          {sections.map(({ id, label, icon: Icon }) => <button key={id} type="button" data-active={section === id} aria-current={section === id ? "page" : undefined}
            title={label} aria-label={label} onClick={() => { setQuietFocus(0); navigate(id); }}><Icon size={17} strokeWidth={1.7} /> <span>{label}</span>{id === "inbox" && count > 0 && <span className="nav-count">{count}</span>}</button>)}
        </nav>
      </div>
      <div className="side-bottom">
        <button className="side-setting" onClick={() => {
          navigate("inbox");
          setQuietFocus((value) => value + 1);
        }}><Moon size={16} /><span>Quiet Time</span><i className={quietActive ? "connection-dot violet" : "connection-dot"} title={quietActive ? "Active" : quiet.enabled ? "Scheduled" : "Off"} /></button>
        <button className="side-setting" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
          {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />} <span>{theme === "dark" ? "Light theme" : "Dark theme"}</span></button>
        <button className="pod-badge" data-mode={mode} onClick={() => setConnection(true)}>
          <i className={`connection-dot ${mode === "demo" ? "amber" : streamOnline ? "green" : ""}`} />
          <span><strong>{mode === "demo" ? "Demo" : mode === "connecting" ? "Connecting" : local?.name ?? "helmd"}</strong>
            <small>{mode === "demo" ? "Reconnect to helmd" : mode === "connecting" ? "Checking daemon" : streamOnline ? "Pod connected" : "Stream reconnecting"}</small></span>
          <ExternalLink size={13} />
        </button>
      </div>
    </aside>
    <div className="app-main">
      <header className="titlebar" data-tauri-drag-region>
        <div className="titlebar-crumb" data-tauri-drag-region><span data-tauri-drag-region>Workspace</span><ChevronRight size={14} />
          <strong data-tauri-drag-region>{sections.find((item) => item.id === section)?.label}</strong></div>
        <div className="titlebar-end"><span className="titlebar-indicator"><i className={`connection-dot ${mode === "demo" ? "amber" : streamOnline ? "green" : ""}`} />
          {mode === "demo" ? "Demo workspace" : mode === "connecting" ? "Connecting" : streamOnline ? "Live workspace" : "Reconnecting stream"}</span><WindowControls /></div>
      </header>
      <div className="view" key={session}>
        <Suspense fallback={<div className="pad muted">Loading workspace…</div>}>
          {section === "board" ? <BoardView addFocus={focus} /> : section === "inbox" ? <InboxView quietFocus={quietFocus} /> : section === "agents" ? <AgentsView />
            : section === "memory" ? <MemoryView /> : <SystemView openConnection={() => setConnection(true)} />}
        </Suspense>
      </div>
    </div>
    {palette && <CommandPalette close={() => setPalette(false)} newTask={newTask} />}
    {connection && <Suspense fallback={null}><ConnectionDialog close={() => setConnection(false)} /></Suspense>}
    {notices.length > 0 && createPortal(
      <div className="toast" role="status"><span>{notices[0]}</span><button className="icon-btn" aria-label="Dismiss notification" onClick={dismissNotice}><X size={16} /></button></div>,
      [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body,
    )}
  </div>;
}
