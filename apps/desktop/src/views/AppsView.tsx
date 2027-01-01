import { useState, type ReactNode } from "react";
import { Blocks } from "lucide-react";
import type { AutomationKind } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { Segmented, ViewHeader } from "../components/ui";
import type { HubAutomationsApi, TriggersApi } from "../lib/helm-client";
import { useHelmStore, type AppsMode } from "../store/useHelmStore";
import { AutomationsWorkspace, type AutomationsViewInitial } from "./AutomationsView";
import { SchedulesWorkspace, type SchedulesViewInitial } from "./SchedulesView";
import { StudioWorkspace } from "./studio/StudioWorkspace";

/** The parts of the Apps section, in switcher order. Apps (built in Studio) is the default. */
export const APPS_MODES = [
  { value: "apps", label: "Apps" },
  { value: "scripted", label: "Scripted" },
  { value: "automations", label: "Automations" },
  { value: "schedules", label: "Schedules" },
] as const satisfies readonly { value: AppsMode; label: string }[];

/** The automation kind each non-Studio, non-Schedules part lists. */
export const appsModeKind = (mode: "scripted" | "automations"): AutomationKind => mode === "scripted" ? "ui" : "headless";

/**
 * The Apps section (nav id `automations`, ⌘4). A quiet frame with one switcher: Apps built in Studio (the
 * default), existing scripted UI apps (structured and sandbox), headless Automations, and Schedules. While Studio
 * reports focus mode (one App open full-bleed), the frame hides its header so Studio owns the chrome.
 */
export function AppsView({ initialMode, automationsInitial, schedulesInitial, api, schedulesApi }: {
  /** Test / embedding override; otherwise the store's `appsMode` is used. */
  initialMode?: AppsMode;
  automationsInitial?: AutomationsViewInitial;
  schedulesInitial?: SchedulesViewInitial;
  api?: HubAutomationsApi;
  schedulesApi?: TriggersApi;
}) {
  const { storeMode, setAppsMode } = useHelmStore(useShallow((state) => ({ storeMode: state.appsMode, setAppsMode: state.setAppsMode })));
  const [localMode, setLocalMode] = useState<AppsMode | undefined>(initialMode);
  const mode = localMode ?? storeMode;
  const [studioFocused, setStudioFocused] = useState(false);
  const focused = studioFocused && mode === "apps";

  const select = (next: AppsMode) => {
    if (next === mode) return;
    setLocalMode(undefined);
    setAppsMode(next);
  };

  return <AppsFrame mode={mode} focused={focused} onSelect={select}>
    {mode === "apps" ? <StudioWorkspace onFocusModeChange={setStudioFocused} />
      : mode === "schedules" ? <SchedulesWorkspace initial={schedulesInitial} api={schedulesApi} />
      : <AutomationsWorkspace key={mode} kind={appsModeKind(mode)} initial={automationsInitial} api={api} />}
  </AppsFrame>;
}

/** Header + switcher around the active part. `focused` (Studio has one App open) hides the chrome. */
export function AppsFrame({ mode, focused, onSelect, children }: {
  mode: AppsMode; focused: boolean; onSelect: (mode: AppsMode) => void; children: ReactNode;
}) {
  return <div className="flex min-h-0 flex-1 flex-col" data-apps-mode={mode} data-apps-focused={focused || undefined}>
    {!focused && <ViewHeader title="Apps" icon={Blocks}>
      <Segmented label="Apps section" value={mode} onChange={onSelect} options={APPS_MODES.map(({ value, label }) => ({ value, label }))} />
    </ViewHeader>}
    {children}
  </div>;
}
