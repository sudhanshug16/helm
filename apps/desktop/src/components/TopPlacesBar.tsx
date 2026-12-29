import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  AppWindow, Blocks, ChevronDown, Columns2, Download, ExternalLink, Globe, LayoutGrid, MessageSquare, MoonStar, Pin, Plus, RefreshCw, Search, Server, Settings2, SquareKanban, Video, X,
} from "lucide-react";
import { isCanonicalProjectThread, isQuietTime, isTerminalRunStatus, isUpdateActive, type Project, type Thread, type ThreadId, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { anyTaskWaiting, isWaiting, threadWaiting } from "../lib/attention";
import { sortTabs, sortWebApps, urlHost } from "../lib/browser";
import { desktopPlatform } from "../lib/desktop-bridge";
import { canUpdateClient } from "../lib/desktop-updates";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { activePodName } from "../lib/pod-config";
import {
  activePlaceKeyOf, NUMBERED_PLACE_SLOTS, resolvePlaceSlots, slotIndexOfPlace, visiblePlaceBarSlots,
  type BuiltinPlaceId, type PlaceKey,
} from "../lib/places";
import { popoutKeyForApp, popoutKeyForSection, type PopoutKey } from "../lib/popout";
import { chatLabel, earliestOwnerMessage, isListedChat } from "../lib/chat-list";
import { useContextMenu } from "./ContextMenu";
import { activeProjects, activeSyncs, etaText, modKey as defaultModKey, syncPillText } from "../lib/presentation";
import { attachedKeyForApp } from "../lib/attached-chats";
import { findSplitForKey } from "../lib/split-tabs";
import { DRAG_THRESHOLD_PX, findHorizontalInsertIndex, LONG_PRESS_MS, type HorizontalSlotRect } from "../lib/pointer-reorder";
import { collectWaitingTargets, resolveSidebarWorkItems } from "../lib/work-sidebar";
import { formatBadgeCount } from "../lib/web-app-routing";
import { canPopOut, errorText, partNames, shownElsewhere, useHelmStore, type HelmState } from "../store/useHelmStore";
import { ProjectDot } from "./ProjectPicker";
import { WebAppIcon } from "./WebAppIcon";
import { cx, Dot, Spinner } from "./ui";

const isMacKeys = () => {
  const p = desktopPlatform();
  return p === "mac" || (p === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
};

/** `⌘3` for the third slot; empty for places past the numbered slots. */
export function formatSlotKeycap(slot: number, mac = isMacKeys()): string {
  if (slot >= NUMBERED_PLACE_SLOTS) return "";
  return mac ? `⌘${slot + 1}` : `Ctrl+${slot + 1}`;
}

const slotSuffix = (slot: number, mac: boolean) => (formatSlotKeycap(slot, mac) ? ` (${formatSlotKeycap(slot, mac)})` : "");

export interface ResolvedPlaceMeta {
  key: PlaceKey;
  label: string;
  group: "helm" | "webapp" | "project" | "chat";
  icon: ReactNode;
  badgeCount?: number;
  hasDot?: boolean;
  waiting?: boolean;
  hasAttachedChat?: boolean;
  hasSplit?: boolean;
  popoutKey?: PopoutKey;
  poppedOut?: boolean;
  webApp?: WebApp;
  project?: Project;
  thread?: Thread;
  builtinId?: BuiltinPlaceId;
  shortcutHint?: string;
}

export function resolvePlaceMeta(
  key: PlaceKey,
  state: Pick<HelmState, "webApps" | "projects" | "threads" | "appBadges" | "appUnread" | "secretRequests" | "tasks" | "attachedChats" | "popoutTarget" | "poppedOutTargets" | "poppedOutApps"> & Partial<Pick<HelmState, "splitGroups" | "messages" | "runs">>,
  mac = isMacKeys(),
): ResolvedPlaceMeta | undefined {
  if (key.startsWith("app:")) {
    const id = key.slice(4);
    const app = state.webApps.find((item) => item.id === id);
    if (!app) return undefined;
    const badge = state.appBadges[app.id];
    const count = Math.max(badge?.count ?? 0, state.appUnread[app.id] ?? 0);
    const hasDot = Boolean(badge?.hasDot) && count === 0;
    const attached = state.attachedChats[attachedKeyForApp(app.id)];
    const hasSplit = Boolean(state.splitGroups && findSplitForKey(state.splitGroups, `app:${app.id}`));
    const popoutKey = popoutKeyForApp(app.id);
    return {
      key,
      label: app.name,
      group: "webapp",
      icon: <WebAppIcon app={app} size={14} />,
      badgeCount: count > 0 ? count : undefined,
      hasDot,
      hasAttachedChat: !!attached,
      hasSplit,
      popoutKey,
      poppedOut: shownElsewhere(state, popoutKey),
      webApp: app,
    };
  }
  if (key.startsWith("project:")) {
    const id = key.slice(8);
    const project = activeProjects(state.projects).find((item) => item.id === id);
    if (!project) return undefined;
    return {
      key,
      label: project.name,
      group: "project",
      icon: <ProjectDot color={project.color} size={8} />,
      hasDot: state.threads.some((thread) => thread.unreadCount > 0 && isListedChat(thread) && thread.projectId === id && isCanonicalProjectThread(thread)),
      project,
    };
  }
  if (key.startsWith("chat:")) {
    const id = key.slice(5) as ThreadId;
    const thread = state.threads.find((item) => item.id === id);
    if (!thread || thread.status === "archived") return undefined;
    const firstMsg = earliestOwnerMessage(state.messages?.[thread.id]);
    const linkedTask = thread.taskId ? state.tasks.find((task) => task.id === thread.taskId) : undefined;
    const { title } = chatLabel(thread, firstMsg, linkedTask);
    const running = Boolean(state.runs?.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)));
    const waiting = isWaiting(threadWaiting({ secretRequests: state.secretRequests }, thread));
    const hasSplit = Boolean(state.splitGroups && findSplitForKey(state.splitGroups, `chat:${thread.id}`));
    const Icon = thread.taskId ? SquareKanban : MessageSquare;
    return {
      key,
      label: title,
      group: "chat",
      icon: running
        ? <Spinner size={12} />
        : <Icon size={13} strokeWidth={1.75} className="shrink-0 text-fg-2" />,
      hasDot: thread.unreadCount > 0,
      waiting,
      hasSplit,
      thread,
    };
  }
  if (key === "section:board") {
    const popoutKey = popoutKeyForSection("board");
    return {
      key,
      label: "Work",
      group: "helm",
      icon: <LayoutGrid size={14} strokeWidth={1.75} className="shrink-0 text-fg-2" />,
      waiting: anyTaskWaiting(state, state.tasks),
      popoutKey,
      poppedOut: shownElsewhere(state, popoutKey),
      builtinId: "board",
    };
  }
  if (key === "section:apps") {
    const popoutKey = popoutKeyForSection("apps");
    return {
      key,
      label: "Apps",
      group: "helm",
      icon: <Blocks size={14} strokeWidth={1.75} className="shrink-0 text-[#A78BFA]" />,
      popoutKey,
      poppedOut: shownElsewhere(state, popoutKey),
      builtinId: "apps",
    };
  }
  if (key === "section:clips") {
    const popoutKey = popoutKeyForSection("clips");
    return {
      key,
      label: "Clips",
      group: "helm",
      icon: <Video size={14} strokeWidth={1.75} className="shrink-0 text-fg-2" />,
      popoutKey,
      poppedOut: shownElsewhere(state, popoutKey),
      builtinId: "clips",
    };
  }
  if (key === "section:settings") {
    const popoutKey = popoutKeyForSection("settings");
    return {
      key,
      label: "Settings",
      group: "helm",
      icon: <Settings2 size={14} strokeWidth={1.75} className="shrink-0 text-fg-2" />,
      popoutKey,
      poppedOut: shownElsewhere(state, popoutKey),
      builtinId: "settings",
      shortcutHint: mac ? "⌘," : "Ctrl+,",
    };
  }
  return undefined;
}

