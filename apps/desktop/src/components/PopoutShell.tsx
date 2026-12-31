import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { useBrowserTab } from "../lib/browser-tab";
import { useAutocorrectPreference } from "../lib/input-prefs";
import { useDeveloperModeEffect } from "../lib/dev-mode";
import { activePodName } from "../lib/pod-config";
import type { PopoutTarget } from "../lib/popout";
import { isEditing } from "../lib/presentation";
import { useThemeEffect } from "../lib/theme";
import { useHelmStore } from "../store/useHelmStore";
import { ConnectPodScreen } from "./ConnectPodScreen";
import { ProjectModal } from "./ProjectPicker";
import { BoardView } from "../views/BoardView";
import { Spinner, Toast } from "./ui";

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
  const { mode, start, stop, notices, dismissNotice, newChat } = useHelmStore(useShallow((state) => ({
    mode: state.mode, start: state.start, stop: state.stop, notices: state.notices, dismissNotice: state.dismissNotice,
    // Its field is there before helmd answers. A page that has to sign in first asks for that instead.
    newChat: target.section === "agents" && state.chatDraft && state.issueCode !== "unauthorized" && state.issueCode !== "forbidden",
  })));
  const [boardFocus, setBoardFocus] = useState(0);
  const { section } = target;
  useBrowserTab(target);
  useThemeEffect();
  useDeveloperModeEffect();
  useAutocorrectPreference();
  useEffect(() => { void start(); return stop; }, [start, stop]);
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
    if (!notices.length) return;
    const timer = setTimeout(dismissNotice, 4800);
    return () => clearTimeout(timer);
  }, [notices, dismissNotice]);

  const toast = notices.length > 0 && typeof document !== "undefined" && createPortal(
    <Toast text={notices[0]!.text} onDismiss={dismissNotice} />, [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body);

  const Agents = early.Agents ?? AgentsView, Settings = early.Settings ?? SettingsView;
  const view = section === "board" ? <BoardView addFocus={boardFocus} />
    : section === "apps" ? <AppsView />
      : section === "agents" ? <Agents />
        : section === "clips" ? <ClipsView />
          : section === "memory" ? <MemoryView />
            : <Settings />;
  return <div className="flex h-full min-h-0 flex-col bg-canvas" data-popout-shell={target.key}>
    {mode === "live" || newChat
      ? <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <Suspense fallback={<div className="grid flex-1 place-items-center"><Spinner /></div>}>{view}</Suspense>
      </main>
      : <Connecting target={target} />}
    <ProjectModal />
    {toast}
  </div>;
}
