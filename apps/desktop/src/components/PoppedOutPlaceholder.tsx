import { AppWindow, Blocks, Brain, Globe, Inbox, LayoutGrid, MessageSquare, Settings2, Video, type LucideIcon } from "lucide-react";
import { popoutLabel, type PopoutSectionId, type PopoutTarget } from "../lib/popout";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { EmptyState } from "./ui";

/** Sidebar / title-bar icon of each poppable section. */
export const POPOUT_SECTION_ICONS: Record<PopoutSectionId, LucideIcon> = {
  browser: Globe, board: LayoutGrid, inbox: Inbox, macros: Blocks, agents: MessageSquare, clips: Video, memory: Brain, settings: Settings2,
};

export const popoutTargetIcon = (target: PopoutTarget): LucideIcon =>
  target.kind === "section" ? POPOUT_SECTION_ICONS[target.section] : AppWindow;

/**
 * What the main window shows in place of a Web App / section that lives in its own pop-out window:
 * bring that window to the front, or dock the target back into the main window.
 */
export function PoppedOutPlaceholder({ target, icon }: { target: PopoutTarget; icon?: LucideIcon }) {
  const label = useHelmStore((state) => popoutLabel(target, state.webApps));
  const popOutTarget = useHelmStore((state) => state.popOutTarget);
  const dockTarget = useHelmStore((state) => state.dockTarget);
  const fail = (error: unknown) => useHelmStore.getState().notify(errorText(error));
  return <div className="grid min-h-0 flex-1 place-items-center px-6" data-popped-out={target.key}
    data-webapp-popped-out={target.kind === "app" ? target.appId : undefined}>
    <EmptyState icon={icon ?? popoutTargetIcon(target)} title={`${label} is open in a separate window`} action={<div className="flex items-center gap-2">
      <button type="button" className="btn btn-primary" onClick={() => void popOutTarget(target.key).catch(fail)}>Focus window</button>
      <button type="button" className="btn" onClick={() => void dockTarget(target.key).catch(fail)}>Dock back into Helm</button>
    </div>}>
      {`Closing the pop-out window automatically brings ${label} back here without losing your session.`}
    </EmptyState>
  </div>;
}