/** Navigate to any `PlaceKey` cleanly (closes transient drawers). */
export function openPlaceKey(key: PlaceKey, state: HelmState = useHelmStore.getState()): void {
  state.closeAllPlaces();
  state.setSidebarDrawerOpen(false);
  state.setChatHistoryOpen(false);
  if (key.startsWith("app:")) {
    state.openWebApp(key.slice(4));
    return;
  }
  if (key.startsWith("project:")) {
    void state.openProjectChat(key.slice(8) as Project["id"]).catch((err) => state.notify(errorText(err)));
    return;
  }
  if (key.startsWith("chat:")) {
    state.openThread(key.slice(5) as ThreadId, undefined, { forceStandalone: true });
    return;
  }
  if (key === "section:board") { state.navigate("board"); return; }
  if (key === "section:apps") { state.openApps(); return; }
  if (key === "section:clips") { state.navigate("clips"); return; }
  if (key === "section:settings") { state.openSettings(); return; }
}

export function TopPlacesBar({
  showMacTrafficLights,
  onOpenPalette,
  onJumpWaiting,
}: {
  showMacTrafficLights: boolean;
  onOpenPalette: () => void;
  onJumpWaiting: () => void;
}) {
  const developerMode = useIsDeveloperMode();
  const state = useHelmStore(useShallow((s) => ({
    section: s.section,
    activeAppId: s.activeAppId,
    threadId: s.threadId,
    chatDraft: s.chatDraft,
    threads: s.threads,
    messages: s.messages,
    runs: s.runs,
    tasks: s.tasks,
    webApps: s.webApps,
    projects: s.projects,
    sidebarOrder: s.sidebarOrder,
    pinnedPlaces: s.pinnedPlaces,
    appBadges: s.appBadges,
    appUnread: s.appUnread,
    secretRequests: s.secretRequests,
    t3Watches: s.t3Watches,
    attachedChats: s.attachedChats,
    splitGroups: s.splitGroups,
    openAskSplitForTarget: s.openAskSplitForTarget,
    openSplitPicker: s.openSplitPicker,
    openInSplitView: s.openInSplitView,
    popoutTarget: s.popoutTarget,
    poppedOutTargets: s.poppedOutTargets,
    poppedOutApps: s.poppedOutApps,
    hasPopout: canPopOut(s),
    allPlacesOpen: s.allPlacesOpen,
    allPlacesTargetSlot: s.allPlacesTargetSlot,
    openAllPlaces: s.openAllPlaces,
    closeAllPlaces: s.closeAllPlaces,
    toggleAllPlaces: s.toggleAllPlaces,
    pinPlace: s.pinPlace,
    unpinPlace: s.unpinPlace,
    swapPlaces: s.swapPlaces,
    movePlace: s.movePlace,
    navModHeld: s.navModHeld,
    popOutTarget: s.popOutTarget,
    dockTarget: s.dockTarget,
    openWebAppModal: s.openWebAppModal,
    openProjectModal: s.openProjectModal,
    upsertWebApp: s.upsertWebApp,
    newWebAppTab: s.newWebAppTab,
    openSettings: s.openSettings,
    openUpdates: s.openUpdates,
    notify: s.notify,
    quiet: s.quiet,
    streamOnline: s.streamOnline,
    notLoaded: s.notLoaded,
    origin: s.origin,
    podName: activePodName(s),
    syncProgress: s.syncProgress,
    updateStatus: s.updateStatus,
    clientUpdating: s.clientUpdating,
  })));

  const mac = isMacKeys();
  const mod = mac ? "⌘" : defaultModKey;
  const resolvedSlots = useMemo(
    () => resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads),
    [state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads],
  );
  const barSlots = useMemo(() => visiblePlaceBarSlots(resolvedSlots), [resolvedSlots]);
  // The Dock badge counts every Web App, so one without a tile still needs a sign here.
  const hiddenAppUnread = state.webApps.some((app) => slotIndexOfPlace(resolvedSlots, `app:${app.id}`) === -1
    && Math.max(state.appBadges[app.id]?.count ?? 0, state.appUnread[app.id] ?? 0) > 0);
  const activeKey = useMemo(() => activePlaceKeyOf({
    section: state.section,
    activeAppId: state.activeAppId,
    threadId: state.threadId,
    chatDraft: state.chatDraft,
    threads: state.threads,
    pinnedSlots: resolvedSlots,
  }), [state.section, state.activeAppId, state.threadId, state.chatDraft, state.threads, resolvedSlots]);

  const stripRef = useRef<HTMLElement>(null);
  // With more places than fit, opening one that is scrolled away (by key, palette or link) brings it into view.
  useEffect(() => {
    if (activeKey) stripRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeKey]);

  const waitingSummary = useMemo(() => collectWaitingTargets({
    threads: state.threads,
    secretRequests: state.secretRequests,
    t3Watches: state.t3Watches,
    attachedChats: state.attachedChats,
    developerMode,
  }), [state.threads, state.secretRequests, state.t3Watches, state.attachedChats, developerMode]);

  let quietActive = false;
  try { quietActive = isQuietTime(state.quiet, new Date()); } catch { /* ignore invalid tz */ }

  const liveOnline = state.streamOnline && !state.notLoaded.length;
  const activeSyncList = activeSyncs(state.syncProgress);
  const syncing = activeSyncList.length > 0;
  const leadSync = activeSyncList[0];
  const syncExtra = activeSyncList.length - 1;
  const syncEta = leadSync ? etaText(leadSync.etaSec) : undefined;
  const syncSummary = leadSync
    ? `${syncPillText(leadSync)}${syncExtra > 0 ? ` · +${syncExtra} more` : ""}${syncEta ? ` · ${syncEta}` : ""}`
    : undefined;
  const updateBusy = Boolean(state.clientUpdating) || Boolean(state.updateStatus?.pods.some((p) => isUpdateActive(p.phase)));
  const updateAvailable = Boolean(state.updateStatus && (
    state.updateStatus.pods.some((p) => p.updateAvailable)
    || state.updateStatus.clients.some((c) => canUpdateClient(state.updateStatus!, c))
  ));

  interface PlacePointerDrag {
    fromSlot: number;
    key: PlaceKey;
    insertIndex: number;
    dragWidth: number;
    dx: number;
  }

  const [pointerDrag, setPointerDrag] = useState<PlacePointerDrag | null>(null);
  const placeMenu = useContextMenu("place");
  const suppressNextClickRef = useRef(false);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => { activeDragCleanupRef.current?.(); }, []);

  const measureSlotRects = (): HorizontalSlotRect[] => {
    const strip = stripRef.current;
    if (!strip) return [];
    const rects: HorizontalSlotRect[] = [];
    for (const el of strip.querySelectorAll<HTMLElement>("[data-place-slot-index]")) {
      const slot = Number(el.dataset.placeSlotIndex);
      if (!Number.isInteger(slot)) continue;
      const r = el.getBoundingClientRect();
      rects.push({ slot, left: r.left, right: r.right });
    }
    return rects;
  };

  const startPlacePointerReorder = (slot: number, key: PlaceKey) => (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    activeDragCleanupRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    let activated = false;
    let currentInsertIndex = slot;
    let dragWidth = 96;
    let rects: HorizontalSlotRect[] = [];

    const activate = (clientX: number) => {
      if (activated) return;
      activated = true;
      rects = measureSlotRects();
      const ownRect = rects.find((r) => r.slot === slot);
      if (ownRect && ownRect.right > ownRect.left) dragWidth = Math.round(ownRect.right - ownRect.left + 4);
      currentInsertIndex = rects.length ? findHorizontalInsertIndex(clientX, rects) : slot;
      setPointerDrag({ fromSlot: slot, key, insertIndex: currentInsertIndex, dragWidth, dx: clientX - startX });
    };

    const timer = window.setTimeout(() => activate(startX), LONG_PRESS_MS);

    const cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKeyDown, true);
      if (activeDragCleanupRef.current === cleanup) activeDragCleanupRef.current = null;
    };

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!activated) {
        if (Math.abs(dy) > 16 && Math.abs(dy) > Math.abs(dx)) {
          cleanup();
          return;
        }
        if (Math.abs(dx) >= DRAG_THRESHOLD_PX) {
          window.clearTimeout(timer);
          activate(moveEvent.clientX);
        }
        return;
      }
      if (!rects.length) rects = measureSlotRects();
      const nextInsert = rects.length ? findHorizontalInsertIndex(moveEvent.clientX, rects) : slot;
      currentInsertIndex = nextInsert;
      setPointerDrag({ fromSlot: slot, key, insertIndex: nextInsert, dragWidth, dx });
    };

    const onUp = () => {
      const wasActive = activated;
      const targetInsert = currentInsertIndex;
      cleanup();
      setPointerDrag(null);
      if (wasActive) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => { suppressNextClickRef.current = false; }, 0);
        if (targetInsert !== slot && targetInsert !== slot + 1) {
          useHelmStore.getState().movePlace(slot, targetInsert);
        }
      }
    };

    const onCancel = () => {
      cleanup();
      setPointerDrag(null);
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        onCancel();
      }
    };

    activeDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKeyDown, true);
  };

  const openPlaceMenu = (meta: ResolvedPlaceMeta, slot: number, point: { x: number; y: number }) => {
    const { webApp, project, thread, popoutKey } = meta;
    const fail = (e: unknown) => state.notify(errorText(e));
    placeMenu.open(meta.label, [
      { action: "unpin", label: "Remove from top bar", onSelect: () => state.unpinPlace(meta.key, meta.label) },
      ...(slot > 0 ? [{ action: "move-left", label: `Move left${slotSuffix(slot - 1, mac)}`, onSelect: () => state.swapPlaces(slot, slot - 1) }] : []),
      ...(slot < resolvedSlots.length - 1 ? [{ action: "move-right", label: `Move right${slotSuffix(slot + 1, mac)}`, onSelect: () => state.swapPlaces(slot, slot + 1) }] : []),
      ...(webApp ? [
        { action: "split-view", label: "Split view…", onSelect: () => state.openSplitPicker({ kind: "app", appId: webApp.id }) },
        { action: "split-chat", label: "Split with chat", onSelect: () => state.openAskSplitForTarget({ kind: "app", appId: webApp.id }) },
        { action: "new-tab", label: `New ${meta.label} tab`, onSelect: () => { void state.newWebAppTab(webApp.id).catch(fail); } },
        { action: "mute", label: webApp.silentNotifications ? "Unmute notifications" : "Mute notifications", onSelect: () => {
          void state.upsertWebApp({ id: webApp.id, name: webApp.name, url: webApp.url, icon: webApp.icon, silentNotifications: !webApp.silentNotifications }).catch(fail);
        } },
        { action: "edit-app", label: "Edit web app…", onSelect: () => state.openWebAppModal({ id: webApp.id }) },
      ] : []),
      ...(thread ? [
        { action: "split-view", label: "Split view…", onSelect: () => state.openSplitPicker({ kind: "chat", threadId: thread.id }) },
      ] : []),
      ...(project ? [{ action: "edit-project", label: "Edit project…", onSelect: () => state.openProjectModal({ mode: "edit", id: project.id }) }] : []),
      ...(state.hasPopout && popoutKey ? [{ action: "popout", label: meta.poppedOut ? "Dock back into Helm" : "Pop out window", onSelect: () => {
        void (meta.poppedOut ? state.dockTarget(popoutKey) : state.popOutTarget(popoutKey)).catch(fail);
      } }] : []),
    ], point);
  };

  const liveTooltip = `${state.podName} · ${state.notLoaded.length ? `Not loaded: ${partNames(state.notLoaded)}` : syncSummary ? syncSummary : state.streamOnline ? `Live · ${state.origin}` : `Reconnecting · ${state.origin}`}`;

  return <header
    data-top-places-bar
    data-drag-region
    className="relative z-30 flex h-[48px] w-full shrink-0 items-center justify-between gap-2 border-b border-line bg-rail pr-[calc(0.75rem+var(--wc-pad,0px))] select-none"
  >
    {/* Left anchor: macOS traffic-light safe zone + permanent All places button */}
    <div className={cx("flex shrink-0 items-center gap-2.5", showMacTrafficLights ? "pl-[78px]" : "pl-3")}>
      <button
        type="button"
        data-no-drag
        data-all-places-trigger
        aria-expanded={state.allPlacesOpen}
        aria-haspopup="dialog"
        title="All places — apps, projects, Work, Clips & Settings"
        onClick={state.toggleAllPlaces}
        className={cx(
          "no-drag inline-flex h-[30px] shrink-0 items-center gap-1.5 rounded-[7px] border px-2.5 text-xs font-medium transition-colors",
          state.allPlacesOpen
            ? "border-[color-mix(in_srgb,var(--c-info)_55%,transparent)] bg-active text-fg"
            : "border-line-2 bg-surface text-fg hover:bg-hover",
        )}
      >
        <LayoutGrid size={13} strokeWidth={1.75} className={state.allPlacesOpen ? "text-info" : "text-fg-2"} />
        <span>All places</span>
        {hiddenAppUnread && <span data-all-places-unread className="size-1.5 rounded-full bg-info" role="img" aria-label="Unread in an app that is not pinned" />}
        <ChevronDown size={11} className={cx("text-fg-3 transition-transform duration-150", state.allPlacesOpen && "rotate-180")} />
      </button>
      <span aria-hidden className="h-[18px] w-px shrink-0 bg-line-2" />
    </div>

    {/* Center: favorites strip, the first nine on ⌘1–⌘9 (long-press or drag to rearrange) */}
    <nav
      ref={stripRef}
      aria-label="Pinned places"
      data-places-strip
      // The strip scrolls sideways once it overflows; let a plain mouse wheel do that too.
      onWheel={(event) => { if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY; }}
      className={cx(
        "flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto px-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        pointerDrag && "cursor-grabbing",
      )}
    >
      {barSlots.map(({ slot, key }) => {
        const keycap = formatSlotKeycap(slot, mac);
        // Shown over the icon while ⌘ / Ctrl is held, so tiles never change width.
        const heldKeycap = state.navModHeld && keycap && <span
          data-place-keycap={keycap}
          className="pointer-events-none absolute top-1/2 left-1 z-10 inline-flex h-[17px] -translate-y-1/2 items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[10px] leading-none tabular-nums text-fg animate-fade-in"
        >{keycap}</span>;
        const isDragging = pointerDrag?.fromSlot === slot;
        const hasMove = pointerDrag !== null
          && pointerDrag.insertIndex !== pointerDrag.fromSlot
          && pointerDrag.insertIndex !== pointerDrag.fromSlot + 1;
        const showInsertBefore = hasMove && pointerDrag.insertIndex === slot;
        const shiftPx = !pointerDrag || isDragging ? 0
          : pointerDrag.insertIndex <= pointerDrag.fromSlot && slot >= pointerDrag.insertIndex && slot < pointerDrag.fromSlot
            ? pointerDrag.dragWidth
            : pointerDrag.insertIndex > pointerDrag.fromSlot + 1 && slot > pointerDrag.fromSlot && slot < pointerDrag.insertIndex
              ? -pointerDrag.dragWidth
              : 0;
        const insertIndicator = (
          <span
            aria-hidden
            data-place-insert-indicator={slot}
            className="pointer-events-none relative mx-0.5 h-[22px] w-[2px] shrink-0 rounded-full bg-info shadow-[0_0_6px_var(--c-info)]"
          />
        );
        if (!key) {
          return <span key={`empty-${slot}`} className="inline-flex shrink-0 items-center">
            {showInsertBefore && insertIndicator}
            <button
              type="button"
              data-no-drag
              data-place-slot-index={slot}
              data-place-empty-slot={slot + 1}
              style={pointerDrag ? { transform: `translateX(${shiftPx}px)` } : undefined}
              onClick={() => state.openAllPlaces(slot)}
              title={`Empty slot ${keycap} — click to pin a place`}
              aria-label={`Pin a place to ${keycap}`}
              className={cx(
                "no-drag relative inline-flex h-[30px] shrink-0 items-center gap-1 rounded-[7px] border border-dashed px-2 text-xs transition-[background-color,border-color,color,transform] duration-150",
                state.allPlacesTargetSlot === slot
                  ? "border-info bg-info/15 text-info ring-2 ring-info/50"
                  : "border-info/35 bg-info/[0.05] text-info/80 hover:border-info/60 hover:bg-info/10 hover:text-info",
              )}
            >
              <Plus size={11} />
              {heldKeycap}
            </button>
          </span>;
        }
        const meta = resolvePlaceMeta(key, state, mac);
        if (!meta) return null;
        const active = activeKey === key;
        return <span key={key} className="inline-flex shrink-0 items-center">
          {showInsertBefore && insertIndicator}
          <button
            type="button"
            data-no-drag
            data-place-slot-index={slot}
            data-place-tile={key}
            data-place-slot={slot + 1}
            data-place-dragging={isDragging ? "true" : undefined}
            aria-current={active ? "page" : undefined}
            title={`${meta.label}${keycap && ` (${keycap})`}\nDrag to rearrange · Right-click for options`}
            style={isDragging
              ? { transform: `translateX(${pointerDrag.dx}px)` }
              : pointerDrag
                ? { transform: `translateX(${shiftPx}px)` }
                : undefined}
            onPointerDown={startPlacePointerReorder(slot, key)}
            onClick={() => {
              if (suppressNextClickRef.current) {
                suppressNextClickRef.current = false;
                return;
              }
              openPlaceKey(key);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              state.closeAllPlaces();
              openPlaceMenu(meta, slot, { x: event.clientX, y: event.clientY });
            }}
            className={cx(
              "no-drag group relative inline-flex h-[30px] shrink-0 touch-none items-center gap-1.5 rounded-[7px] px-2 text-[13px] font-medium whitespace-nowrap",
              isDragging
                ? "z-40 cursor-grabbing bg-raised text-fg shadow-pop ring-1 ring-info/70"
                : pointerDrag
                  ? "transition-transform duration-150 ease-out"
                  : "transition-[background-color,color,box-shadow]",
              !isDragging && (active
                ? "bg-active text-fg shadow-[inset_0_-1.5px_0_var(--c-info)]"
                : "text-fg-2 hover:bg-hover hover:text-fg"),
            )}
          >
            <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
              {meta.icon}
              {meta.waiting && <span className="pointer-events-none absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-warn ring-1 ring-rail" />}
              {!meta.waiting && meta.hasDot && <span className="pointer-events-none absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-info ring-1 ring-rail" />}
            </span>
            <span className="max-w-[116px] truncate">{meta.label}</span>
            {meta.badgeCount !== undefined && meta.badgeCount > 0 && (
              <span className="tnum inline-flex h-[15px] min-w-[15px] items-center justify-center rounded-full bg-info/20 px-1 text-[10px] font-semibold text-info">
                {formatBadgeCount(meta.badgeCount, Boolean(meta.hasDot))}
              </span>
            )}
            {meta.hasSplit ? (
              <span title="Open in Split View" data-place-split-badge className="inline-flex size-3.5 items-center justify-center text-info/85">
                <Columns2 size={10} />
              </span>
            ) : meta.hasAttachedChat && (
              <span title="Has attached Ask Helm chat" className="inline-flex size-3.5 items-center justify-center text-info/80">
                <MessageSquare size={10} />
              </span>
            )}
            {meta.poppedOut && <ExternalLink size={10} className="shrink-0 text-fg-3" aria-label="Open in separate window" />}
            {heldKeycap}
          </button>
        </span>;
      })}
      {pointerDrag !== null
        && pointerDrag.insertIndex === barSlots.length
        && pointerDrag.fromSlot !== barSlots.length - 1 && (
        <span
          aria-hidden
          data-place-insert-indicator={barSlots.length}
          className="pointer-events-none relative mx-0.5 h-[22px] w-[2px] shrink-0 rounded-full bg-info shadow-[0_0_6px_var(--c-info)]"
        />
      )}
      <button
        type="button"
        data-no-drag
        data-place-add-slot
        onClick={() => state.openAllPlaces()}
        title="Pin another place to the top bar"
        aria-label="Pin a place to the top bar"
        className="no-drag inline-flex size-[28px] shrink-0 items-center justify-center rounded-[7px] border border-dashed border-line-2 text-fg-3 transition-colors hover:border-fg-3 hover:bg-hover hover:text-fg-2"
      >
        <Plus size={12} />
      </button>
      <div data-drag-region className="h-full min-w-[16px] flex-1" />
    </nav>

    {/* Right: Search ⌘P, N waiting pill, Quiet Time, Live/Update status */}
    <div className="flex shrink-0 items-center gap-2">
      <button
        type="button"
        data-no-drag
        data-top-search-trigger
        onClick={onOpenPalette}
        title={`Search tabs, chats, places & tasks (${mod}P)`}
        aria-label="Search"
        className="no-drag inline-flex h-[30px] items-center gap-2 rounded-[7px] border border-line bg-surface px-2.5 text-xs text-fg-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-fg"
      >
        <Search size={13} className="shrink-0 text-fg-3" />
        <span>Search</span>
        <span className="inline-flex h-[16px] items-center rounded-[4px] border border-line bg-raised px-1 font-mono text-[10px] leading-none text-fg-3">
          {mac ? "⌘P" : "Ctrl+P"}
        </span>
      </button>

      {waitingSummary.count > 0 && (
        <button
          type="button"
          data-no-drag
          data-top-waiting-pill
          onClick={onJumpWaiting}
          title={`Jump to next waiting item (${mac ? "⇧⌘U" : "Ctrl+Shift+U"})`}
          className="no-drag inline-flex h-[30px] items-center gap-1.5 rounded-[7px] border border-[color-mix(in_srgb,var(--c-warn)_30%,transparent)] bg-[color-mix(in_srgb,var(--c-warn)_12%,transparent)] px-2.5 text-xs font-medium text-warn transition-colors hover:bg-[color-mix(in_srgb,var(--c-warn)_20%,transparent)]"
        >
          <span className="size-1.5 rounded-full bg-warn" />
          <span className="tnum">{waitingSummary.count} waiting</span>
        </button>
      )}

      {quietActive && (
        <button
          type="button"
          data-no-drag
          onClick={() => state.openSettings("quiet")}
          title="Quiet Time is On — click to configure"
          aria-label="Quiet Time active"
          className="no-drag inline-flex size-[30px] items-center justify-center rounded-[7px] border border-info/30 bg-info/10 text-info transition-colors hover:bg-info/20"
        >
          <MoonStar size={13} />
        </button>
      )}

      {(updateBusy || updateAvailable) ? (
        <button
          type="button"
          data-no-drag
          data-top-update-pill
          onClick={state.openUpdates}
          title={updateBusy ? "Updating Helm…" : `Update ${state.updateStatus?.releaseTag ?? ""} available`}
          className="no-drag inline-flex h-[30px] items-center gap-1.5 rounded-[7px] border border-info/30 bg-info/10 px-2 text-xs font-medium text-info hover:bg-info/20"
        >
          <Download size={12} className={updateBusy ? "animate-pulse" : undefined} />
          <span>{updateBusy ? "Updating" : "Update"}</span>
        </button>
      ) : (
        <button
          type="button"
          data-no-drag
          data-top-live-indicator
          data-top-sync-indicator={syncing ? "true" : undefined}
          onClick={() => state.openSettings("pods")}
          title={`${liveTooltip}\nOpen Settings → Pods & Mesh`}
          aria-label={liveTooltip}
          className="no-drag inline-flex size-[28px] shrink-0 items-center justify-center rounded-[7px] text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
        >
          {syncing ? (
            leadSync?.percent !== undefined ? (
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="-rotate-90">
                <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" className="opacity-25" />
                <circle
                  cx="7"
                  cy="7"
                  r="5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  className="text-info/80 transition-[stroke-dashoffset] duration-300"
                  strokeDasharray={2 * Math.PI * 5}
                  strokeDashoffset={2 * Math.PI * 5 * (1 - Math.max(0.08, Math.min(1, leadSync.percent / 100)))}
                />
              </svg>
            ) : (
              <RefreshCw size={12} strokeWidth={2} aria-hidden className="animate-spin text-fg-3" />
            )
          ) : (
            <Dot tone={liveOnline ? "ok" : "warn"} />
          )}
        </button>
      )}
    </div>

    {placeMenu.menu}
  </header>;
}

