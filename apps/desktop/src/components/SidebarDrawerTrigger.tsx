import { useMemo } from "react";
import { ChevronDown, PanelLeft } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { resolvePlaceSlots } from "../lib/places";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { resolveSidebarWorkItems } from "../lib/work-sidebar";
import { useHelmStore } from "../store/useHelmStore";

const join = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

/**
 * Toolbar button shown at the far left of every view header whenever the persistent left sidebar is
 * hidden (user clicked `Hide sidebar` or narrow-viewport auto-hide for Ask Helm).
 * Never renders inside pop-out windows.
 */
export function SidebarDrawerTrigger({ className }: { className?: string } = {}) {
  const collapsed = useSidebarPrefs((s) => s.collapsed);
  const {
    popoutTarget, autoHidden, drawerOpen, toggleDrawer,
    browserTabs, webApps, threads, openChatTabs, threadId, chatDraft, runs, secretRequests, attachedChats,
    pinnedPlaces, projects, sidebarOrder, sidebarWorkOrder, splitGroups,
  } = useHelmStore(useShallow((s) => ({
    popoutTarget: s.popoutTarget,
    autoHidden: s.sidebarAutoHiddenForAsk,
    drawerOpen: s.sidebarDrawerOpen,
    toggleDrawer: s.toggleSidebarDrawer,
    browserTabs: s.browserTabs,
    webApps: s.webApps,
    threads: s.threads,
    openChatTabs: s.openChatTabs,
    threadId: s.threadId,
    chatDraft: s.chatDraft,
    runs: s.runs,
    secretRequests: s.secretRequests,
    attachedChats: s.attachedChats,
    pinnedPlaces: s.pinnedPlaces,
    projects: s.projects,
    sidebarOrder: s.sidebarOrder,
    sidebarWorkOrder: s.sidebarWorkOrder,
    splitGroups: s.splitGroups,
  })));

  const sidebarHidden = collapsed || autoHidden;
  const { count, hasUnread } = useMemo(() => {
    if (!sidebarHidden || popoutTarget) return { count: 0, hasUnread: false };
    const slots = resolvePlaceSlots(pinnedPlaces, webApps, projects, sidebarOrder, threads);
    const pinnedProjectIds = new Set(slots.flatMap((k) => (k?.startsWith("project:") ? [k.slice(8)] : [])));
    const pinnedChatIds = new Set(slots.flatMap((k) => (k?.startsWith("chat:") ? [k.slice(5)] : [])));
    const { items, hasUnread } = resolveSidebarWorkItems({
      browserTabs, webApps, threads, openChatTabs, threadId, chatDraft, runs, secretRequests, attachedChats, splitGroups, sidebarWorkOrder, pinnedProjectIds, pinnedChatIds,
    });
    return { count: items.length, hasUnread };
  }, [sidebarHidden, popoutTarget, pinnedPlaces, webApps, projects, sidebarOrder, sidebarWorkOrder, splitGroups, browserTabs, threads, openChatTabs, threadId, chatDraft, runs, secretRequests, attachedChats]);

  if (popoutTarget || !sidebarHidden) return null;

  return <button
    type="button"
    data-no-drag
    data-tabs-chats-trigger
    aria-expanded={drawerOpen}
    aria-haspopup="dialog"
    title="Show Tabs & chats"
    onClick={toggleDrawer}
    className={join(
      "no-drag inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-[6px] border px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
      drawerOpen
        ? "border-[color-mix(in_srgb,var(--c-info)_50%,transparent)] bg-active text-fg"
        : "border-line-2 bg-surface text-fg-2 hover:bg-hover hover:text-fg",
      className,
    )}
  >
    <PanelLeft size={13} className={drawerOpen ? "text-info" : "text-fg-3"} />
    <span>Tabs &amp; chats</span>
    {count > 0 && <span className="tnum font-mono text-[11px] text-fg-3">{count}</span>}
    {hasUnread && <span className="size-1.5 rounded-full bg-info" role="img" aria-label="Unread" />}
    <ChevronDown size={11} className={join("text-fg-3 transition-transform duration-150", drawerOpen && "rotate-180")} />
  </button>;
}
