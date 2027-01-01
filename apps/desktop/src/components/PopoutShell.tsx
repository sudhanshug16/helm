import { lazy, Suspense, useCallback, useEffect, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { RotateCw, WifiOff } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useBrowserTab } from "../lib/browser-tab";
import { setStandaloneNavigator, useHostShell } from "../lib/browser-tab-flag";
import { useAutocorrectPreference } from "../lib/input-prefs";
import { useDeveloperModeEffect } from "../lib/dev-mode";
import { placeHash, placeSection, type HelmPlace } from "../lib/places-url";
import { activePodName } from "../lib/pod-config";
import { parsePopoutKey, popoutTargetFromSearch, type PopoutTarget } from "../lib/popout";
import { isEditing } from "../lib/presentation";
import { useThemeEffect } from "../lib/theme";
import { useHelmStore, type SettingsTab } from "../store/useHelmStore";
import { BrowserNavBar } from "./BrowserNavBar";
import { ConnectPodScreen } from "./ConnectPodScreen";
import { ProjectModal } from "./ProjectPicker";
import { QuickSearchModal } from "./QuickSearchModal";
import { BoardView } from "../views/BoardView";
import { Spinner, Toast } from "./ui";
import type { MessageId, TaskId, ThreadId } from "@helm/protocol";

const AppsView = lazy(() => import("../views/AppsView").then((module) => ({ default: module.AppsView })));
const AgentsView = lazy(() => import("../views/AgentsView").then((module) => ({ default: module.AgentsView })));
const ClipsView = lazy(() => import("../views/ClipsView").then((module) => ({ default: module.ClipsView })));
const MemoryView = lazy(() => import("../views/MemoryView").then((module) => ({ default: module.MemoryView })));
const SettingsView = lazy(() => import("../views/SettingsView").then((module) => ({ default: module.SettingsView })));

/**
 * A page loads its section before the first render: showing a spinner first makes React hold the section back
 * for another 300 ms.
 */
const early: { Agents?: ComponentType; Settings?: ComponentType } = {};
export async function loadSection(target: PopoutTarget): Promise<void> {
  if (target.section === "agents") early.Agents = (await import("../views/AgentsView")).AgentsView;
  else if (target.section === "settings") early.Settings = (await import("../views/SettingsView")).SettingsView;
}

/** Delay before showing the quiet offline strip on a live page so brief blips never flash. */
export const OFFLINE_BANNER_DELAY_MS = 3_000;

function Connecting({ target }: { target: PopoutTarget }) {
  const { mode, podName } = useHelmStore(useShallow((state) => ({ mode: state.mode, podName: activePodName(state) })));
  if (mode === "offline") return <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto"><ConnectPodScreen /></div>;
  return <div className="grid min-h-0 flex-1 place-items-center" data-popout-connecting={target.key}>
    {/* It connects in a blink; the words would only flash. */}
    <div className="flex animate-late items-center gap-2 text-sm text-fg-3"><Spinner /> Connecting to {podName}…</div>
  </div>;
}

