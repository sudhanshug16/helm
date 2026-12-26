import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  AppWindow, ArrowLeft, ArrowRight, Bell, BellOff, Blocks, ChevronDown, Download, ExternalLink, LayoutGrid, MessageSquare, MoonStar, PanelLeftClose, Pencil, PictureInPicture2, Pin, PinOff, Plus, RefreshCw, Search, Server, Settings2, Video, X,
} from "lucide-react";
import { isQuietTime, isUpdateActive, type Project, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { anyTaskWaiting } from "../lib/attention";
import { sortWebApps } from "../lib/browser";
import { desktopPlatform } from "../lib/desktop-bridge";
import { canUpdateClient } from "../lib/desktop-updates";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { activePodName } from "../lib/pod-config";
import {
  activePlaceKeyOf, MAX_PLACE_SLOTS, resolvePlaceSlots, slotIndexOfPlace, visiblePlaceBarSlots,
  type BuiltinPlaceId, type PlaceKey,
} from "../lib/places";
import { popoutKeyForApp, popoutKeyForSection, type PopoutKey } from "../lib/popout";
import { activeProjects, activeSyncs, etaText, modKey as defaultModKey, syncPillText } from "../lib/presentation";
import { attachedKeyForApp } from "../lib/attached-chats";
import { DRAG_THRESHOLD_PX, findHorizontalSlot, LONG_PRESS_MS, type HorizontalSlotRect } from "../lib/pointer-reorder";
import { collectWaitingTargets } from "../lib/work-sidebar";
import { formatBadgeCount } from "../lib/web-app-routing";
import { canPopOut, errorText, partNames, shownElsewhere, useHelmStore, type HelmState } from "../store/useHelmStore";
import { ProjectDot } from "./ProjectPicker";
import { WebAppIcon } from "./WebAppIcon";
import { cx, Dot, useFloatingOverlay } from "./ui";

const isMacKeys = () => {
  const p = desktopPlatform();
  return p === "mac" || (p === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
};

export function formatSlotKeycap(slot: number, mac = isMacKeys()): string {
  return mac ? `⌘${slot + 1}` : `Ctrl+${slot + 1}`;
}

export interface ResolvedPlaceMeta {
  key: PlaceKey;
  label: string;
  group: "helm" | "webapp" | "project";
  icon: ReactNode;
  badgeCount?: number;
  hasDot?: boolean;
  waiting?: boolean;
  hasAttachedChat?: boolean;
  popoutKey?: PopoutKey;
  poppedOut?: boolean;
  webApp?: WebApp;
  project?: Project;
  builtinId?: BuiltinPlaceId;
  shortcutHint?: string;
}

export function resolvePlaceMeta(
  key: PlaceKey,
  state: Pick<HelmState, "webApps" | "projects" | "appBadges" | "appUnread" | "secretRequests" | "tasks" | "attachedChats" | "popoutTarget" | "poppedOutTargets" | "poppedOutApps">,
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
    const popoutKey = popoutKeyForApp(app.id);
    return {
      key,
      label: app.name,
      group: "webapp",
      icon: <WebAppIcon app={app} size={14} />,
      badgeCount: count > 0 ? count : undefined,
      hasDot,
      hasAttachedChat: !!attached,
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
      project,
    };
  }
  if (key === "section:board") {
    const popoutKey = popoutKeyForSection("board");
    return {
      key,
      label: "Board",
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
  if (key === "section:board") { state.navigate("board"); return; }
  if (key === "section:apps") { state.openApps(); return; }
  if (key === "section:clips") { state.navigate("clips"); return; }
  if (key === "section:settings") { state.openSettings(); return; }
}

interface PlaceContextMenuState {
  meta: ResolvedPlaceMeta;
  slot: number;
  left: number;
  top: number;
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
    () => resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder),
    [state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder],
  );
  const barSlots = useMemo(() => visiblePlaceBarSlots(resolvedSlots), [resolvedSlots]);
  const occupiedCount = useMemo(() => resolvedSlots.filter(Boolean).length, [resolvedSlots]);
  const activeKey = useMemo(() => activePlaceKeyOf({
    section: state.section,
    activeAppId: state.activeAppId,
    threadId: state.threadId,
    chatDraft: state.chatDraft,
    threads: state.threads,
    pinnedSlots: resolvedSlots,
  }), [state.section, state.activeAppId, state.threadId, state.chatDraft, state.threads, resolvedSlots]);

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
    overSlot: number;
    dx: number;
  }

  const [pointerDrag, setPointerDrag] = useState<PlacePointerDrag | null>(null);
  const [ctxMenu, setCtxMenu] = useState<PlaceContextMenuState | null>(null);
  const stripRef = useRef<HTMLElement>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);

  // Freeze-frame live native Electron `WebContentsView` whenever the top-bar right-click menu is open
  // so the native web page never paints over the menu.
  useFloatingOverlay(Boolean(ctxMenu));

  useEffect(() => () => { activeDragCleanupRef.current?.(); }, []);

  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e: MouseEvent) => {
      if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target as Node)) setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setCtxMenu(null); }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu]);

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
    let currentOverSlot = slot;
    let rects: HorizontalSlotRect[] = [];

    const activate = (clientX: number) => {
      if (activated) return;
      activated = true;
      rects = measureSlotRects();
      currentOverSlot = findHorizontalSlot(clientX, rects) ?? slot;
      setCtxMenu(null);
      setPointerDrag({ fromSlot: slot, key, overSlot: currentOverSlot, dx: clientX - startX });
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
      const targetSlot = findHorizontalSlot(moveEvent.clientX, rects) ?? slot;
      currentOverSlot = targetSlot;
      setPointerDrag({ fromSlot: slot, key, overSlot: targetSlot, dx });
    };

    const onUp = () => {
      const wasActive = activated;
      const targetSlot = currentOverSlot;
      cleanup();
      setPointerDrag(null);
      if (wasActive) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => { suppressNextClickRef.current = false; }, 0);
        if (targetSlot !== slot) {
          useHelmStore.getState().swapPlaces(slot, targetSlot);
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
        title="All places — apps, projects, Board, Clips & Settings"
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
        <ChevronDown size={11} className={cx("text-fg-3 transition-transform duration-150", state.allPlacesOpen && "rotate-180")} />
      </button>
      <span aria-hidden className="h-[18px] w-px shrink-0 bg-line-2" />
    </div>

    {/* Center: fixed ⌘1–⌘9 numbered favorites strip (long-press or drag to rearrange) */}
    <nav
      ref={stripRef}
      aria-label="Pinned places"
      data-places-strip
      className={cx(
        "flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto px-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        pointerDrag && "cursor-grabbing",
      )}
    >
      {barSlots.map(({ slot, key }) => {
        const keycap = formatSlotKeycap(slot, mac);
        const isDropTarget = pointerDrag !== null && pointerDrag.overSlot === slot && pointerDrag.fromSlot !== slot;
        if (!key) {
          return <button
            key={`empty-${slot}`}
            type="button"
            data-no-drag
            data-place-slot-index={slot}
            data-place-empty-slot={slot + 1}
            data-place-drop-target={isDropTarget ? "true" : undefined}
            onClick={() => state.openAllPlaces(slot)}
            title={`Empty slot ${keycap} — click to pin a place`}
            aria-label={`Pin a place to ${keycap}`}
            className={cx(
              "no-drag inline-flex h-[30px] shrink-0 items-center gap-1 rounded-[7px] border border-dashed px-2 text-xs transition-colors",
              isDropTarget || state.allPlacesTargetSlot === slot
                ? "border-info bg-info/15 text-info ring-2 ring-info/50"
                : "border-info/35 bg-info/[0.05] text-info/80 hover:border-info/60 hover:bg-info/10 hover:text-info",
            )}
          >
            <Plus size={11} />
            <span className="font-mono text-[10px] leading-none">{keycap}</span>
          </button>;
        }
        const meta = resolvePlaceMeta(key, state, mac);
        if (!meta) return null;
        const active = activeKey === key;
        const isDragging = pointerDrag?.fromSlot === slot;
        return <button
          key={key}
          type="button"
          data-no-drag
          data-place-slot-index={slot}
          data-place-tile={key}
          data-place-slot={slot + 1}
          data-place-dragging={isDragging ? "true" : undefined}
          data-place-drop-target={isDropTarget ? "true" : undefined}
          aria-current={active ? "page" : undefined}
          title={`${meta.label} (${keycap})\nHold & drag to rearrange · Right-click for options`}
          style={isDragging ? { transform: `translateX(${pointerDrag.dx}px)` } : undefined}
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
            const rect = event.currentTarget.getBoundingClientRect();
            const left = typeof window !== "undefined" ? Math.max(8, Math.min(rect.left, window.innerWidth - 220)) : rect.left;
            setCtxMenu({ meta, slot, left, top: rect.bottom + 6 });
          }}
          className={cx(
            "no-drag group relative inline-flex h-[30px] shrink-0 touch-none items-center gap-1.5 rounded-[7px] px-2 text-[13px] font-medium whitespace-nowrap transition-[background-color,color,box-shadow]",
            active
              ? "bg-active text-fg shadow-[inset_0_-1.5px_0_var(--c-info)]"
              : "text-fg-2 hover:bg-hover hover:text-fg",
            isDragging && "z-40 cursor-grabbing bg-raised text-fg shadow-pop ring-2 ring-info/70",
            isDropTarget && "bg-info/15 ring-2 ring-info/60",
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
          {meta.hasAttachedChat && (
            <span title="Has attached Ask Helm chat" className="inline-flex size-3.5 items-center justify-center text-info/80">
              <MessageSquare size={10} />
            </span>
          )}
          {meta.poppedOut && <ExternalLink size={10} className="shrink-0 text-fg-3" aria-label="Open in separate window" />}
          <span
            data-place-keycap={keycap}
            className={cx(
              "ml-0.5 inline-flex h-[16px] shrink-0 items-center rounded-[4px] border px-1 font-mono text-[10px] leading-none tabular-nums",
              active
                ? "border-line-2 bg-raised text-fg-2"
                : "border-line bg-surface text-fg-3 group-hover:text-fg-2",
            )}
          >
            {keycap}
          </span>
        </button>;
      })}
      {occupiedCount < MAX_PLACE_SLOTS && (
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
      )}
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

    {/* Right-click context menu on a top-bar Place tile */}
    {ctxMenu && (
      <div
        ref={ctxMenuRef}
        role="menu"
        data-place-context-menu
        aria-label={`${ctxMenu.meta.label} options`}
        style={{ left: ctxMenu.left, top: ctxMenu.top }}
        className="no-drag fixed z-[70] flex w-[210px] flex-col gap-0.5 rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop animate-fade-in"
      >
        <button
          type="button"
          role="menuitem"
          data-place-menu-unpin
          onClick={() => {
            const { key, label } = ctxMenu.meta;
            setCtxMenu(null);
            state.unpinPlace(key, label);
          }}
          className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
        >
          <PinOff size={12} /> Remove from top bar
        </button>
        {ctxMenu.slot > 0 && (
          <button
            type="button"
            role="menuitem"
            data-place-menu-move-left
            onClick={() => {
              const slot = ctxMenu.slot;
              setCtxMenu(null);
              state.swapPlaces(slot, slot - 1);
            }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
          >
            <ArrowLeft size={12} /> Move left ({formatSlotKeycap(ctxMenu.slot - 1, mac)})
          </button>
        )}
        {ctxMenu.slot < MAX_PLACE_SLOTS - 1 && (
          <button
            type="button"
            role="menuitem"
            data-place-menu-move-right
            onClick={() => {
              const slot = ctxMenu.slot;
              setCtxMenu(null);
              state.swapPlaces(slot, slot + 1);
            }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
          >
            <ArrowRight size={12} /> Move right ({formatSlotKeycap(ctxMenu.slot + 1, mac)})
          </button>
        )}
        {ctxMenu.meta.webApp && (
          <>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const appId = ctxMenu.meta.webApp!.id;
                setCtxMenu(null);
                void state.newWebAppTab(appId).catch((e) => state.notify(errorText(e)));
              }}
              className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
            >
              <Plus size={12} /> New {ctxMenu.meta.label} tab
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const app = ctxMenu.meta.webApp!;
                setCtxMenu(null);
                void state.upsertWebApp({
                  id: app.id, name: app.name, url: app.url, icon: app.icon, silentNotifications: !app.silentNotifications,
                }).catch((e) => state.notify(errorText(e)));
              }}
              className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
            >
              {ctxMenu.meta.webApp.silentNotifications ? <><Bell size={12} /> Unmute notifications</> : <><BellOff size={12} /> Mute notifications</>}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const appId = ctxMenu.meta.webApp!.id;
                setCtxMenu(null);
                state.openWebAppModal({ id: appId });
              }}
              className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
            >
              <Pencil size={12} /> Edit web app…
            </button>
          </>
        )}
        {ctxMenu.meta.project && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = ctxMenu.meta.project!.id;
              setCtxMenu(null);
              state.openProjectModal({ mode: "edit", id });
            }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
          >
            <Pencil size={12} /> Edit project…
          </button>
        )}
        {state.hasPopout && ctxMenu.meta.popoutKey && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const popKey = ctxMenu.meta.popoutKey!;
              const isOut = ctxMenu.meta.poppedOut;
              setCtxMenu(null);
              void (isOut ? state.dockTarget(popKey) : state.popOutTarget(popKey)).catch((e) => state.notify(errorText(e)));
            }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
          >
            {ctxMenu.meta.poppedOut
              ? <><PanelLeftClose size={12} /> Dock back into Helm</>
              : <><PictureInPicture2 size={12} /> Pop out window</>}
          </button>
        )}
      </div>
    )}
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
    webApps: s.webApps,
    projects: s.projects,
    sidebarOrder: s.sidebarOrder,
    appBadges: s.appBadges,
    appUnread: s.appUnread,
    secretRequests: s.secretRequests,
    tasks: s.tasks,
    attachedChats: s.attachedChats,
    popoutTarget: s.popoutTarget,
    poppedOutTargets: s.poppedOutTargets,
    poppedOutApps: s.poppedOutApps,
    pinPlace: s.pinPlace,
    unpinPlace: s.unpinPlace,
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
    () => resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder),
    [state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder],
  );

  const q = query.trim().toLowerCase();
  const matches = useCallback((label: string) => !q || label.toLowerCase().includes(q), [q]);

  const recentItems = useMemo(() => state.pinnedPlaces.recentlyUnpinned
    .filter((entry) => slotIndexOfPlace(resolvedSlots, entry.key) === -1)
    .map((entry) => ({ entry, meta: resolvePlaceMeta(entry.key, state, mac) }))
    .filter((item): item is { entry: typeof state.pinnedPlaces.recentlyUnpinned[number]; meta: ResolvedPlaceMeta } => !!item.meta && matches(item.meta.label)),
  [state, resolvedSlots, mac, matches]);

  const helmKeys: PlaceKey[] = ["section:board", "section:apps", "section:clips", "section:settings"];
  const helmItems = useMemo(() => helmKeys
    .map((key) => resolvePlaceMeta(key, state, mac))
    .filter((m): m is ResolvedPlaceMeta => !!m && matches(m.label)),
  [state, mac, matches]);

  const webAppItems = useMemo(() => sortWebApps(state.webApps)
    .map((app) => resolvePlaceMeta(`app:${app.id}`, state, mac))
    .filter((m): m is ResolvedPlaceMeta => !!m && matches(m.label)),
  [state, mac, matches]);

  const projectItems = useMemo(() => activeProjects(state.projects)
    .map((project) => resolvePlaceMeta(`project:${project.id}`, state, mac))
    .filter((m): m is ResolvedPlaceMeta => !!m && matches(m.label)),
  [state, mac, matches]);

  if (!state.open) return null;

  let quietActive = false;
  try { quietActive = isQuietTime(state.quiet, new Date()); } catch { /* ignore */ }

  const handlePin = (meta: ResolvedPlaceMeta, preferredSlot?: number) => {
    const slot = state.pinPlace(meta.key, preferredSlot ?? state.targetSlot);
    if (slot === null) {
      state.notify("All 9 top bar slots are full — remove one first");
      return;
    }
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
          Pinned · {formatSlotKeycap(slot, mac)}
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
          {pinTargetSlot !== undefined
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
          ? `Choose a place for ${formatSlotKeycap(state.targetSlot, mac)}…`
          : "Find an app, project, or tool…"}
        aria-label="Filter places"
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            const first = recentItems[0]?.meta ?? helmItems[0] ?? webAppItems[0] ?? projectItems[0];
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

      {!recentItems.length && !helmItems.length && !webAppItems.length && !projectItems.length && (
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
