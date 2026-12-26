import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Blocks, ChevronDown, Globe, MessageSquare, Plus, Sparkles, X } from "lucide-react";
import { isTerminalRunStatus, type Attachment, type MessageDelivery, type MessageId, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import {
  shouldAutoHideSidebarForAsk,
  type AttachedTargetKey, type AttachedTargetKind,
} from "../lib/attached-chats";
import { chatLabel, draftChatTitle, earliestOwnerMessage } from "../lib/chat-list";
import { chatIdFor, postMessage } from "../lib/post-message";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { applyEvent, defaultRoleOf, upsert, useHelmStore } from "../store/useHelmStore";
import { ChatPane } from "./ChatPane";
import { ResizeHandle, useResizablePane } from "./ResizeHandle";
import { ChatWelcome, useThreadRead } from "./ThreadMessages";
import { cx, useFloatingOverlay } from "./ui";

export interface AttachedAskPaneProps {
  targetKey: AttachedTargetKey;
  kind: AttachedTargetKind;
  tabId?: number;
  appId?: string;
  studioAppId?: string;
  sourceTitle: string;
  sourceUrl?: string;
  onClose: () => void;
}

/**
 * Attached right-hand Ask Helm side pane rendered directly beside an open Browser tab, Web App,
 * or Studio App. Backed by Helm's single canonical `AgentRuntime` + `ChatPane` (`ThreadMessages`
 * + `ActiveRunBar` + `Composer`).
 *
 * - Keeps the webpage/app visible alongside the AI conversation with zero duplicate sidebar rows.
 * - `↗ Open as chat` detaches the thread into standalone `Chats` and opens it full-width.
 * - On narrow viewports (e.g. 13" MacBook Air), temporarily auto-hides the persistent sidebar while
 *   mounted and restores it on close.
 */
export function AttachedAskPane({
  targetKey, kind, tabId, appId, studioAppId, sourceTitle, sourceUrl, onClose,
}: AttachedAskPaneProps) {
  const state = useHelmStore(useShallow((s) => ({
    record: s.attachedChats[targetKey],
    threads: s.threads,
    tasks: s.tasks,
    messages: s.messages,
    runs: s.runs,
    role: defaultRoleOf(s),
    call: s.call,
    attachThreadToTarget: s.attachThreadToTarget,
    detachAttachedThread: s.detachAttachedThread,
    selectAttachedThread: s.selectAttachedThread,
    setSidebarAutoHiddenForAsk: s.setSidebarAutoHiddenForAsk,
    popoutTarget: s.popoutTarget,
  })));

  const sidebarCollapsed = useSidebarPrefs((s) => s.collapsed);
  const pane = useResizablePane("attached-ask-pane", { defaultSize: 368, min: 300, max: 560 });
  const [creatingNew, setCreatingNew] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const switcherRef = useRef<HTMLDivElement>(null);
  useFloatingOverlay(switcherOpen);

  // Reset draft mode whenever the user switches to a different tab/app target.
  useEffect(() => {
    setCreatingNew(false);
    setSwitcherOpen(false);
  }, [targetKey]);

  useEffect(() => {
    if (!switcherOpen) return;
    const onDown = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) setSwitcherOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [switcherOpen]);

  // Narrow-viewport ergonomics: if keeping the persistent sidebar open would squeeze the page below 780px,
  // temporarily auto-hide the sidebar while Ask Helm is open and restore it on close.
  useEffect(() => {
    if (state.popoutTarget || typeof window === "undefined") return;
    const syncAutoHide = () => {
      const manuallyHidden = useSidebarPrefs.getState().collapsed;
      if (manuallyHidden) {
        state.setSidebarAutoHiddenForAsk(false);
        return;
      }
      state.setSidebarAutoHiddenForAsk(shouldAutoHideSidebarForAsk(window.innerWidth, 240, pane.size));
    };
    syncAutoHide();
    window.addEventListener("resize", syncAutoHide);
    return () => {
      window.removeEventListener("resize", syncAutoHide);
      useHelmStore.getState().setSidebarAutoHiddenForAsk(false);
    };
  }, [state.popoutTarget, sidebarCollapsed, pane.size, state.setSidebarAutoHiddenForAsk]);

  const activeThreadId = creatingNew ? undefined : state.record?.threadId;
  const activeThread = useMemo(
    () => (activeThreadId ? state.threads.find((t) => t.id === activeThreadId) : undefined),
    [state.threads, activeThreadId],
  );
  const tabThreads = useMemo(() => {
    const ids = state.record?.threadIds ?? [];
    return ids
      .map((id) => state.threads.find((t) => t.id === id))
      .filter((t): t is NonNullable<typeof t> => !!t);
  }, [state.record?.threadIds, state.threads]);

  const running = useMemo(
    () => !!activeThread && state.runs.some((run) => run.threadId === activeThread.id && !isTerminalRunStatus(run.status)),
    [activeThread, state.runs],
  );

  useThreadRead(activeThread?.id);

  const handleSend = async (
    content: string,
    opts: { delivery?: MessageDelivery; attachments?: Attachment[]; raw: string; messageId: MessageId },
  ) => {
    let threadId: ThreadId | undefined = activeThread?.id;
    if (!threadId) {
      const title = opts.raw.trim() || opts.attachments?.length
        ? draftChatTitle(opts.raw, undefined, opts.attachments)
        : (sourceTitle ? `Ask · ${sourceTitle}` : "New chat");
      const { thread } = await state.call("threads.create", {
        id: chatIdFor(opts.messageId),
        kind: "side_chat",
        title,
      });
      useHelmStore.setState((current) => ({ threads: upsert(current.threads, thread) }));
      state.attachThreadToTarget({
        targetKey,
        kind,
        ...(tabId !== undefined && { tabId }),
        ...(appId && { appId }),
        ...(studioAppId && { studioAppId }),
        threadId: thread.id,
        openPane: true,
        ...(sourceUrl && { sourceUrl }),
        ...(sourceTitle && { sourceTitle }),
      });
      threadId = thread.id;
      setCreatingNew(false);
    }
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

  const activeTask = activeThread?.taskId ? state.tasks.find((t) => t.id === activeThread.taskId) : undefined;
  const activeTitle = activeThread
    ? chatLabel(activeThread, earliestOwnerMessage(state.messages[activeThread.id]), activeTask).title
    : "Ask Helm";

  const ContextIcon = kind === "studio" ? Blocks : Globe;
  const attachedLabel = kind === "tab" ? "Attached to tab" : "Attached to app";

  return <>
    <ResizeHandle
      orientation="vertical"
      edge="start"
      size={pane.size}
      min={300}
      max={560}
      defaultSize={368}
      onResize={pane.setSize}
      onReset={pane.reset}
      onDraggingChange={pane.setDragging}
      label="Resize Ask Helm pane"
    />
    <aside
      data-attached-ask-pane={targetKey}
      style={{ width: pane.size }}
      className="flex min-h-0 shrink-0 flex-col border-l border-line bg-rail"
    >
      {/* 40px Header */}
      <div className="flex h-[40px] shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <div ref={switcherRef} className="relative flex min-w-0 items-center gap-1.5">
          <Sparkles size={13} className="shrink-0 text-info" />
          {tabThreads.length > 1 ? (
            <button
              type="button"
              onClick={() => setSwitcherOpen((v) => !v)}
              className="flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-[13px] font-semibold text-fg hover:bg-hover"
            >
              <span className="truncate">{creatingNew ? "New question" : activeTitle}</span>
              <ChevronDown size={11} className="shrink-0 text-fg-3" />
            </button>
          ) : (
            <span className="truncate text-[13px] font-semibold text-fg">Ask Helm</span>
          )}
          {switcherOpen && (
            <div className="absolute top-[calc(100%+6px)] left-0 z-50 flex w-[240px] flex-col gap-0.5 rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop">
              {tabThreads.map((t) => {
                const task = t.taskId ? state.tasks.find((item) => item.id === t.taskId) : undefined;
                const label = chatLabel(t, earliestOwnerMessage(state.messages[t.id]), task).title;
                const isSelected = !creatingNew && activeThread?.id === t.id;
                return <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setCreatingNew(false);
                    state.selectAttachedThread(targetKey, t.id);
                    setSwitcherOpen(false);
                  }}
                  className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", isSelected ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}
                >
                  <MessageSquare size={11} className="shrink-0 text-fg-3" />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                </button>;
              })}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeThread && (
            <>
              <button
                type="button"
                title="Start a new chat on this page"
                aria-label="New chat on this page"
                onClick={() => setCreatingNew(true)}
                className="icon-btn size-6 text-fg-3 hover:text-fg"
              >
                <Plus size={12} />
              </button>
              <button
                type="button"
                data-ask-open-as-chat
                title="Move to standalone Chats and open full-width"
                onClick={() => state.detachAttachedThread(activeThread.id, { openStandalone: true })}
                className="inline-flex h-[24px] items-center gap-1 rounded-[5px] border border-line bg-surface px-2 text-[11px] font-medium text-fg-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-fg"
              >
                <ArrowUpRight size={11} />
                <span>Open as chat</span>
              </button>
            </>
          )}
          <button
            type="button"
            data-ask-pane-close
            title="Hide Ask Helm (chat stays attached)"
            aria-label="Close Ask Helm pane"
            onClick={onClose}
            className="icon-btn size-6 text-fg-3 hover:text-fg"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* 34px Context Strip */}
      <div className="flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <ContextIcon size={12} className="shrink-0 text-fg-2" />
          <span className="truncate text-xs font-medium text-fg" title={sourceUrl ?? sourceTitle}>
            About {sourceTitle}
          </span>
        </div>
        <span className="shrink-0 text-[11px] text-fg-3">{attachedLabel}</span>
      </div>

      {/* Canonical ChatPane body */}
      <div className="flex min-h-0 flex-1 flex-col">
        {state.role ? (
          <ChatPane
            threadId={activeThread?.id}
            role={state.role}
            running={running}
            autoFocus
            autoAttachTabId={tabId}
            placeholder={`Ask about ${sourceTitle}…`}
            composerKey={activeThread?.id ?? `attached:${targetKey}:${creatingNew ? "new" : "init"}`}
            showMinimap={false}
            emptyState={
              <ChatWelcome slug={state.role.slug} title={`Ask about ${sourceTitle}`}>
                Your conversation stays attached here and won’t clutter Chats.
              </ChatWelcome>
            }
            send={handleSend}
          />
        ) : (
          <div className="grid flex-1 place-items-center p-4 text-center text-xs text-fg-3">
            Connect a model in Settings to ask Helm.
          </div>
        )}
      </div>
    </aside>
  </>;
}