/**
 * Permanent `All places` directory popover anchored beneath the top-bar `All places ▾` button.
 * Lists Recently unpinned items (with one-click `Pin to ⌘N`), all Helm sections, Web apps, and Projects
 * so unpinning anything from the top bar never makes it disappear.
 */
export function AllPlacesPopover({ showMacTrafficLights }: { showMacTrafficLights: boolean }) {
  const state = useHelmStore(useShallow((s) => ({
    open: s.allPlacesOpen,
    targetSlot: s.allPlacesTargetSlot,
    close: s.closeAllPlaces,
    pinnedPlaces: s.pinnedPlaces,
    threads: s.threads,
    messages: s.messages,
    runs: s.runs,
    openChatTabs: s.openChatTabs,
    section: s.section,
    threadId: s.threadId,
    chatDraft: s.chatDraft,
    browserTabs: s.browserTabs,
    webApps: s.webApps,
    projects: s.projects,
    sidebarOrder: s.sidebarOrder,
    sidebarWorkOrder: s.sidebarWorkOrder,
    splitGroups: s.splitGroups,
    appBadges: s.appBadges,
    appUnread: s.appUnread,
    secretRequests: s.secretRequests,
    tasks: s.tasks,
    attachedChats: s.attachedChats,
    popoutTarget: s.popoutTarget,
    poppedOutTargets: s.poppedOutTargets,
    poppedOutApps: s.poppedOutApps,
    pinPlace: s.pinPlace,
    pinTabToTopBar: s.pinTabToTopBar,
    unpinPlace: s.unpinPlace,
    openBrowser: s.openBrowser,
    openWebAppModal: s.openWebAppModal,
    openProjectModal: s.openProjectModal,
    openSettings: s.openSettings,
    quiet: s.quiet,
    podName: activePodName(s),
    streamOnline: s.streamOnline,
    notify: s.notify,
  })));

  const [query, setQuery] = useState("");
  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const mac = isMacKeys();

  useEffect(() => {
    if (!state.open) {
      setQuery("");
      return;
    }
    requestAnimationFrame(() => inputRef.current?.focus());
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (popoverRef.current?.contains(target) || target?.closest("[data-all-places-trigger]")) return;
      state.close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        state.close();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [state.open, state.close]);

  const resolvedSlots = useMemo(
    () => resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads),
    [state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads],
  );

  const q = query.trim().toLowerCase();
  const matches = useCallback((label: string) => !q || label.toLowerCase().includes(q), [q]);

  /** Work was called the Board, so typing "board" still finds it. */
  const matchesPlace = useCallback((meta: ResolvedPlaceMeta) => matches(meta.label) || (meta.key === "section:board" && matches("Board")), [matches]);

  const recentItems = useMemo(() => state.pinnedPlaces.recentlyUnpinned
    .filter((entry) => slotIndexOfPlace(resolvedSlots, entry.key) === -1)
    .map((entry) => ({ entry, meta: resolvePlaceMeta(entry.key, state, mac) }))
    .filter((item): item is { entry: typeof state.pinnedPlaces.recentlyUnpinned[number]; meta: ResolvedPlaceMeta } => !!item.meta && matchesPlace(item.meta)),
  [state, resolvedSlots, mac, matchesPlace]);

  const helmKeys: PlaceKey[] = ["section:board", "section:apps", "section:clips", "section:settings"];
  const helmItems = useMemo(() => helmKeys
    .map((key) => resolvePlaceMeta(key, state, mac))
    .filter((m): m is ResolvedPlaceMeta => !!m && matchesPlace(m)),
  [state, mac, matchesPlace]);

  const webAppItems = useMemo(() => sortWebApps(state.webApps)
    .map((app) => resolvePlaceMeta(`app:${app.id}`, state, mac))
    .filter((m): m is ResolvedPlaceMeta => !!m && matches(m.label)),
  [state, mac, matches]);

  const projectItems = useMemo(() => activeProjects(state.projects)
    .map((project) => resolvePlaceMeta(`project:${project.id}`, state, mac))
    .filter((m): m is ResolvedPlaceMeta => !!m && matches(m.label)),
  [state, mac, matches]);

  const chatItems = useMemo(() => {
    const pinnedChatKeys = resolvedSlots.filter((k): k is `chat:${ThreadId}` => !!k && k.startsWith("chat:"));
    const pinnedChatIds = new Set(pinnedChatKeys.map((k) => k.slice(5)));
    const pinnedProjectIds = new Set(resolvedSlots.filter((k): k is `project:${string}` => !!k && k.startsWith("project:")).map((k) => k.slice(8)));
    const openChats = resolveSidebarWorkItems({
      browserTabs: state.browserTabs,
      webApps: state.webApps,
      threads: state.threads,
      openChatTabs: state.openChatTabs,
      section: state.section,
      threadId: state.threadId,
      chatDraft: state.chatDraft,
      runs: state.runs,
      secretRequests: state.secretRequests,
      attachedChats: state.attachedChats,
      splitGroups: state.splitGroups,
      sidebarWorkOrder: state.sidebarWorkOrder,
      pinnedProjectIds,
      pinnedChatIds,
    }).chats;
    const keys: PlaceKey[] = [
      ...pinnedChatKeys,
      ...openChats
        .filter((t) => !pinnedChatIds.has(t.id) && !isCanonicalProjectThread(t))
        .map((t): PlaceKey => `chat:${t.id}`),
    ];
    return keys
      .map((key) => resolvePlaceMeta(key, state, mac))
      .filter((m): m is ResolvedPlaceMeta => !!m && matches(m.label));
  }, [state, resolvedSlots, mac, matches]);

  const openRegularTabs = useMemo(() => sortTabs(state.browserTabs.filter((tab) => !tab.appId && /^https?:\/\//i.test(tab.url)))
    .filter((tab) => matches(tab.title || urlHost(tab.url))),
  [state.browserTabs, matches]);

  if (!state.open) return null;

  let quietActive = false;
  try { quietActive = isQuietTime(state.quiet, new Date()); } catch { /* ignore */ }

  const handlePin = (meta: ResolvedPlaceMeta, preferredSlot?: number) => {
    state.pinPlace(meta.key, preferredSlot ?? state.targetSlot);
    if (state.targetSlot !== undefined) state.close();
  };

  const renderPlaceRow = (meta: ResolvedPlaceMeta, opts?: { highlight?: boolean; suggestedSlot?: number }) => {
    const slot = slotIndexOfPlace(resolvedSlots, meta.key);
    const isPinned = slot >= 0;
    const pinTargetSlot = opts?.suggestedSlot ?? state.targetSlot;
    return <div
      key={`${opts?.highlight ? "recent:" : ""}${meta.key}`}
      data-all-places-row={meta.key}
      className={cx(
        "flex h-[34px] items-center gap-2 rounded-[7px] px-2 transition-colors",
        opts?.highlight
          ? "border border-info/25 bg-info/10"
          : "hover:bg-hover",
      )}
    >
      <button
        type="button"
        onClick={() => openPlaceKey(meta.key)}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
      >
        <span className="inline-flex size-[18px] shrink-0 items-center justify-center">{meta.icon}</span>
        <span className={cx("min-w-0 flex-1 truncate text-[13px]", isPinned || opts?.highlight ? "font-medium text-fg" : "text-fg-2")}>
          {meta.label}
        </span>
      </button>
      {isPinned ? (
        <button
          type="button"
          data-all-places-unpin={meta.key}
          title="Remove from top bar"
          onClick={() => state.unpinPlace(meta.key, meta.label)}
          className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] text-fg-3 transition-colors hover:bg-active hover:text-fg-2"
        >
          Pinned{formatSlotKeycap(slot, mac) && ` · ${formatSlotKeycap(slot, mac)}`}
        </button>
      ) : (
        <button
          type="button"
          data-all-places-pin={meta.key}
          onClick={() => handlePin(meta, pinTargetSlot)}
          className={cx(
            "inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[5px] px-2 text-[11px] font-medium transition-colors",
            opts?.highlight || state.targetSlot !== undefined
              ? "bg-primary text-primary-ink hover:opacity-90"
              : "border border-line text-fg-3 hover:border-line-2 hover:bg-active hover:text-fg",
          )}
        >
          {pinTargetSlot !== undefined && formatSlotKeycap(pinTargetSlot, mac)
            ? `Pin to ${formatSlotKeycap(pinTargetSlot, mac)}`
            : <><Pin size={10} /> Pin</>}
        </button>
      )}
    </div>;
  };

  return <div
    ref={popoverRef}
    role="dialog"
    aria-label="All places"
    data-all-places-popover
    style={{ left: showMacTrafficLights ? 78 : 12 }}
    className="no-drag fixed top-[52px] z-[60] flex max-h-[min(640px,calc(100vh-72px))] w-[360px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-line-2 bg-raised shadow-pop animate-pop-in"
  >
    {/* Search header */}
    <div className="flex h-[42px] shrink-0 items-center gap-2 border-b border-line px-3.5">
      <Search size={14} className="shrink-0 text-fg-3" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={state.targetSlot !== undefined
          ? `Choose a place, tab, or chat for ${formatSlotKeycap(state.targetSlot, mac)}…`
          : "Find an app, project, tab, or chat…"}
        aria-label="Filter places"
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            const first = recentItems[0]?.meta ?? helmItems[0] ?? webAppItems[0] ?? projectItems[0] ?? chatItems[0];
            if (first) {
              if (state.targetSlot !== undefined) handlePin(first, state.targetSlot);
              else openPlaceKey(first.key);
            }
          }
        }}
        className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3"
      />
      {query && (
        <button type="button" onClick={() => setQuery("")} aria-label="Clear filter" className="icon-btn size-5 text-fg-3">
          <X size={12} />
        </button>
      )}
    </div>

    {state.targetSlot !== undefined && (
      <div className="flex items-center justify-between border-b border-line bg-info/10 px-3.5 py-1.5 text-xs text-info">
        <span>Pinning to slot <strong className="font-mono">{formatSlotKeycap(state.targetSlot, mac)}</strong></span>
        <button type="button" onClick={state.close} className="text-info/80 hover:text-info">Cancel</button>
      </div>
    )}

    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-2.5">
      {recentItems.length > 0 && (
        <section data-all-places-recent className="flex flex-col gap-1">
          <h3 className="px-2 text-[11px] font-medium text-info">Recently unpinned</h3>
          {recentItems.map(({ entry, meta }) => renderPlaceRow(meta, { highlight: true, suggestedSlot: entry.slot }))}
        </section>
      )}

      {helmItems.length > 0 && (
        <section className="flex flex-col gap-0.5">
          <h3 className="px-2 pb-0.5 text-[11px] font-medium text-fg-3">Helm</h3>
          {helmItems.map((meta) => renderPlaceRow(meta))}
          {matches("Quiet Time") && (
            <button
              type="button"
              onClick={() => { state.close(); state.openSettings("quiet"); }}
              className="flex h-[34px] items-center gap-2.5 rounded-[7px] px-2 text-left transition-colors hover:bg-hover"
            >
              <span className="inline-flex size-[18px] shrink-0 items-center justify-center">
                <MoonStar size={14} className={quietActive ? "text-info" : "text-fg-2"} />
              </span>
              <span className="min-w-0 flex-1 truncate text-[13px] text-fg-2">Quiet Time</span>
              <span className={cx("rounded px-1.5 py-0.5 text-[11px]", quietActive ? "bg-info/15 text-info" : "text-fg-3")}>
                {quietActive ? "On" : state.quiet.enabled ? `${String(state.quiet.startHour).padStart(2, "0")}–${String(state.quiet.endHour).padStart(2, "0")}` : "Off"}
              </span>
            </button>
          )}
          {matches(`Pods ${state.podName}`) && (
            <button
              type="button"
              onClick={() => { state.close(); state.openSettings("pods"); }}
              className="flex h-[34px] items-center gap-2.5 rounded-[7px] px-2 text-left transition-colors hover:bg-hover"
            >
              <span className="inline-flex size-[18px] shrink-0 items-center justify-center">
                <Server size={14} className="text-fg-2" />
              </span>
              <span className="min-w-0 flex-1 truncate text-[13px] text-fg-2">{state.podName}</span>
              <span className="inline-flex items-center gap-1 text-[11px] text-fg-3">
                <Dot tone={state.streamOnline ? "ok" : "warn"} /> {state.streamOnline ? "Live" : "Syncing"}
              </span>
            </button>
          )}
        </section>
      )}

      {webAppItems.length > 0 && (
        <section className="flex flex-col gap-0.5">
          <h3 className="px-2 pb-0.5 text-[11px] font-medium text-fg-3">Web apps</h3>
          {webAppItems.map((meta) => renderPlaceRow(meta))}
        </section>
      )}

      {projectItems.length > 0 && (
        <section className="flex flex-col gap-0.5">
          <h3 className="px-2 pb-0.5 text-[11px] font-medium text-fg-3">Projects</h3>
          {projectItems.map((meta) => renderPlaceRow(meta))}
        </section>
      )}

      {chatItems.length > 0 && (
        <section data-all-places-chats className="flex flex-col gap-0.5">
          <h3 className="px-2 pb-0.5 text-[11px] font-medium text-fg-3">Chats</h3>
          {chatItems.map((meta) => renderPlaceRow(meta))}
        </section>
      )}

      {openRegularTabs.length > 0 && (
        <section data-all-places-tabs className="flex flex-col gap-0.5">
          <h3 className="px-2 pb-0.5 text-[11px] font-medium text-fg-3">Open tabs</h3>
          {openRegularTabs.map((tab) => {
            const label = tab.title?.trim() || urlHost(tab.url);
            return <div
              key={`open-tab:${tab.tabId}`}
              data-all-places-tab-row={tab.tabId}
              className="flex h-[34px] items-center gap-2 rounded-[7px] px-2 transition-colors hover:bg-hover"
            >
              <button
                type="button"
                onClick={() => { state.close(); state.openBrowser(tab.tabId); }}
                className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
              >
                <span className="inline-flex size-[18px] shrink-0 items-center justify-center">
                  {tab.favIconUrl && /^(https?:|data:image\/)/.test(tab.favIconUrl)
                    ? <img src={tab.favIconUrl} alt="" width={14} height={14} draggable={false} className="size-3.5 rounded-[2px]" />
                    : <Globe size={13} className="text-fg-3" />}
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-fg-2">{label}</span>
              </button>
              <button
                type="button"
                data-all-places-pin-tab={tab.tabId}
                onClick={() => {
                  const targetSlot = state.targetSlot;
                  state.close();
                  void state.pinTabToTopBar(tab.tabId, targetSlot).catch((err) => state.notify(errorText(err)));
                }}
                className={cx(
                  "inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[5px] px-2 text-[11px] font-medium transition-colors",
                  state.targetSlot !== undefined
                    ? "bg-primary text-primary-ink hover:opacity-90"
                    : "border border-line text-fg-3 hover:border-line-2 hover:bg-active hover:text-fg",
                )}
              >
                {state.targetSlot !== undefined && formatSlotKeycap(state.targetSlot, mac)
                  ? `Pin to ${formatSlotKeycap(state.targetSlot, mac)}`
                  : <><Pin size={10} /> Pin</>}
              </button>
            </div>;
          })}
        </section>
      )}

      {!recentItems.length && !helmItems.length && !webAppItems.length && !projectItems.length && !chatItems.length && !openRegularTabs.length && (
        <p className="py-6 text-center text-xs text-fg-3">No matching places</p>
      )}
    </div>

    {/* Footer actions */}
    <div className="flex h-[40px] shrink-0 items-center justify-between border-t border-line bg-surface px-3.5">
      <button
        type="button"
        data-all-places-add-webapp
        onClick={() => { state.close(); state.openWebAppModal({}); }}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-fg-2 transition-colors hover:text-fg"
      >
        <AppWindow size={12} /> + Add web app
      </button>
      <button
        type="button"
        data-all-places-new-project
        onClick={() => { state.close(); state.openProjectModal({ mode: "create" }); }}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-fg-2 transition-colors hover:text-fg"
      >
        <Plus size={12} /> New project
      </button>
    </div>
  </div>;
}
