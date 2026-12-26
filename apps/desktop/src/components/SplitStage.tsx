import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ArrowLeftRight, Columns2, MessageSquare, Sparkles, SquareKanban, X } from "lucide-react";
import { isTerminalRunStatus, type Attachment, type MessageDelivery, type MessageId, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { urlHost } from "../lib/browser";
import { chatLabel, draftChatTitle, earliestOwnerMessage } from "../lib/chat-list";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { chatIdFor, postMessage } from "../lib/post-message";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import {
  clampSplitRatio, DEFAULT_SPLIT_RATIO, isPlacePane, MAIN_CHAT_DRAFT_ID, nativeTabIdForPane, otherSplitSide,
  shouldAutoHideSidebarForSplit, splitPaneKey,
  type SplitGroup, type SplitPaneTarget, type SplitSide,
} from "../lib/split-tabs";
import { isT3WatchLive, primaryT3Watch, t3WatchesForThread } from "../lib/t3-watches";
import { applyEvent, defaultRoleOf, upsert, useHelmStore } from "../store/useHelmStore";
import { BrowserTabPane, WebAppTabPane } from "../views/BrowserView";
import { ChatPane } from "./ChatPane";
import { SidebarDrawerTrigger } from "./SidebarDrawerTrigger";
import { ChatWelcome, useThreadRead } from "./ThreadMessages";
import { cx, Spinner } from "./ui";

/**
 * Compact header controls rendered on each Split Tab pane:
 * Swap left/right, Separate back into independent full-width tabs, and Close this pane.
 */
export function SplitPaneActions({
  groupId,
  side,
  isPlace,
  showSwap = false,
}: {
  groupId: string;
  side: SplitSide;
  isPlace?: boolean;
  showSwap?: boolean;
}) {
  const { swapSplitGroup, separateSplitGroup, closeSplitPane } = useHelmStore(useShallow((s) => ({
    swapSplitGroup: s.swapSplitGroup,
    separateSplitGroup: s.separateSplitGroup,
    closeSplitPane: s.closeSplitPane,
  })));
  return (
    <div data-no-drag className="no-drag flex shrink-0 items-center gap-0.5 pl-1">
      {showSwap && (
        <button
          type="button"
          data-no-drag
          data-split-swap={groupId}
          title="Swap left and right panes"
          aria-label="Swap left and right panes"
          onClick={(e) => { e.stopPropagation(); swapSplitGroup(groupId); }}
          className="no-drag icon-btn size-6 text-fg-3 hover:text-fg"
        >
          <ArrowLeftRight size={12} />
        </button>
      )}
      <button
        type="button"
        data-no-drag
        data-split-separate={groupId}
        title="Separate split into independent tabs"
        aria-label="Separate split"
        onClick={(e) => { e.stopPropagation(); separateSplitGroup(groupId); }}
        className="no-drag icon-btn size-6 text-fg-3 hover:text-fg"
      >
        <Columns2 size={12} />
      </button>
      <button
        type="button"
        data-no-drag
        data-split-close={side}
        title={isPlace ? "Keep app full-width (close split)" : "Close this pane"}
        aria-label={isPlace ? "Keep app full-width" : "Close pane"}
        onClick={(e) => { e.stopPropagation(); closeSplitPane(groupId, side); }}
        className="no-drag icon-btn size-6 text-fg-3 hover:text-fg"
      >
        <X size={13} />
      </button>
    </div>
  );
}

/**
 * Canonical Chat or Draft pane inside a Split Tab.
 * Always backed by Helm's single canonical `AgentRuntime` + `ChatPane` (`ThreadMessages`, `ActiveRunBar`, `Composer`).
 * Automatically attaches the peer pane's open Browser tab / Web App tab as live tab context.
 */
export function ChatSplitPane({
  group,
  side,
  pane,
  isActive,
}: {
  group: SplitGroup;
  side: SplitSide;
  pane: Extract<SplitPaneTarget, { kind: "chat" | "draft" }>;
  isActive: boolean;
}) {
  const developerMode = useIsDeveloperMode();
  const state = useHelmStore(useShallow((s) => ({
    threads: s.threads,
    messages: s.messages,
    runs: s.runs,
    t3Watches: s.t3Watches,
    browserTabs: s.browserTabs,
    webApps: s.webApps,
    activeAppTabs: s.activeAppTabs,
    poppedOutTargets: s.poppedOutTargets,
    role: defaultRoleOf(s),
    call: s.call,
    promoteSplitDraft: s.promoteSplitDraft,
  })));

  const thread = pane.kind === "chat"
    ? state.threads.find((t) => t.id === pane.threadId)
    : undefined;
  const peer = group[otherSplitSide(side)];

  const peerTabId = useMemo(
    () => nativeTabIdForPane(peer, {
      browserTabs: state.browserTabs,
      activeAppTabs: state.activeAppTabs,
      poppedOutTargets: state.poppedOutTargets,
    }),
    [peer, state.browserTabs, state.activeAppTabs, state.poppedOutTargets],
  );

  const peerLabel = useMemo(() => {
    if (peer.kind === "tab") {
      const t = state.browserTabs.find((item) => item.tabId === peer.tabId);
      return t?.title?.trim() || (t ? urlHost(t.url) : undefined) || "this page";
    }
    if (peer.kind === "app") {
      return state.webApps.find((item) => item.id === peer.appId)?.name ?? "this app";
    }
    if (peer.kind === "studio") return peer.title || "this app";
    return undefined;
  }, [peer, state.browserTabs, state.webApps]);

  const running = useMemo(
    () => !!thread && state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)),
    [thread, state.runs],
  );

  const t3Live = useMemo(() => {
    if (!developerMode || !thread) return false;
    const w = primaryT3Watch(t3WatchesForThread({ t3Watches: state.t3Watches }, thread.id));
    return !!w && isT3WatchLive(w);
  }, [developerMode, thread, state.t3Watches]);

  useThreadRead(thread?.id);

  const title = thread
    ? chatLabel(thread, earliestOwnerMessage(state.messages[thread.id])).title
    : peerLabel ? `Ask · ${peerLabel}` : "New chat";

  const handleSend = async (
    content: string,
    opts: { delivery?: MessageDelivery; attachments?: Attachment[]; raw: string; messageId: MessageId },
  ) => {
    let threadId: ThreadId | undefined = thread?.id;
    if (!threadId && pane.kind === "draft") {
      const nextTitle = opts.raw.trim() || opts.attachments?.length
        ? draftChatTitle(opts.raw, undefined, opts.attachments)
        : (peerLabel ? `Ask · ${peerLabel}` : "New chat");
      const { thread: created } = await state.call("threads.create", {
        id: chatIdFor(opts.messageId),
        kind: "side_chat",
        title: nextTitle,
      });
      useHelmStore.setState((current) => ({ threads: upsert(current.threads, created) }));
      state.promoteSplitDraft(pane.draftId, created.id);
      threadId = created.id;
    }
    if (!threadId) return;
    const sent = await postMessage(state.call, {
      threadId,
      content,
      wake: true,
      ...(opts.delivery ? { delivery: opts.delivery } : {}),
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      messageId: opts.messageId,
    });
    useHelmStore.setState((current) => applyEvent(current, { type: "message.created", message: sent }));
  };

  const Icon = pane.kind === "draft" ? Sparkles : thread?.taskId ? SquareKanban : MessageSquare;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas" data-split-chat-pane={thread?.id ?? (pane.kind === "draft" ? pane.draftId : "")}>
      <header data-drag-region className="flex h-[40px] shrink-0 items-center justify-between gap-2 border-b border-line bg-rail px-3">
        <div className="flex min-w-0 items-center gap-2">
          {side === "left" && <SidebarDrawerTrigger />}
          {running ? (
            <Spinner size={12} className="shrink-0" />
          ) : (
            <Icon size={13} className={cx("shrink-0", pane.kind === "draft" || isActive ? "text-info" : "text-fg-3")} />
          )}
          <span className="min-w-0 truncate text-[13px] font-semibold text-fg" title={title}>
            {title}
          </span>
          {t3Live && (
            <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full bg-info-soft px-1.5 text-[10px] font-medium text-info">
              <span className="size-1.5 rounded-full bg-info animate-pulse" />
              T3
            </span>
          )}
        </div>
        <SplitPaneActions groupId={group.id} side={side} showSwap={side === "right"} />
      </header>

      <div className="flex min-h-0 flex-1 flex-col">
        {state.role ? (
          <ChatPane
            threadId={thread?.id}
            taskId={thread?.taskId}
            role={state.role}
            running={running}
            archived={thread?.status === "archived"}
            autoFocus={isActive}
            autoAttachTabId={peerTabId}
            placeholder={peerLabel ? `Ask about ${peerLabel}…` : "Message Helm…"}
            composerKey={
              pane.kind === "draft"
                ? (pane.draftId === MAIN_CHAT_DRAFT_ID ? "draft" : `split-draft:${pane.draftId}`)
                : undefined
            }
            showMinimap={false}
            emptyState={
              <ChatWelcome
                slug={state.role.slug}
                title={peerLabel ? `Ask about ${peerLabel}` : "New chat"}
              >
                {peerLabel
                  ? "This chat is open right beside your page in a Split Tab — swap, resize, or separate anytime."
                  : "Send a message to start chatting."}
              </ChatWelcome>
            }
            send={handleSend}
          />
        ) : (
          <div className="grid flex-1 place-items-center p-4 text-center text-xs text-fg-3">
            Connect a model in Settings to chat with Helm.
          </div>
        )}
      </div>
    </div>
  );
}