/** One of Helm's pages in a browser tab (`?popout=section:<name>&bare=1`, see `lib/browser-tab.ts`). */
export function PopoutShell({ target }: { target: PopoutTarget }) {
  const [activeTarget, setActiveTarget] = useState<PopoutTarget>(target);
  useEffect(() => { setActiveTarget(target); }, [target.key]);

  const { mode, streamDisconnected, start, stop, retryNow, notices, dismissNotice, newChat } = useHelmStore(useShallow((state) => ({
    mode: state.mode,
    streamDisconnected: state.streamDisconnected,
    start: state.start,
    stop: state.stop,
    retryNow: state.retryNow,
    notices: state.notices,
    dismissNotice: state.dismissNotice,
    // Its field is there before helmd answers. A page that has to sign in first asks for that instead.
    newChat: activeTarget.section === "agents" && state.chatDraft && state.issueCode !== "unauthorized" && state.issueCode !== "forbidden",
  })));
  const [boardFocus, setBoardFocus] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [toastDetailsOpen, setToastDetailsOpen] = useState(false);
  const [showOfflineLine, setShowOfflineLine] = useState(false);
  const host = useHostShell();
  const standaloneBrowser = host === "browser";
  const { section } = activeTarget;

  useBrowserTab(activeTarget);
  useThemeEffect();
  useDeveloperModeEffect();
  useAutocorrectPreference();
  useEffect(() => { void start(); return stop; }, [start, stop]);

  // Quiet offline strip after 3 seconds when a live page loses its connection.
  useEffect(() => {
    if (mode !== "live" || !streamDisconnected) {
      setShowOfflineLine(false);
      return;
    }
    const timer = setTimeout(() => setShowOfflineLine(true), OFFLINE_BANNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [mode, streamDisconnected]);

  // Navigate cleanly inside the same browser tab when outside Ardia.
  const navigatePlace = useCallback((place: HelmPlace) => {
    const nextSection = placeSection(place);
    const nextTarget = parsePopoutKey(`section:${nextSection}`);
    if (!nextTarget) return;
    const hash = placeHash(place);
    const nextUrl = `${window.location.pathname}?popout=section:${nextSection}&bare=1${hash ? `#${hash}` : ""}`;
    window.history.pushState(null, "", nextUrl);
    setActiveTarget(nextTarget);
    const state = useHelmStore.getState();
    useHelmStore.setState({ section: nextSection, popoutTarget: nextTarget });
    if (place.place === "new-chat") {
      state.setChatHistoryOpen(false);
      state.startNewChat();
    } else if (place.place === "chats") {
      state.setChatHistoryOpen(true);
    } else if (place.place === "chat") {
      state.setChatHistoryOpen(false);
      state.openThread(place.id as ThreadId, place.messageId as MessageId | undefined, { forceStandalone: true });
    } else if (place.place === "board") {
      useHelmStore.setState({ taskId: place.id as TaskId | undefined, section: "board" });
    } else if (place.place === "apps") {
      if (place.id || state.viewDetail) state.openStudioApp(place.id ?? "", place.pageId);
      else state.setAppsMode("apps");
    } else if (place.place === "schedules") {
      state.setAppsMode("schedules");
    } else if (place.place === "scripted" || place.place === "automations") {
      if (place.id) state.openAutomation(place.id, place.place === "scripted" ? "ui" : "headless");
      else useHelmStore.setState({ section: "settings", settingsTab: "automations" });
    } else if (place.place === "clips") {
      if (place.id || state.viewDetail) state.openClip(place.id ?? "");
    } else if (place.place === "memory") {
      if (place.id) state.openMatter(place.id);
    } else if (place.place === "settings") {
      useHelmStore.setState({
        section: "settings",
        settingsTab: (place.tab ?? "general") as SettingsTab,
        ...(place.join ? { hubJoinLink: place.join } : {}),
      });
    }
  }, []);

  useEffect(() => {
    if (!standaloneBrowser) {
      setStandaloneNavigator(undefined);
      return;
    }
    setStandaloneNavigator(navigatePlace);
    return () => setStandaloneNavigator(undefined);
  }, [standaloneBrowser, navigatePlace]);

  // Browser back/forward between sections in standalone browser mode.
  useEffect(() => {
    const onPopState = () => {
      const fromUrl = popoutTargetFromSearch(window.location.search);
      if (fromUrl && fromUrl.key !== activeTarget.key) {
        setActiveTarget(fromUrl);
        useHelmStore.setState({ section: fromUrl.section, popoutTarget: fromUrl });
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [activeTarget.key]);

  // Global Cmd/Ctrl+K search in standalone browser mode (and anywhere else when not editing).
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (!standaloneBrowser && isEditing(event.target)) return;
        if (event.defaultPrevented) return;
        event.preventDefault();
        setSearchOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [standaloneBrowser]);

  useEffect(() => {
    if (section !== "board") return;
    // `C` focuses the quick add (unless typing or a dialog is open).
    const keydown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "c"
        && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.repeat
        && !isEditing(event.target) && !document.querySelector("dialog[open]") && useHelmStore.getState().mode === "live") {
        event.preventDefault();
        setBoardFocus((value) => value + 1);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [section]);
  useEffect(() => {
    if (!notices.length || toastDetailsOpen) return;
    const timer = setTimeout(dismissNotice, 4800);
    return () => clearTimeout(timer);
  }, [notices, dismissNotice, toastDetailsOpen]);

  const toast = notices.length > 0 && typeof document !== "undefined" && createPortal(
    <Toast text={notices[0]!.text} details={notices[0]!.details} belowNav={standaloneBrowser} onDismiss={dismissNotice} onDetailsChange={setToastDetailsOpen} />,
    [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body);

  const Agents = early.Agents ?? AgentsView, Settings = early.Settings ?? SettingsView;
  const view = section === "board" ? <BoardView addFocus={boardFocus} />
    : section === "apps" ? <AppsView />
      : section === "agents" ? <Agents />
        : section === "clips" ? <ClipsView />
          : section === "memory" ? <MemoryView />
            : <Settings />;
  return <div className="flex h-full min-h-0 flex-col bg-canvas" data-popout-shell={activeTarget.key}>
    {standaloneBrowser && (
      <BrowserNavBar
        activeSection={section}
        onNavigate={navigatePlace}
        onOpenSearch={() => setSearchOpen(true)}
      />
    )}
    {showOfflineLine && (
      <div
        role="status"
        aria-live="polite"
        data-offline-banner
        className="flex shrink-0 items-center justify-center gap-2 border-b border-warn/25 bg-warn-soft px-4 py-1.5 text-xs text-fg-2"
      >
        <WifiOff size={13} className="shrink-0 text-warn" />
        <span>Helm isn’t answering on this computer. Trying again…</span>
        <button type="button" className="btn btn-ghost h-6 px-2 text-xs text-fg" onClick={retryNow}>
          <RotateCw size={11} /> Try now
        </button>
      </div>
    )}
    {mode === "live" || newChat
      ? <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <Suspense fallback={<div className="grid flex-1 place-items-center"><Spinner /></div>}>{view}</Suspense>
      </main>
      : <Connecting target={activeTarget} />}
    {searchOpen && (
      <QuickSearchModal
        onSelect={navigatePlace}
        onClose={() => setSearchOpen(false)}
      />
    )}
    <ProjectModal />
    {toast}
  </div>;
}