/** Vertical split divider driving `group.ratio` smoothly via pointer capture (double-click resets to 50/50). */
export function SplitDivider({
  containerRef,
  ratio,
  inverted = false,
  onChangeRatio,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  ratio: number;
  /** When the flex container is `flex-row-reverse` (Studio on right), drag deltas invert cleanly. */
  inverted?: boolean;
  onChangeRatio: (ratio: number) => void;
}) {
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    setDragging(true);

    const update = (clientX: number) => {
      const raw = (clientX - rect.left) / rect.width;
      const next = clampSplitRatio(inverted ? 1 - raw : raw);
      onChangeRatio(next);
    };
    const onMove = (e: PointerEvent) => update(e.clientX);
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize split panes"
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuemin={25}
      aria-valuemax={75}
      tabIndex={0}
      data-split-divider
      onPointerDown={onPointerDown}
      onDoubleClick={() => onChangeRatio(DEFAULT_SPLIT_RATIO)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") { e.preventDefault(); onChangeRatio(clampSplitRatio(ratio - 0.04)); }
        else if (e.key === "ArrowRight") { e.preventDefault(); onChangeRatio(clampSplitRatio(ratio + 0.04)); }
        else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onChangeRatio(DEFAULT_SPLIT_RATIO); }
      }}
      className={cx(
        "group relative z-20 w-[5px] shrink-0 cursor-col-resize select-none touch-none transition-colors",
        dragging ? "bg-info/25" : "bg-transparent hover:bg-info/15",
      )}
    >
      <span
        aria-hidden
        className={cx(
          "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors",
          dragging ? "w-[2px] bg-info" : "bg-line group-hover:w-[2px] group-hover:bg-info/70",
        )}
      />
    </div>
  );
}

/** Render one non-Studio pane inside a split layout. */
export function SplitPaneBody({
  group,
  side,
  pane,
  isActive,
}: {
  group: SplitGroup;
  side: SplitSide;
  pane: SplitPaneTarget;
  isActive: boolean;
}): ReactNode {
  const actions = <SplitPaneActions groupId={group.id} side={side} isPlace={isPlacePane(pane)} showSwap={side === "right"} />;
  if (pane.kind === "tab") {
    return <BrowserTabPane tabId={pane.tabId} splitSide={side} isActiveSplitPane={isActive} splitActions={actions} />;
  }
  if (pane.kind === "app") {
    return <WebAppTabPane appId={pane.appId} splitSide={side} isActiveSplitPane={isActive} splitActions={actions} />;
  }
  if (pane.kind === "chat" || pane.kind === "draft") {
    return <ChatSplitPane group={group} side={side} pane={pane} isActive={isActive} />;
  }
  return null;
}

/** Auto-hide persistent sidebar on narrow laptops (e.g. 1280px Air) while viewing a Split Tab, restoring it on exit. */
export function useAutoHideSidebarForSplit(active: boolean): void {
  const popoutTarget = useHelmStore((s) => s.popoutTarget);
  const setSidebarAutoHiddenForAsk = useHelmStore((s) => s.setSidebarAutoHiddenForAsk);
  const sidebarCollapsed = useSidebarPrefs((s) => s.collapsed);

  useEffect(() => {
    if (!active || popoutTarget || typeof window === "undefined") {
      setSidebarAutoHiddenForAsk(false);
      return;
    }
    const sync = () => {
      if (useSidebarPrefs.getState().collapsed) {
        setSidebarAutoHiddenForAsk(false);
        return;
      }
      setSidebarAutoHiddenForAsk(shouldAutoHideSidebarForSplit(window.innerWidth));
    };
    sync();
    window.addEventListener("resize", sync);
    return () => {
      window.removeEventListener("resize", sync);
      useHelmStore.getState().setSidebarAutoHiddenForAsk(false);
    };
  }, [active, popoutTarget, sidebarCollapsed, setSidebarAutoHiddenForAsk]);
}

/**
 * First-class side-by-side Split Stage for any compatible pair:
 * Browser | Chat, Chat | Chat, Browser | Browser, Web App | Chat, Web App | Browser.
 * (Studio App splits render in-place inside `StudioWorkspace` using `SplitPeerWrapper` so editor state never unmounts.)
 */
export function SplitStage({ group }: { group: SplitGroup }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const { focusSplitSide, setSplitGroupRatio } = useHelmStore(useShallow((s) => ({
    focusSplitSide: s.focusSplitSide,
    setSplitGroupRatio: s.setSplitGroupRatio,
  })));
  useAutoHideSidebarForSplit(true);

  const leftActive = group.activeSide === "left";
  const rightActive = group.activeSide === "right";
  const leftBasis = `${(group.ratio * 100).toFixed(2)}%`;
  const rightBasis = `${((1 - group.ratio) * 100).toFixed(2)}%`;

  return (
    <div
      ref={containerRef}
      data-split-stage={group.id}
      className="relative flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden bg-canvas"
    >
      <section
        key={splitPaneKey(group.left)}
        data-split-pane="left"
        data-split-pane-key={splitPaneKey(group.left)}
        data-split-active={leftActive ? "true" : undefined}
        style={{ flexBasis: leftBasis }}
        onMouseDownCapture={() => { if (!leftActive) focusSplitSide(group.id, "left"); }}
        className={cx(
          "relative flex min-h-0 min-w-[260px] flex-1 flex-col overflow-hidden",
          leftActive && "shadow-[inset_0_2px_0_var(--c-info)]",
        )}
      >
        <SplitPaneBody group={group} side="left" pane={group.left} isActive={leftActive} />
      </section>

      <SplitDivider
        containerRef={containerRef}
        ratio={group.ratio}
        onChangeRatio={(next) => setSplitGroupRatio(group.id, next)}
      />

      <section
        key={splitPaneKey(group.right)}
        data-split-pane="right"
        data-split-pane-key={splitPaneKey(group.right)}
        data-split-active={rightActive ? "true" : undefined}
        style={{ flexBasis: rightBasis }}
        onMouseDownCapture={() => { if (!rightActive) focusSplitSide(group.id, "right"); }}
        className={cx(
          "relative flex min-h-0 min-w-[260px] flex-1 flex-col overflow-hidden",
          rightActive && "shadow-[inset_0_2px_0_var(--c-info)]",
        )}
      >
        <SplitPaneBody group={group} side="right" pane={group.right} isActive={rightActive} />
      </section>
    </div>
  );
}
