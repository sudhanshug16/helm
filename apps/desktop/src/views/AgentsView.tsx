import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Activity, Archive, ArchiveRestore, ArrowUpRight, Bell, Boxes, Brain, Check, CheckCheck, ChevronDown, ChevronUp, Filter, FolderOpen, GitBranch, GitPullRequest, Laptop, Link2, ListChecks, ListFilter, ListTodo, MessageSquare, Pencil, Plus, Search, Sparkles, SquareKanban, X } from "lucide-react";
import {
  chatPreview, draftChatTitle, earliestOwnerMessage, isCanonicalProjectThread, isPRReadyToShip, isTerminalRunStatus, searchSnippet,
  type Attachment, type Project, type ThreadSearchHit, type AgentRole, type RunOn, type Task, type Thread, type ThreadBulkAction, type ThreadId, type ThreadMessage, type MessageDelivery, type MessageId,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { CopyDebugLinkButton } from "../components/CopyDebugLinkButton";
import { selectLiveRun } from "../components/ActiveRunBar";
import { AgentForm } from "../components/AgentForm";
import { BrowseChat } from "../components/BrowseChat";
import { ChatSurface, ChatWelcome, composerDraftKey, useThreadRead, type StarterPrompt } from "../components/chat";
import { ConnectAiCard, useAiReadiness } from "../components/ConnectAiCard";
import { countLiveSessionItems, LiveSessionRail } from "../components/LiveSessionRail";
import { mattersForProject, ProjectContextPanel, useProjectMatters } from "../components/ProjectContextPanel";
import { ReadOnlyComposerBar } from "../components/ReadOnlyComposerBar";
import { ResizeHandle, useResizablePane } from "../components/ResizeHandle";
import { TaskDetailDrawer, TaskTopPanel } from "../components/TaskDetailDrawer";
import { TaskLinkPicker } from "../components/TaskLinkPicker";
import { TaskStatusMenu } from "../components/TaskStatusMenu";
import { ThreadLinksBar } from "../components/ThreadLinksBar";
import { cx, EmptyState, Pill, RoleAvatar, Segmented, Spinner, useAction, ViewHeader, type ComposerSeed } from "../components/ui";
import { T3StatusPill } from "../components/T3Status";
import { WaitingPill } from "../components/WaitingPill";
import { isWaiting, threadWaiting } from "../lib/attention";
import {
  bulkSummary, emptyChatSelection, pruneChatSelection, selectAllChats, toggleChatSelection, type ChatListFilter, type ChatSelection,
} from "../lib/chat-list";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { CHAT_SEARCH_DRAFT, clearDraft, getDraft, sendIdFor, useDraft } from "../lib/drafts";
import { chatIdFor, postMessage } from "../lib/post-message";
import { dateTime, latestRun, shortTime, taskStatuses } from "../lib/presentation";
import { computerName } from "../lib/pod-config";
import { runPause } from "../lib/run-place";
import { isT3WatchLive, liveT3ThreadIds, primaryT3Watch, t3WatchesForThread, t3WatchPhase, t3WatchShortLabel } from "../lib/t3-watches";
import { readyToSend } from "../lib/when-live";
import { linksForTask, linksForThread, visibleThreadLinks } from "../lib/thread-links";
import {
  autoTaskPanelPlacement,
  canDockTaskPanelRight,
  readTaskPanelDock,
  resolveTaskPanelPlacement,
  saveTaskPanelDock,
  shouldAutoExpandTaskHeader,
  TASK_HEADER_AUTO_EXPAND_HEIGHT,
  TASK_PANEL_DOCK_KEY,
  TASK_PANEL_MANUAL_SIDEBAR_MIN_WIDTH,
  TASK_PANEL_SIDEBAR_MIN_WIDTH,
  TASK_PANEL_TOP_MIN_HEIGHT,
  taskHeaderExpanded,
  toggleTaskPanelDock,
  type TaskPanelDockPreference,
  type TaskPanelPlacement,
} from "../lib/task-panel-layout";
import { applyEvent, defaultRoleOf, markThreadRead, upsert, useHelmStore } from "../store/useHelmStore";

export {
  autoTaskPanelPlacement,
  canDockTaskPanelRight,
  readTaskPanelDock,
  resolveTaskPanelPlacement,
  saveTaskPanelDock,
  shouldAutoExpandTaskHeader,
  TASK_HEADER_AUTO_EXPAND_HEIGHT,
  TASK_PANEL_DOCK_KEY,
  TASK_PANEL_MANUAL_SIDEBAR_MIN_WIDTH,
  TASK_PANEL_SIDEBAR_MIN_WIDTH,
  TASK_PANEL_TOP_MIN_HEIGHT,
  taskHeaderExpanded,
  toggleTaskPanelDock,
  type TaskPanelDockPreference,
  type TaskPanelPlacement,
};

/** Helm's main thread, or — before one exists — the most recently active chat. */
export function defaultThreadFor(threads: readonly Thread[]): Thread | undefined {
  return threads.find((thread) => thread.kind === "role_main")
    ?? [...threads].filter((thread) => thread.status === "active").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

type HelmCall = ReturnType<typeof useHelmStore.getState>["call"];

export type ChatActivityFilter = "all" | "clean";

export const ACTIVITY_FILTER_KEY = "helm.chat.activityFilter";

export function readActivityFilter(): ChatActivityFilter {
  try {
    return localStorage.getItem(ACTIVITY_FILTER_KEY) === "clean" ? "clean" : "all";
  } catch {
    return "all";
  }
}

export function saveActivityFilter(value: ChatActivityFilter): void {
  try {
    localStorage.setItem(ACTIVITY_FILTER_KEY, value);
  } catch { /* storage may be disabled */ }
}

/** Width & height of an element, tracked with ResizeObserver (SSR / before layout: sensible viewport defaults). */
function useElementSize<T extends HTMLElement>() {
  // A callback ref: the measured element may mount after this view does (e.g. once Helm is set up).
  const [node, setNode] = useState<T | null>(null);
  const [size, setSize] = useState(() =>
    typeof window === "undefined"
      ? { width: 1280, height: 1040 }
      : { width: window.innerWidth, height: Math.max(0, window.innerHeight - 44) },
  );
  useEffect(() => {
    if (!node) return;
    const sync = (width: number, height: number) => {
      if (width <= 0 && height <= 0) return;
      setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    const rect = node.getBoundingClientRect();
    sync(rect.width, rect.height);
    if (typeof ResizeObserver === "undefined") {
      const onResize = () => {
        const next = node.getBoundingClientRect();
        if (next.width > 0 || next.height > 0) sync(next.width, next.height);
        else sync(window.innerWidth, Math.max(0, window.innerHeight - 44));
      };
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry) sync(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, size] as const;
}

/**
 * A task-linked chat's title, doubling as the dropdown that expands / collapses the task panel at
 * the top of the chat: status, key, title, and (while collapsed) compact status + PR badges.
 */
export function LinkedTaskHeader({ task, title, expanded, onToggle }: { task?: Task; title: string; expanded: boolean; onToggle: () => void }) {
  const developerMode = useIsDeveloperMode();
  const label = expanded ? "Collapse task details" : "Expand task details";
  const pr = task?.pr;
  return <div className="flex min-w-0 items-center gap-1">
    {task ? <TaskStatusMenu task={task} size={13} className="-ml-1.5 -mr-2" /> : <SquareKanban size={13} className="shrink-0 text-fg-3" />}
    <button type="button" data-linked-task={task?.id ?? ""} aria-expanded={expanded} aria-label={label}
      title={task ? `${label} · ${task.key} ${task.title}` : label} onClick={onToggle}
      className={cx("group/task flex min-h-7 min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-hover", expanded && "bg-hover/60")}>
      <span className="shrink-0 font-mono text-xs text-fg-2">{task?.key ?? "Task"}</span>
      <span className="min-w-0 truncate text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{title}</span>
      {!expanded && task && <span className="hidden shrink-0 items-center gap-1.5 sm:flex">
        <Pill className="rounded-full px-2">{taskStatuses[task.status]}</Pill>
        {developerMode && pr && <Pill tone={isPRReadyToShip(pr) ? "ok" : "quiet"} className="rounded-full px-2 tnum"><GitPullRequest size={11} />#{pr.number}</Pill>}
      </span>}
      {expanded ? <ChevronUp size={14} className="shrink-0 text-fg-3 group-hover/task:text-fg-2" /> : <ChevronDown size={14} className="shrink-0 text-fg-3 group-hover/task:text-fg-2" />}
    </button>
  </div>;
}

/**
 * Create a side chat from a blank draft's first message and send that message (waking Helm):
 * titled from the typed text (or its first file), the thread and message land in the store right away.
 */
export async function startDraftChat(call: HelmCall, content: string, message = content, attachments: Attachment[] = [], messageId?: MessageId, runOn?: RunOn): Promise<Thread> {
  const { thread } = await call("threads.create", {
    ...(messageId && { id: chatIdFor(messageId) }), kind: "side_chat", title: draftChatTitle(content, undefined, attachments),
    ...(runOn && (runOn.only ? { pinnedPodId: runOn.podId } : { firstPodId: runOn.podId })),
  });
  useHelmStore.setState((state) => ({ threads: upsert(state.threads, thread) }));
  const sent = await postMessage(call, { threadId: thread.id, content: message, wake: true, ...(attachments.length ? { attachments } : {}), ...(messageId && { messageId }) });
  useHelmStore.setState((state) => applyEvent(state, { type: "message.created", message: sent }));
  return thread;
}

/**
 * Send the owner's message in an open chat. While Helm is running, `delivery` says whether it steers
 * the active run (`steer`) or queues after it (`followup`); omitted when idle.
 */
export async function sendChatMessage(call: HelmCall, threadId: ThreadId, content: string, opts?: { delivery?: MessageDelivery; attachments?: Attachment[]; messageId?: MessageId }): Promise<ThreadMessage> {
  const message = await postMessage(call, {
    threadId, content, wake: true, ...(opts?.delivery ? { delivery: opts.delivery } : {}), ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
    ...(opts?.messageId && { messageId: opts.messageId }),
  });
  useHelmStore.setState((state) => applyEvent(state, { type: "message.created", message }));
  return message;
}

/** Starter chips for an agent conversation with no messages yet. */
export const agentStarterPrompts: readonly StarterPrompt[] = [
  { label: "What needs my attention?", icon: Bell },
  { label: "Give me a status update", prompt: "Give me a quick status update on what you’re working on.", icon: Activity },
  { label: "Review my open tasks", prompt: "Review my open tasks and suggest what to tackle next.", icon: ListTodo },
];

/** Starter chips for a brand-new install with no chats or tasks yet. */
export const firstRunStarterPrompts: readonly StarterPrompt[] = [
  { label: "Plan my week", prompt: "Help me plan my week and pick the top priorities.", icon: Sparkles },
  { label: "Set a daily reminder", prompt: "Remind me every weekday at 9am to review my priorities.", icon: Bell },
  { label: "Build a quick tracker", prompt: "Build a simple tracker app for my current projects.", icon: Boxes },
];

/** Starter chips for a Project Context Chat with no messages yet. */
export const projectStarterPrompts: readonly StarterPrompt[] = [
  { label: "Summarize project context", prompt: "Summarize what you know about this project and its active priorities.", icon: Brain },
  { label: "Create a task", prompt: "Create a task in this project for ", icon: ListTodo },
  { label: "Remember a key detail", prompt: "Remember this for this project: ", icon: Sparkles },
];

function ChatCanvas({ canvasRef, role, thread, project, projectMemoryCount = 0, projectContextExpanded = false, loadingProjectMemories = false, onToggleProjectContext, onEditProject, onOpenProjectTask, draft = false, onFork, onForkThread, onUnarchive, isMain, onNewChat, onStarted, onStartDraft, linkedTask, taskExpanded = false, taskPlacement = "top", canDockTaskRight = true, onToggleTask, onToggleTaskPlacement, onOpenTaskSheet, onOpenTaskBoard, activityFilter, onToggleActivityFilter, sessionButton }: {
  canvasRef?: (node: HTMLElement | null) => void;
  role?: AgentRole; thread?: Thread; onFork: (message: ThreadMessage) => Promise<unknown>;
  /** The open project when viewing a Project Context Chat (`thread.projectId`). */
  project?: Project;
  projectMemoryCount?: number;
  projectContextExpanded?: boolean;
  loadingProjectMemories?: boolean;
  onToggleProjectContext?: () => void;
  onEditProject?: () => void;
  onOpenProjectTask?: (taskId: Task["id"]) => void;
  /** The open thread's task (`undefined` while it loads); the dropdown shows whenever `thread.taskId` is set. */
  linkedTask?: Task;
  /** The linked task's panel is expanded (at top or right sidebar). */
  taskExpanded?: boolean;
  /** Effective placement of the linked task panel (`top` vs `right` sidebar). */
  taskPlacement?: TaskPanelPlacement;
  canDockTaskRight?: boolean;
  onToggleTask?: () => void;
  onToggleTaskPlacement?: () => void;
  /** Open the linked task's full Board sheet. */
  onOpenTaskSheet?: () => void;
  /** Jump to the linked task on the Board. */
  onOpenTaskBoard?: () => void;
  /** Fork the whole (archived) thread into a fresh active side chat. */
  onForkThread: (thread: Thread) => Promise<unknown>;
  /** Restore the archived thread on screen. */
  onUnarchive: (thread: Thread) => Promise<unknown>;
  isMain: boolean; onNewChat: () => void; onStarted: (threadId: ThreadId) => void;
  /** A blank `+ New chat` draft: no thread yet; the first message creates and opens the side chat. */
  draft?: boolean;
  /** Send the draft's first message (`content` as typed, `message` with any attached tab context). */
  onStartDraft?: (content: string, message: string, attachments: Attachment[] | undefined, messageId: MessageId, runOn?: RunOn) => Promise<boolean>;
  activityFilter: ChatActivityFilter;
  onToggleActivityFilter: () => void;
  sessionButton?: ReactNode;
}) {
  const { call, callSystem, messageId } = useHelmStore(useShallow((state) => ({
    call: state.call, callSystem: state.callSystem, messageId: state.messageId,
  })));
  const developerMode = useIsDeveloperMode();
  const [seed, setSeed] = useState<ComposerSeed>();
  const [pendingSetupSend, setPendingSetupSend] = useState<{
    raw: string; content: string; attachments?: Attachment[]; messageId: MessageId; runOn?: RunOn;
  } | null>(null);
  const { readiness: aiReadiness } = useAiReadiness(Boolean(draft || !thread));
  const noAiReady = Boolean((draft || !thread) && aiReadiness && !aiReadiness.ready);
  const hasExistingWork = useHelmStore((s) => s.tasks.length > 0 || s.threads.some((t) => t.kind !== "system_internal"));
  const firstMessage = useHelmStore(s => thread && earliestOwnerMessage(s.messages[thread.id]));
  // Helm's own run only: the Composer steers it. T3 Code work keeps going on its own.
  const liveRun = useHelmStore((state) => (thread ? selectLiveRun(thread.id)(state) : undefined));
  const livePause = useHelmStore(useShallow((state) => runPause(state, liveRun)));
  const running = Boolean(liveRun);
  const activelyWorking = running && !livePause;
  const t3Watch = useHelmStore((state) => draft || !developerMode ? undefined : primaryT3Watch(t3WatchesForThread(state, thread?.id)));
  const t3Live = developerMode && !!t3Watch && isT3WatchLive(t3Watch);
  const hasVisibleLinks = useHelmStore((state) => {
    if (!thread || draft) return false;
    const links = thread.taskId
      ? linksForTask(state.threadLinks, state.threads, thread.taskId, thread.id)
      : linksForThread(state.threadLinks, thread.id);
    return visibleThreadLinks(links, developerMode).length > 0;
  });
  useThreadRead(thread?.id);
  const taskId = draft ? undefined : thread?.taskId;
  const archived = thread?.status === "archived";
  const isPrimaryTaskChat = Boolean(linkedTask && thread && (thread.kind === "task_thread" || linkedTask.threadId === thread.id));
  const rawTitle = draft ? "New chat" : project ? project.name : isMain || !thread ? "Chat"
    : isPrimaryTaskChat && linkedTask ? linkedTask.title
    : chatPreview({ thread, firstOwnerMessage: firstMessage, task: linkedTask }).title;
  const title = taskId && linkedTask && rawTitle.startsWith(`${linkedTask.key}: `)
    ? rawTitle.slice(linkedTask.key.length + 2)
    : rawTitle;
  const showTaskPanel = Boolean(taskId && onToggleTask && taskExpanded);
  const showProjectPanel = Boolean(project && projectContextExpanded);
  const taskDockedTop = showTaskPanel && taskPlacement === "top";
  const taskDockedRight = showTaskPanel && taskPlacement === "right";
  /** First message to an agent with no chat yet: opens its main thread and wakes it. */
  const startChat = async (content: string, attachments: Attachment[] | undefined, messageId: MessageId) => {
    if (!role) return;
    const { threadId } = await callSystem("run.dispatch", { agent: role.id, content, messageId, ...(attachments?.length ? { attachments } : {}) });
    const { items } = await call("threads.list", { limit: 100, includeQuestions: true });
    useHelmStore.setState((state) => ({ threads: items.reduce(upsert, state.threads) }));
    onStarted(threadId as ThreadId);
  };
  const draftKey = composerDraftKey(thread?.id, thread?.id ?? (draft ? "draft" : role?.id));
  const sendAfterSetup = useCallback(async () => {
    const queued = pendingSetupSend;
    const typed = draftKey ? getDraft(draftKey)?.trim() : undefined;
    if (!queued && !typed) return;
    setPendingSetupSend(null);
    if (draftKey) clearDraft(draftKey);
    const raw = queued?.raw ?? typed!;
    const content = queued?.content ?? typed!;
    const attachments = queued?.attachments;
    const msgId = queued?.messageId ?? sendIdFor(draftKey, "message", [content, attachments ?? [], false]);
    if (draft && onStartDraft) {
      await onStartDraft(raw, content, attachments, msgId, queued?.runOn);
    } else if (!thread) {
      await startChat(content, attachments, msgId);
    }
  }, [pendingSetupSend, draftKey, draft, onStartDraft, thread, startChat]);
  // A new chat is there before the agent is known, and looks the same after.
  const starterChips = hasExistingWork ? agentStarterPrompts : firstRunStarterPrompts;
  const welcome = (role || draft) && (noAiReady
    ? <ConnectAiCard mode="setup" role={role} pendingMessage={pendingSetupSend?.raw} onReady={sendAfterSetup} />
    : project
      ? <ChatWelcome slug={role?.slug} title={project.name}
        prompts={thread?.status === "archived" ? undefined : projectStarterPrompts} onPrompt={(text) => setSeed({ text, nonce: Date.now() })}>
        {project.description || "Ask anything about this project, remember key details, or spin off tracked tasks."}
      </ChatWelcome>
      : <ChatWelcome slug={role?.slug} title="How can I help?"
        prompts={thread?.status === "archived" ? undefined : starterChips} onPrompt={(text) => setSeed({ text, nonce: Date.now() })}
        footer={!thread && !draft && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs text-fg-3" onClick={onNewChat}><Plus size={12} /> New chat</button>}>
        Ask a question, pick up a project or start something new.
      </ChatWelcome>);
  const taskPanelNode = showTaskPanel && taskId && onToggleTask ? (
    <TaskTopPanel
      key={taskId}
      id={taskId}
      initial={linkedTask}
      placement={taskPlacement}
      canDockRight={canDockTaskRight}
      onTogglePlacement={onToggleTaskPlacement}
      onCollapse={onToggleTask}
      onOpenSheet={onOpenTaskSheet}
      onOpenBoard={onOpenTaskBoard}
      linkedThread={thread}
    />
  ) : null;
  const chatBody = role || draft ? <ChatSurface size="full" threadId={thread?.id} taskId={thread?.taskId} role={role} running={activelyWorking} archived={archived}
    autoFocus seed={seed} onFork={thread ? onFork : undefined} focusMessageId={messageId} emptyState={welcome}
    docked={taskDockedTop || showProjectPanel}
    hideRoutineTools={activityFilter === "clean"}
    centeredWelcome={draft}
    belowWelcome={draft ? <BrowseChat draftKey={composerDraftKey(undefined, "draft")!} /> : undefined}
    readOnlyBar={archived && thread ? <ReadOnlyComposerBar kind="archived" forkLabel="Fork to new chat"
      onFork={() => onForkThread(thread)} onUnarchive={() => onUnarchive(thread)} /> : undefined}
    placeholder={archived ? "This chat is archived" : "Message Helm…"}
    composerKey={thread?.id ?? (draft ? "draft" : role?.id)}
    composerDataAttrs={thread ? undefined : { "data-start-chat": draft ? undefined : "", "data-draft-chat": draft ? "" : undefined }}
    send={(content, opts) => {
      if (!thread && noAiReady) {
        setPendingSetupSend({ raw: opts.raw, content, attachments: opts.attachments, messageId: opts.messageId, runOn: opts.runOn });
        return Promise.resolve(false);
      }
      return thread ? sendChatMessage(call, thread.id, content, opts)
        : draft && onStartDraft ? onStartDraft(opts.raw, content, opts.attachments, opts.messageId, opts.runOn) : startChat(content, opts.attachments, opts.messageId);
    }} />
    : <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto">
      <EmptyState icon={MessageSquare} title="Chat">Connect Helm to start chatting.</EmptyState>
    </div>;
  return <section ref={canvasRef} data-chat-canvas className="flex min-h-0 min-w-0 flex-1 flex-col">
    {!draft && <header className={cx("@container flex h-[44px] min-w-0 shrink-0 items-center gap-2 overflow-hidden px-4", (hasVisibleLinks || (!taskDockedTop && !showProjectPanel)) && "border-b border-line")}>
      {project
        ? <FolderOpen size={15} strokeWidth={1.9} className="shrink-0" style={{ color: project.color }} aria-hidden />
        : <RoleAvatar slug={role?.slug} live={activelyWorking || t3Live} />}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {project ? <>
          <h2 className="flex min-w-0 shrink items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-fg">
            <span className="truncate">{project.name}</span>
          </h2>
          {onToggleProjectContext && (
            <button
              type="button"
              data-project-context-toggle={project.id}
              aria-expanded={projectContextExpanded}
              onClick={onToggleProjectContext}
              title={projectContextExpanded ? "Hide project context & memories" : "Show project context & memories"}
              className={cx(
                "inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-2xs font-medium transition-colors",
                projectContextExpanded
                  ? "border-line-2 bg-active text-fg"
                  : "border-line bg-surface text-fg-2 hover:border-line-2 hover:bg-hover hover:text-fg",
              )}
            >
              <span>Context · {projectMemoryCount} {projectMemoryCount === 1 ? "memory" : "memories"}</span>
              {projectContextExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
          )}
          {onEditProject && (
            <button
              type="button"
              data-edit-project={project.id}
              aria-label={`Edit project ${project.name}`}
              title={`Edit ${project.name}`}
              onClick={onEditProject}
              className="icon-btn size-7 shrink-0"
            >
              <Pencil size={12} />
            </button>
          )}
        </> : taskId && onToggleTask
          ? <h2 className="flex min-w-0 shrink"><LinkedTaskHeader task={linkedTask} title={title} expanded={taskExpanded} onToggle={onToggleTask} /></h2>
          : <h2 className="flex min-w-0 shrink items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-fg">
            <span className="truncate">{title}</span>
          </h2>}
        {thread?.handoff && thread.parentThreadId && <button className="btn btn-ghost text-xs" onClick={() => useHelmStore.getState().openThread(thread.parentThreadId!)}>Back to conversation</button>}
      </div>
      {livePause ? (
        <Pill tone="warn" data-chat-status="waiting" className="rounded-full px-2" title={livePause.why}>
          <span className={cx("size-1.5 rounded-full bg-warn", livePause.checking && "animate-pulse")} />
          {livePause.computer ? `Waiting for ${livePause.computer}` : "Waiting"}
        </Pill>
      ) : activelyWorking ? (
        <Pill tone="info" data-chat-status="working" className="rounded-full px-2"><span className="size-1.5 animate-pulse rounded-full bg-info" />Working</Pill>
      ) : null}
      {developerMode && t3Watch && <T3StatusPill watch={t3Watch} attrs={{ "data-chat-t3-status": t3WatchPhase(t3Watch) }}
        label={t3WatchPhase(t3Watch) === "running" ? "T3 running" : undefined} />}
      {thread?.status === "archived" && <Pill>Archived</Pill>}
      <div className="ml-1 flex shrink-0 items-center gap-0.5">
        <button type="button" data-activity-filter={activityFilter} aria-pressed={activityFilter === "clean"}
          title={activityFilter === "clean"
            ? "Activity: Clean (routine completed steps hidden) — click to show all"
            : "Activity: All (showing every step) — click to hide routine steps"}
          onClick={onToggleActivityFilter}
          className={cx("btn btn-ghost h-7 gap-1 px-2 text-xs",
            activityFilter === "clean" ? "bg-info-soft text-info hover:bg-info-soft hover:text-info" : "text-fg-2")}>
          <ListFilter size={12} />
          <span className="hidden @[560px]:inline">Activity</span>
          <span className="text-2xs opacity-75">{activityFilter === "clean" ? "Clean" : "All"}</span>
        </button>
        {thread?.kind === "side_chat" && !thread.taskId && !thread.projectId && !archived && <TaskLinkPicker threadId={thread.id} label="Link task"
          className="btn btn-ghost h-7 gap-1 px-2 text-xs text-fg-2"><Link2 size={12} /><span className="hidden @[600px]:inline">Link task</span></TaskLinkPicker>}
        {thread && !hasVisibleLinks && (
          <ThreadLinksBar threadId={thread.id} taskId={thread.taskId ?? undefined} compact align="right" className="ml-0.5" />
        )}
        {thread && <CopyDebugLinkButton target={{ kind: "thread", threadId: thread.id }} />}
        {sessionButton}
      </div>
    </header>}
    {thread && !draft && hasVisibleLinks && (
      <div
        data-chat-links-bar
        className="flex shrink-0 items-center border-b border-line bg-[color-mix(in_srgb,var(--c-rail)_35%,transparent)] px-4 py-1.5"
      >
        <ThreadLinksBar threadId={thread.id} taskId={thread.taskId ?? undefined} compact />
      </div>
    )}
    {project && onToggleProjectContext && onEditProject && onOpenProjectTask && (
      <ProjectContextPanel
        project={project}
        expanded={projectContextExpanded}
        loadingMemories={loadingProjectMemories}
        onCollapse={onToggleProjectContext}
        onEditProject={onEditProject}
        onOpenTask={onOpenProjectTask}
      />
    )}
    <div
      data-chat-task-split={taskDockedRight ? "right" : "top"}
      className={cx("flex min-h-0 min-w-0 flex-1", taskDockedRight ? "flex-row-reverse" : "flex-col")}
    >
      {taskPanelNode}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{chatBody}</div>
    </div>
  </section>;
}

export function chatPeriod(timestamp: string, now = new Date()) {
  const boundary = new Date(now);
  boundary.setHours(0, 0, 0, 0);
  const time = Date.parse(timestamp);
  if (time >= boundary.getTime()) return "Today";
  boundary.setDate(boundary.getDate() - 1);
  if (time >= boundary.getTime()) return "Yesterday";
  boundary.setDate(boundary.getDate() - 5);
  return time >= boundary.getTime() ? "Previous 7 days" : "Older";
}

const CHECKBOX = "grid size-3.5 place-items-center rounded-[4px] border transition-colors";

/** The 14px multi-select checkbox (filled when checked, a dash when partly checked). */
function SelectBox({ checked, mixed = false }: { checked: boolean; mixed?: boolean }) {
  return <span aria-hidden className={cx(CHECKBOX, checked || mixed ? "border-primary bg-primary text-primary-ink" : "border-line-2 bg-field")}>
    {checked ? <Check size={10} strokeWidth={3} /> : mixed && <span className="h-[2px] w-2 rounded-full bg-current" />}
  </span>;
}

const busyIcon = (running: ThreadBulkAction | undefined, kind: ThreadBulkAction, icon: ReactNode) => running === kind ? <Spinner size={12} /> : icon;

/**
 * The compact bar under the Chats filter: `Select` + `Mark all read` normally; the selection header
 * (`N selected`, `Select all (N)`, `Done`) while selecting.
 */
export function ChatListToolbar({ selecting, total, selectedCount, unread, busy, running, onSelect, onDone, onSelectAll, onMarkAllRead }: {
  selecting: boolean;
  /** Rows in the view (every filtered result, not just the rendered page). */
  total: number;
  selectedCount: number;
  /** Unread chats `Mark all read` would clear (0 hides it). */
  unread: number;
  busy: boolean;
  running?: ThreadBulkAction;
  onSelect: () => void;
  onDone: () => void;
  onSelectAll: (all: boolean) => void;
  onMarkAllRead: () => void;
}) {
  const allSelected = total > 0 && selectedCount === total;
  return <div data-chat-toolbar data-selecting={selecting || undefined} className="flex h-7 items-center gap-1">
    {selecting ? <>
      <button type="button" role="checkbox" aria-checked={allSelected ? true : selectedCount ? "mixed" : false}
        aria-label={allSelected ? "Clear selection" : "Select all chats"} className="grid size-7 place-items-center rounded-md hover:bg-hover"
        onClick={() => onSelectAll(!allSelected)}>
        <SelectBox checked={allSelected} mixed={!allSelected && selectedCount > 0} />
      </button>
      <span data-selected-count className="tnum text-xs font-medium text-fg-2">{selectedCount} selected</span>
      {!allSelected && total > 0 && <button type="button" className="btn btn-ghost h-7 px-2 text-xs" title="Select every chat in this view"
        onClick={() => onSelectAll(true)}>Select all ({total})</button>}
      <button type="button" className="btn btn-ghost ml-auto h-7 px-2 text-xs" title="Leave selection (Esc)" onClick={onDone}><X size={12} /> Done</button>
    </> : <>
      <button type="button" className="btn btn-ghost h-7 px-2 text-xs text-fg-3" disabled={!total}
        title="Select chats to mark read or archive in one go" onClick={onSelect}><ListChecks size={12} /> Select</button>
      {unread > 0 && <button type="button" data-mark-all-read className="btn btn-ghost ml-auto h-7 px-2 text-xs" disabled={busy}
        title={`Mark ${unread} unread ${unread === 1 ? "chat" : "chats"} read`}
        onClick={onMarkAllRead}>{busyIcon(running, "mark_read", <CheckCheck size={12} />)} Mark all read</button>}
    </>}
  </div>;
}

/** Pinned to the bottom of the All chats page while chats are selected: Mark read + Archive, or Unarchive in `Archived`. */
export function ChatMassActionBar({ filter, count, canMarkRead, canArchive, busy, running, onAction }: {
  filter: ChatListFilter; count: number; canMarkRead: boolean; canArchive: boolean; busy: boolean; running?: ThreadBulkAction;
  onAction: (action: ThreadBulkAction) => void;
}) {
  return <div data-chat-mass-actions role="toolbar" aria-label="Selected chats"
    className="flex shrink-0 items-center gap-1.5 border-t border-line bg-rail px-2.5 py-2 animate-fade-in">
    <span className="tnum mr-auto text-xs text-fg-2">{count} {count === 1 ? "chat" : "chats"}</span>
    {filter === "archived"
      ? <button type="button" className="btn h-7 px-2 text-xs" disabled={busy} onClick={() => onAction("unarchive")}>
        {busyIcon(running, "unarchive", <ArchiveRestore size={12} />)} Unarchive</button>
      : <>
        <button type="button" className="btn h-7 px-2 text-xs" disabled={busy || !canMarkRead}
          title={canMarkRead ? undefined : "No unread chats selected"} onClick={() => onAction("mark_read")}>
          {busyIcon(running, "mark_read", <Check size={12} />)} Mark read</button>
        <button type="button" className="btn h-7 px-2 text-xs" disabled={busy || !canArchive} onClick={() => onAction("archive")}>
          {busyIcon(running, "archive", <Archive size={12} />)} Archive</button>
      </>}
  </div>;
}

export function AgentsView() {
  const { role, roles, threads, threadId, openThread, openTask, openChat, call, tasks, projects, matters, openProjectModal, session, secretRequests, runs, t3Watches,
    filter, setFilter, bulkUpdateThreads, unarchiveThread, notify, draft, startNewChat, connecting,
    listPage, computers, pods, podNames, podConfig, origin, connectedPodId, checkingRuns } = useHelmStore(useShallow((state) => ({
    role: defaultRoleOf(state), roles: state.roles, threads: state.threads, threadId: state.threadId,
    openThread: state.openThread, openTask: state.openTask, openChat: state.openChat, call: state.call,
    tasks: state.tasks, projects: state.projects, matters: state.matters, openProjectModal: state.openProjectModal, session: state.session,
    secretRequests: state.secretRequests, runs: state.runs, t3Watches: state.t3Watches,
    filter: state.chatListFilter, setFilter: state.setChatListFilter,
    bulkUpdateThreads: state.bulkUpdateThreads, unarchiveThread: state.unarchiveThread, notify: state.notify,
    draft: state.chatDraft, startNewChat: state.startNewChat,
    /** Only New Chat shows then, without what helmd knows. */
    connecting: state.mode !== "live",
    /** `#history`: the All chats list is the whole page. */
    listPage: state.chatHistoryOpen,
    computers: state.computers, pods: state.pods, podNames: state.podNames, podConfig: state.podConfig,
    origin: state.origin, connectedPodId: state.connectedPodId, checkingRuns: state.checkingRuns,
  })));
  const developerMode = useIsDeveloperMode();
  const [projectContextOverride, setProjectContextOverride] = useState<{ threadId: ThreadId; expanded: boolean }>();
  const [showSession, setShowSession] = useState(false);
  const sessionPane = useResizablePane("chat-session-rail", { defaultSize: 280, min: 220, max: 460 });
  const [activityFilter, setActivityFilter] = useState<ChatActivityFilter>(readActivityFilter);
  const toggleActivityFilter = () => setActivityFilter((prev) => {
    const next: ChatActivityFilter = prev === "clean" ? "all" : "clean";
    saveActivityFilter(next);
    return next;
  });
  /**
   * The owner's expand / collapse of a chat's linked task panel. It only applies to the chat it was
   * made in: switching chats falls back to the height-aware default.
   */
  const [taskOverride, setTaskOverride] = useState<{ threadId: ThreadId; expanded: boolean }>();
  const [taskDockPref, setTaskDockPref] = useState<TaskPanelDockPreference>(readTaskPanelDock);
  /** The chat whose linked task is open as the full Board sheet. */
  const [sheetFor, setSheetFor] = useState<ThreadId>();
  const [canvasRef, canvasSize] = useElementSize<HTMLElement>();
  const [modal, setModal] = useState(false);
  const [search, setSearch] = useDraft(CHAT_SEARCH_DRAFT);
  const [projectFilter, setProjectFilter] = useState<string>("");
  const [computerFilter, setComputerFilter] = useState<string>("");
  const [stateFilter, setStateFilter] = useState<"" | "working" | "waiting" | "failed" | "unread">("");
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!filterMenuOpen) return;
    const onPointerDown = (event: globalThis.MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(event.target as Node)) setFilterMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setFilterMenuOpen(false); };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onPointerDown); document.removeEventListener("keydown", onKey); };
  }, [filterMenuOpen]);
  const query = search.trim().toLowerCase();
  const [matches, setMatches] = useState<{ query: string; hits: ThreadSearchHit[]; failed?: boolean }>();
  const [limit, setLimit] = useState(60);
  // Multi-select: `selecting` shows checkboxes on every row; rows toggle instead of opening.
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<ChatSelection>(emptyChatSelection);
  const [running, setRunning] = useState<ThreadBulkAction>();
  const list = useRef<HTMLDivElement>(null);
  const messages = useHelmStore(s => s.messages);
  const exitSelection = () => { setSelecting(false); setSelection(emptyChatSelection); };
  useEffect(() => {
    setLimit(60);
    if (list.current) list.current.scrollTop = 0;
  }, [query, filter, projectFilter, computerFilter, stateFilter]);
  // A selection belongs to one view: switching Recent / Unread / Archived starts over.
  useEffect(() => exitSelection(), [filter]);
  // Escape leaves the selection, then clears the search.
  useEffect(() => {
    if (!listPage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !(selecting || search)) return;
      event.preventDefault();
      if (selecting) exitSelection();
      else setSearch("");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [listPage, selecting, search, setSearch]);
  useEffect(() => {
    setMatches(undefined);
    if (!query || !listPage) return;
    let ignore = false;
    const timer = setTimeout(() => {
      void call("threads.search", { query, limit: 30 }).then(({ items }) => {
        if (!ignore) setMatches({ query, hits: items });
      }).catch(() => { if (!ignore) setMatches({ query, hits: [], failed: true }); });
    }, 250);
    return () => { ignore = true; clearTimeout(timer); };
  }, [query, call, session, listPage]);
  const action = useAction();
  const bulk = useAction();
  // Helm is the one agent: every chat (main, side, task, legacy) is Helm's, so selection never filters by role.
  const main = threads.find(t => t.kind === "role_main");
  // A `+ New chat` draft has no thread until its first message is sent.
  const current = draft ? undefined : (threadId ? threads.find((thread) => thread.id === threadId) : undefined)
    ?? defaultThreadFor(threads.filter(t => !t.handoff && t.kind !== "system_internal"));
  const activeProject = current?.projectId ? projects.find((project) => project.id === current.projectId) : undefined;
  const { loading: loadingProjectMemories } = useProjectMatters(activeProject?.id);
  const projectMemoryCount = activeProject ? mattersForProject(matters, activeProject.id).length : 0;
  const currentMessageCount = current ? (messages[current.id]?.length ?? 0) : 0;
  const projectContextExpanded = Boolean(
    activeProject && current && (
      projectContextOverride?.threadId === current.id
        ? projectContextOverride.expanded
        : currentMessageCount === 0
    ),
  );
  const toggleProjectContext = () => {
    if (!current || !activeProject) return;
    setProjectContextOverride({ threadId: current.id, expanded: !projectContextExpanded });
  };
  const pending = { secretRequests };
  const linkedTaskId = current?.taskId;
  const linkedTask = useHelmStore((state) => linkedTaskId ? state.tasks.find((task) => task.id === linkedTaskId)
    ?? state.history.shipped?.find((task) => task.id === linkedTaskId) ?? state.history.archived?.find((task) => task.id === linkedTaskId) : undefined);
  const taskPlacement = resolveTaskPanelPlacement(taskDockPref, canvasSize.width, canvasSize.height);
  const canDockTaskRight = canDockTaskPanelRight(canvasSize.width);
  const taskExpanded = !!linkedTaskId && taskHeaderExpanded(
    current && taskOverride?.threadId === current.id ? taskOverride.expanded : null,
    canvasSize.height,
    taskPlacement,
    canvasSize.width,
  );
  const toggleTaskPlacement = () => setTaskDockPref((prev) => {
    const next = toggleTaskPanelDock(prev, canvasSize.width, canvasSize.height);
    saveTaskPanelDock(next);
    return next;
  });
  const sheetOpen = !!current && !!linkedTaskId && sheetFor === current.id;
  // The header shows the task's key: fetch a linked task the store doesn't hold yet (e.g. Board never opened).
  useEffect(() => {
    if (linkedTaskId && !useHelmStore.getState().tasks.some((task) => task.id === linkedTaskId)) void useHelmStore.getState().loadTask(linkedTaskId).catch(() => {});
  }, [linkedTaskId]);
  const setTaskExpanded = (thread: Thread, expanded: boolean) => setTaskOverride({ threadId: thread.id, expanded });
  const toggleTask = () => { if (current) setTaskExpanded(current, !taskExpanded); };
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const projectByIdMap = new Map(projects.map(project => [project.id, project]));
  const liveHelmThreads = new Set<string>(runs.filter((run) => !isTerminalRunStatus(run.status)).map((run) => run.threadId));
  const t3LiveSet = developerMode ? liveT3ThreadIds({ t3Watches }) : new Set<string>();
  const liveThreads = new Set<string>(liveHelmThreads);
  for (const id of t3LiveSet) liveThreads.add(id);
  const hits = new Map((matches?.query === query ? matches.hits : []).map(hit => [hit.threadId, hit]));
  const previewOf = (t: Thread) => chatPreview({
    thread: t,
    firstOwnerMessage: earliestOwnerMessage(messages[t.id]),
    task: t.taskId ? taskById.get(t.taskId) : undefined,
    runs,
    secretRequests,
  });
  const terms = query.split(/\s+/).filter(Boolean);
  const listed = threads.filter(t => !t.handoff && t.id !== main?.id);
  const activeTotal = listed.filter(t => t.status !== "archived").length;
  const unreadTotal = listed.filter(t => t.status !== "archived" && t.unreadCount > 0).length;
  const archivedTotal = listed.filter(t => t.status === "archived").length;
  const pauseCtx = { computers, connectedPodId, checkingRuns, threads, roles, pods, podNames, podConfig, origin };
  const activeProjectsList = projects.filter((p) => !p.archivedAt).sort((a, b) => a.name.localeCompare(b.name));
  const computerOptions = computers.map((c) => ({ podId: c.podId, label: computerName(c.podId, pauseCtx) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const threadProjectId = (t: Thread) => t.projectId ?? (t.taskId ? taskById.get(t.taskId)?.projectId : undefined);
  const threadComputerId = (t: Thread) => t.pinnedPodId ?? t.firstPodId ?? latestRun(runs, t.id)?.podId;
  const hasFacetFilter = Boolean(projectFilter || computerFilter || stateFilter);
  const results = listed.filter(t => {
    if (filter === "archived" ? t.status !== "archived" : t.status === "archived") return false;
    if (filter === "unread" && !t.unreadCount) return false;
    if (projectFilter) {
      const pid = threadProjectId(t);
      if (projectFilter === "__none__" ? Boolean(pid) : pid !== projectFilter) return false;
    }
    if (computerFilter && threadComputerId(t) !== computerFilter) return false;
    if (stateFilter) {
      const preview = previewOf(t);
      const liveRun = runs.find((run) => run.threadId === t.id && !isTerminalRunStatus(run.status));
      const paused = Boolean(liveRun && runPause(pauseCtx, liveRun));
      const isBlocked = isWaiting(threadWaiting(pending, t)) || paused;
      if (stateFilter === "working" && !(liveThreads.has(t.id) && !paused)) return false;
      if (stateFilter === "waiting" && !isBlocked) return false;
      if (stateFilter === "failed" && preview.status !== "failed") return false;
      if (stateFilter === "unread" && !t.unreadCount) return false;
    }
    if (!query || hits.has(t.id)) return true;
    const task = t.taskId && taskById.get(t.taskId);
    const text = [t.title, previewOf(t).title, task?.key, task?.title].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // A chat that waits for the owner must stay reachable even when it is older than the first page.
  const waiting = new Set(results.filter(t => isWaiting(threadWaiting(pending, t))).map(t => t.id));
  if (waiting.size) results.sort((a, b) => Number(waiting.has(b.id)) - Number(waiting.has(a.id)));
  const groups = new Map<string, Thread[]>();
  const now = new Date();
  for (const t of results.slice(0, limit)) {
    const group = waiting.has(t.id) ? "Needs you" : chatPeriod(t.updatedAt, now);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(t);
  }

  // Selection only ever covers rows in this view (search narrowing or an archive drops the rest).
  const order = results.map(t => t.id);
  const selected = pruneChatSelection(selection, order);
  const selectedThreads = results.filter(t => selected.ids.has(t.id));
  // `Mark all read` clears every unread chat in the view, the main thread included when it shows here.
  const markAllIds = filter === "archived" ? [] : [
    ...(main && main.status !== "archived" && main.unreadCount > 0 ? [main.id] : []), ...results.filter(t => t.unreadCount > 0).map(t => t.id),
  ];
  const toggle = (id: ThreadId, shift: boolean) => {
    setSelecting(true);
    setSelection(previous => toggleChatSelection(pruneChatSelection(previous, order), id, order, shift));
  };
  const select = (thread?: Thread) => {
    if (thread) openThread(thread.id, thread.id === main?.id ? undefined : hits.get(thread.id)?.messageId);
    else openChat();
  };
  const runBulk = (ids: readonly ThreadId[], kind: ThreadBulkAction) => void bulk.run(async () => {
    setRunning(kind);
    try {
      const { updated } = await bulkUpdateThreads(ids, kind);
      exitSelection();
      notify(updated ? bulkSummary(kind, updated) : "Nothing to update");
    } finally {
      setRunning(undefined);
    }
  });
  /** Show a freshly created chat (this also leaves any draft). */
  const showCreated = (thread: Thread) => {
    setSearch("");
    setFilter("active");
    if (list.current) list.current.scrollTop = 0;
    select(thread);
  };
  const createSide = async (title: string, source?: Thread, message?: ThreadMessage) => {
    if (!role) return;
    const { thread } = await call("threads.create", {
      kind: "side_chat", title, taskId: source?.taskId, parentThreadId: source?.id, branchFromMessageId: message?.id,
    });
    useHelmStore.setState((s) => ({ threads: upsert(s.threads, thread) }));
    showCreated(thread);
  };
  /** First message from a blank `+ New chat` draft: create the side chat titled from it, send it, open it. False: it stays in the field. */
  const startDraft = async (content: string, message: string, attachments: Attachment[] | undefined, messageId: MessageId, runOn?: RunOn) => {
    if (!await readyToSend()) return false;
    showCreated(await startDraftChat(call, content, message, attachments, messageId, runOn));
    return true;
  };
  const unarchive = async (thread: Thread) => {
    await unarchiveThread(thread.id);
    notify(bulkSummary("unarchive", 1));
  };
  // Stable identity so memoized transcript rows don't re-render on every store update.
  const forkSource = useRef({ current, role, createSide });
  forkSource.current = { current, role, createSide };
  const fork = useCallback((message: ThreadMessage) => {
    const { current: source, role: owner, createSide: create } = forkSource.current;
    return create(`Branch · ${source?.title || owner?.name}`, source, message);
  }, [forkSource]);
  const sideItem = (thread: Thread) => {
    const task = thread.taskId && taskById.get(thread.taskId);
    const threadProject = thread.projectId ? projectByIdMap.get(thread.projectId) : undefined;
    const checked = selected.ids.has(thread.id);
    const waiting = threadWaiting(pending, thread);
    const blocked = isWaiting(waiting);
    const { title, source, status: previewStatus } = previewOf(thread);
    const hitSnippet = hits.get(thread.id)?.snippet;
    const excerpt = !source && hitSnippet ? searchSnippet(hitSnippet, terms, 140) : "";
    const closeLabel = thread.autoArchiveOnTaskLand && thread.status === "active"
      ? (task ? `Closes with ${task.key}` : "Closes when done")
      : undefined;
    const secondary = excerpt || [source, threadProject && threadProject.name, task?.key, closeLabel].filter(Boolean).join(" · ");
    const Icon = threadProject ? FolderOpen : thread.parentThreadId ? GitBranch : thread.kind === "task_thread" ? ListTodo : MessageSquare;
    const archived = thread.status === "archived";
    const rowLiveRun = runs.find((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status));
    const rowPause = rowLiveRun ? runPause(pauseCtx, rowLiveRun) : undefined;
    const live = liveThreads.has(thread.id) && !rowPause;
    const failed = !live && !rowPause && previewStatus === "failed";
    const t3 = developerMode ? primaryT3Watch(t3WatchesForThread({ t3Watches }, thread.id)) : undefined;
    const t3Phase = t3 && t3WatchPhase(t3);
    // Shift+click extends a range; keep the browser from also selecting text.
    const noTextSelect = (event: MouseEvent) => { if (event.shiftKey) event.preventDefault(); };
    return <div key={thread.id} data-chat-row={thread.id} data-selected={checked || undefined} data-waiting={blocked || undefined} className={cx("group relative rounded-lg",
      checked ? "bg-info-soft" : "hover:bg-hover focus-within:bg-hover", blocked && !checked && "bg-warn/5")}>
      <button type="button" title={title} className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left"
        onMouseDown={selecting ? noTextSelect : undefined} onClick={(event) => selecting ? toggle(thread.id, event.shiftKey) : select(thread)}>
        {live
          ? <span data-chat-row-live className={cx("mt-0.5 grid size-[14px] shrink-0 place-items-center transition-opacity",
            selecting || checked ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0")}><Spinner size={13} /></span>
          : <Icon size={14} style={threadProject ? { color: threadProject.color } : undefined} className={cx("mt-0.5 shrink-0 transition-opacity", !threadProject && "text-fg-3",
            selecting || checked ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0")} />}
        <span className="min-w-0 flex-1">
          <span className={cx("block truncate text-[13px] leading-[18px]", thread.unreadCount ? "font-semibold text-fg" : "text-fg-2")}>{title}</span>
          {(blocked || rowPause || failed || secondary || t3) && <span className="mt-0.5 flex items-center gap-1.5 text-2xs text-fg-3">
            <WaitingPill waiting={waiting} label="Secret" className="h-4 px-1.5 text-2xs" />
            {rowPause && <Pill tone="warn" className="h-4 px-1.5 text-2xs">{rowPause.computer ? `Waiting for ${rowPause.computer}` : "Waiting"}</Pill>}
            {failed && <Pill tone="bad" className="h-4 px-1.5 text-2xs">Failed</Pill>}
            {developerMode && t3 && t3Phase && <span data-t3-status={t3Phase} title={`T3 Code · ${t3.title ?? t3.t3ThreadId}\n${t3WatchShortLabel(t3)}`}
              className={cx("inline-flex h-4 shrink-0 items-center gap-1 rounded-full px-1.5 text-2xs font-medium",
                t3Phase === "running" ? "bg-info-soft text-info" : t3Phase === "waiting_input" ? "bg-warn-soft text-warn"
                  : t3Phase === "failed" ? "bg-bad-soft text-bad" : "bg-hover text-fg-3")}>
              {(t3Phase === "running" || t3Phase === "waiting_input") && <span aria-hidden
                className={cx("size-1.5 rounded-full", t3Phase === "running" ? "animate-pulse bg-info" : "bg-warn")} />}
              {t3Phase === "running" ? "T3 running" : t3Phase === "waiting_input" ? "T3 needs input" : t3Phase === "failed" ? "T3 failed"
                : t3Phase === "completed" ? "T3 done" : "T3"}
            </span>}
            <span className="truncate">{secondary}</span>
          </span>}
        </span>
        <span className={cx("flex h-[18px] shrink-0 items-center gap-1.5", !selecting && "group-hover:opacity-0 group-focus-within:opacity-0")}>
          {failed && <span data-chat-row-failed className="size-1.5 rounded-full bg-bad" aria-label="Failed" />}
          {thread.unreadCount > 0 && <span className="size-1.5 rounded-full bg-info" aria-label="Unread" />}
          <time className="text-2xs text-fg-3 tnum" title={dateTime(thread.updatedAt)} dateTime={thread.updatedAt}>{shortTime(thread.updatedAt)}</time>
        </span>
      </button>
      {/* The checkbox takes the 14px icon's place on hover / while selecting: zero layout shift. */}
      <button type="button" role="checkbox" aria-checked={checked} aria-label={`Select ${title}`} title="Select · Shift+click selects a range"
        data-chat-select={thread.id} onMouseDown={noTextSelect} onClick={(event) => toggle(thread.id, event.shiftKey)}
        className={cx("absolute top-[3px] left-[3px] grid size-7 place-items-center rounded-md transition-opacity",
          selecting || checked ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")}>
        <SelectBox checked={checked} />
      </button>
      {!selecting && <div data-chat-row-actions className={cx("pointer-events-none absolute right-1 top-[3px] flex rounded-md opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-hover:pointer-events-auto group-focus-within:pointer-events-auto bg-hover")}>
        {archived
          ? <button title="Unarchive chat" aria-label="Unarchive chat" className="icon-btn size-7" disabled={action.busy} onClick={() => void action.run(() => unarchive(thread))}><ArchiveRestore size={13} /></button>
          : thread.unreadCount > 0 && <button title="Mark read" aria-label="Mark read" className="icon-btn size-7" disabled={action.busy} onClick={() => void action.run(() => markThreadRead(thread.id))}><Check size={13} /></button>}
        {thread.taskId && <button title="Open task" aria-label="Open task" className="icon-btn size-7" onClick={() => openTask(thread.taskId)}><ArrowUpRight size={13} /></button>}
        <button title="Fork chat" aria-label="Fork chat" className="icon-btn size-7" disabled={action.busy} onClick={() => void action.run(() => createSide(`Branch · ${title}`, thread))}><GitBranch size={13} /></button>
        {!archived && thread.kind !== "role_main" && !isCanonicalProjectThread(thread) && <button title="Archive chat" aria-label="Archive chat" className="icon-btn size-7" disabled={action.busy} onClick={() => void action.run(() => bulkUpdateThreads([thread.id], "archive"))}><Archive size={13} /></button>}
      </div>}
    </div>;
  };
  const selectedUnread = selectedThreads.some(t => t.unreadCount > 0);
  const archivable = selectedThreads.filter(t => t.kind !== "role_main" && !isCanonicalProjectThread(t) && t.status !== "archived").map(t => t.id);
  const liveSessionCount = countLiveSessionItems({ threads, runs, t3Watches }, { includeT3: developerMode });
  // This chat's own run already shows in the chat; it is no reason to open the session rail.
  const ownRun = !!current && !current.handoff && liveHelmThreads.has(current.id);
  const sessionHasNews = liveSessionCount > Number(ownRun) || (!!current && (threads.some((t) => t.handoff && t.parentThreadId === current.id)
    || (developerMode && t3WatchesForThread({ t3Watches }, current.id).length > 0)));
  const sessionToggle = <button
    type="button"
    data-session-toggle
    aria-expanded={showSession}
    aria-pressed={showSession}
    onClick={() => setShowSession((prev) => {
      const next = !prev;
      if (next && current && taskPlacement === "top" && canvasSize.width < 1100) {
        setTaskOverride({ threadId: current.id, expanded: false });
      }
      return next;
    })}
    title={showSession ? "Hide live session rail" : "Show live session rail"}
    className={cx("btn btn-ghost ml-0.5 h-7 gap-1.5 px-2 text-xs", showSession ? "bg-active text-fg" : "text-fg-2")}
  >
    {liveSessionCount > 0 && <span aria-hidden data-session-live-dot className="size-1.5 rounded-full bg-ok animate-pulse-dot" />}
    <span className="hidden @[480px]:inline">Session</span>
    {liveSessionCount > 0 && <span data-session-live-count className="tnum text-2xs text-fg-3">{liveSessionCount}</span>}
  </button>;

  if (listPage) return <div className="flex min-h-0 flex-1 flex-col">
    <div data-all-chats-page aria-label="All chats" className="mx-auto flex min-h-0 w-full max-w-[680px] flex-1 flex-col pt-6">
      <div className="flex shrink-0 flex-col gap-2 px-2.5 pt-3 pb-1">
        <div className="flex items-center gap-2">
          <h1 className="text-base font-semibold tracking-[-0.01em] text-fg">All chats</h1>
          <div className="ml-auto flex items-center gap-1.5">
            <button type="button" data-new-project className="btn btn-ghost h-7 px-2 text-xs text-fg-2"
              onClick={() => openProjectModal({ mode: "create" })}><Plus size={12} /> New project</button>
            <button type="button" data-new-chat className="btn btn-primary h-7 px-2.5 text-xs"
              onClick={() => startNewChat()}><Plus size={12} /> New chat</button>
          </div>
        </div>
        <div className="relative">
          <Search size={14} className="pointer-events-none absolute left-2.5 top-2 text-fg-3" />
          <input aria-label="Search chats and messages" className="field h-[30px] w-full px-8 text-xs" placeholder="Search chats and messages" maxLength={200}
            value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
              if (e.key === "Escape" && search) { e.stopPropagation(); setSearch(""); }
              if (e.key === "Enter" && results[0] && !selecting) select(results[0]);
            }} />
          {search && <button type="button" className="icon-btn absolute right-0.5 top-1/2 size-7 -translate-y-1/2" aria-label="Clear search" onClick={() => setSearch("")}><X size={12} /></button>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented label="Chat filter" value={filter} onChange={setFilter} options={[
            { value: "active", label: "Recent", ...(activeTotal > 0 && { count: activeTotal, title: `${activeTotal} ${activeTotal === 1 ? "chat" : "chats"}` }) },
            { value: "unread", label: "Unread", ...(unreadTotal > 0 && { count: unreadTotal, title: `${unreadTotal} unread ${unreadTotal === 1 ? "chat" : "chats"}` }) },
            { value: "archived", label: "Archived", ...(archivedTotal > 0 && { count: archivedTotal, title: `${archivedTotal} archived ${archivedTotal === 1 ? "chat" : "chats"}` }) },
          ]} />
          <div className="ml-auto flex items-center gap-1.5">
            {main && (() => {
              const waiting = threadWaiting(pending, main);
              const blocked = isWaiting(waiting);
              return <button type="button" onClick={() => select(main)} data-waiting={blocked || undefined} className={cx(
                "btn h-7 gap-1.5 px-2.5 text-xs",
                blocked ? "border-warn/50 bg-warn/10 text-fg" : "text-fg-2",
              )}><RoleAvatar slug={role?.slug} size="sm" /><span>Main chat</span>
                <WaitingPill waiting={waiting} label="Secret" className="h-4 px-1.5 text-2xs" />
                {main.unreadCount > 0 && <span className="size-1.5 rounded-full bg-info" />}
              </button>;
            })()}
            <div ref={filterMenuRef} className="relative" data-all-chats-filters>
              {(() => {
                const facetCount = Number(Boolean(projectFilter)) + Number(Boolean(computerFilter)) + Number(Boolean(stateFilter));
                return <>
                  <button
                    type="button"
                    data-all-chats-filter-trigger
                    aria-haspopup="menu"
                    aria-expanded={filterMenuOpen}
                    onClick={() => setFilterMenuOpen((open) => !open)}
                    className={cx("btn h-7 px-2.5 text-xs", facetCount > 0 && "border-info/50 bg-info-soft text-info")}
                  >
                    <Filter size={12} /> Filter{facetCount > 0 ? <span className="tnum">· {facetCount}</span> : null}
                  </button>
                  {filterMenuOpen && (
                    <div
                      role="menu"
                      aria-label="Filter chats"
                      data-all-chats-filter-menu
                      className="popover absolute top-[calc(100%+6px)] right-0 z-40 flex max-h-[70vh] w-[260px] flex-col gap-3 overflow-y-auto p-3 text-xs animate-pop-in"
                    >
                      <div className="flex flex-col gap-1">
                        <span className="section-title">Project</span>
                        <button type="button" role="menuitemradio" aria-checked={!projectFilter} onClick={() => setProjectFilter("")}
                          className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", !projectFilter ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                          <span className="flex-1 truncate">All projects</span>
                          {!projectFilter && <Check size={12} />}
                        </button>
                        {activeProjectsList.map((p) => (
                          <button key={p.id} type="button" role="menuitemradio" aria-checked={projectFilter === p.id}
                            onClick={() => setProjectFilter(projectFilter === p.id ? "" : p.id)}
                            className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", projectFilter === p.id ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                            <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: p.color }} />
                            <span className="flex-1 truncate">{p.name}</span>
                            {projectFilter === p.id && <Check size={12} />}
                          </button>
                        ))}
                        {activeProjectsList.length > 0 && (
                          <button type="button" role="menuitemradio" aria-checked={projectFilter === "__none__"}
                            onClick={() => setProjectFilter(projectFilter === "__none__" ? "" : "__none__")}
                            className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", projectFilter === "__none__" ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                            <span className="flex-1 truncate">No project</span>
                            {projectFilter === "__none__" && <Check size={12} />}
                          </button>
                        )}
                      </div>

                      {computerOptions.length > 0 && (
                        <div className="flex flex-col gap-1 border-t border-line pt-2.5">
                          <span className="section-title">Computer</span>
                          <button type="button" role="menuitemradio" aria-checked={!computerFilter} onClick={() => setComputerFilter("")}
                            className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", !computerFilter ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                            <span className="flex-1 truncate">All computers</span>
                            {!computerFilter && <Check size={12} />}
                          </button>
                          {computerOptions.map((c) => (
                            <button key={c.podId} type="button" role="menuitemradio" aria-checked={computerFilter === c.podId}
                              onClick={() => setComputerFilter(computerFilter === c.podId ? "" : c.podId)}
                              className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", computerFilter === c.podId ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                              <Laptop size={12} className="shrink-0 text-fg-3" />
                              <span className="flex-1 truncate">{c.label}</span>
                              {computerFilter === c.podId && <Check size={12} />}
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="flex flex-col gap-1 border-t border-line pt-2.5">
                        <span className="section-title">State</span>
                        {(
                          [
                            ["", "All states"],
                            ["working", "Working"],
                            ["waiting", "Waiting"],
                            ["failed", "Failed"],
                            ["unread", "Unread"],
                          ] as const
                        ).map(([val, label]) => (
                          <button key={val || "all"} type="button" role="menuitemradio" aria-checked={stateFilter === val}
                            onClick={() => setStateFilter(stateFilter === val ? "" : val)}
                            className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", stateFilter === val ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                            <span className="flex-1 truncate">{label}</span>
                            {stateFilter === val && <Check size={12} />}
                          </button>
                        ))}
                      </div>

                      {facetCount > 0 && (
                        <button type="button" className="btn btn-ghost h-7 justify-center border-t border-line pt-2 text-xs text-fg-3"
                          onClick={() => { setProjectFilter(""); setComputerFilter(""); setStateFilter(""); setFilterMenuOpen(false); }}>
                          <X size={11} /> Clear filters
                        </button>
                      )}
                    </div>
                  )}
                </>;
              })()}
            </div>
          </div>
        </div>
        {hasFacetFilter && (
          <div data-all-chats-filter-chips className="flex flex-wrap items-center gap-1.5">
            {projectFilter && (
              <button type="button" onClick={() => setProjectFilter("")}
                className="inline-flex h-7 items-center gap-1.5 rounded-full border border-info/40 bg-info-soft px-2.5 text-xs text-info transition-colors hover:bg-info/20">
                <span>Project: {projectFilter === "__none__" ? "No project" : (activeProjectsList.find((p) => p.id === projectFilter)?.name ?? "Project")}</span>
                <X size={11} />
              </button>
            )}
            {computerFilter && (
              <button type="button" onClick={() => setComputerFilter("")}
                className="inline-flex h-7 items-center gap-1.5 rounded-full border border-info/40 bg-info-soft px-2.5 text-xs text-info transition-colors hover:bg-info/20">
                <span>Computer: {computerOptions.find((c) => c.podId === computerFilter)?.label ?? computerFilter}</span>
                <X size={11} />
              </button>
            )}
            {stateFilter && (
              <button type="button" onClick={() => setStateFilter("")}
                className="inline-flex h-7 items-center gap-1.5 rounded-full border border-info/40 bg-info-soft px-2.5 text-xs text-info transition-colors hover:bg-info/20">
                <span>State: {stateFilter[0]!.toUpperCase() + stateFilter.slice(1)}</span>
                <X size={11} />
              </button>
            )}
            <button type="button" className="btn btn-ghost h-7 px-2 text-xs text-fg-3" onClick={() => { setProjectFilter(""); setComputerFilter(""); setStateFilter(""); }}>
              Clear all
            </button>
          </div>
        )}
        <ChatListToolbar selecting={selecting} total={order.length} selectedCount={selected.ids.size} unread={markAllIds.length}
          busy={bulk.busy} running={running} onSelect={() => setSelecting(true)} onDone={exitSelection}
          onSelectAll={(all) => setSelection(all ? selectAllChats(order) : emptyChatSelection)} onMarkAllRead={() => runBulk(markAllIds, "mark_read")} />
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {query && matches?.failed && <p className="px-2 text-xs text-warn">Message search unavailable. Showing title matches.</p>}
        {["Needs you", "Today", "Yesterday", "Previous 7 days", "Older"].map(name => {
          const rows = groups.get(name);
          return rows && <section key={name}>
            <h3 className="px-2.5 pt-3 pb-1 text-2xs font-medium text-fg-3">{name}</h3>
            {rows.map(sideItem)}
          </section>;
        })}
        {results.length > limit && <button type="button" className="btn btn-ghost mt-2 w-full text-xs" onClick={() => setLimit(limit + 60)}>Show more chats</button>}
        {!results.length && <p role="status" className="px-3 py-6 text-center text-xs text-fg-3">
          {query ? matches?.query === query ? "No matches in this view" : "Searching…" : filter === "unread" ? "You’re all caught up" : filter === "archived" ? "No archived chats" : "Your new chats will appear here"}
        </p>}
      </div>
      {selected.ids.size > 0 && <ChatMassActionBar filter={filter} count={selected.ids.size} canMarkRead={selectedUnread} canArchive={archivable.length > 0}
        busy={bulk.busy} running={running} onAction={(kind) => runBulk(kind === "archive" ? archivable : [...selected.ids], kind)} />}
    </div>
  </div>;

  // `relative`: "Open full sheet" docks the task sheet inside Chat.
  return <div className="relative flex min-h-0 flex-1 flex-col">
    {!role && !(draft && connecting) ? <>
      <ViewHeader title="Chat" icon={MessageSquare} />
      <EmptyState icon={Boxes} title="Set up Helm"
        action={<button className="btn btn-primary" onClick={() => setModal(true)}><Plus size={13} /> Connect a model</button>}>
        Connect a model to start chatting.
      </EmptyState>
    </> : <div className="flex min-h-0 flex-1 flex-col">
      <div className="@container relative flex min-h-0 flex-1">
        <ChatCanvas canvasRef={canvasRef} role={role} thread={current} isMain={current?.id === main?.id}
          project={activeProject}
          projectMemoryCount={projectMemoryCount}
          projectContextExpanded={projectContextExpanded}
          loadingProjectMemories={loadingProjectMemories}
          onToggleProjectContext={activeProject ? toggleProjectContext : undefined}
          onEditProject={activeProject ? () => openProjectModal({ mode: "edit", id: activeProject.id }) : undefined}
          onOpenProjectTask={openTask}
          linkedTask={linkedTask} taskExpanded={taskExpanded} taskPlacement={taskPlacement} canDockTaskRight={canDockTaskRight}
          onToggleTask={toggleTask} onToggleTaskPlacement={toggleTaskPlacement}
          onOpenTaskSheet={() => current && setSheetFor(current.id)}
          onOpenTaskBoard={linkedTaskId ? () => openTask(linkedTaskId) : undefined}
          onFork={fork} onForkThread={(source) => createSide(`Branch · ${source.title || role?.name || "Side chat"}`, source)} onUnarchive={unarchive}
          draft={draft} onStartDraft={startDraft}
          activityFilter={activityFilter} onToggleActivityFilter={toggleActivityFilter}
          sessionButton={sessionHasNews || showSession ? sessionToggle : undefined}
          onNewChat={startNewChat} onStarted={(id) => openThread(id)} />
        {showSession && <>
          <ResizeHandle
            orientation="vertical"
            edge="start"
            size={sessionPane.size}
            min={220}
            max={460}
            defaultSize={280}
            onResize={sessionPane.setSize}
            onReset={sessionPane.reset}
            onDraggingChange={sessionPane.setDragging}
            label="Resize session drawer"
            className="hidden @[640px]:block"
          />
          <aside data-session-drawer style={{ width: sessionPane.size }}
            className="absolute inset-y-0 right-0 z-20 flex max-w-[88vw] min-h-0 shrink-0 flex-col border-l border-line bg-rail shadow-pop animate-fade-in @[640px]:static @[640px]:max-w-none @[640px]:shadow-none">
            <div className="flex h-[44px] shrink-0 items-center justify-between border-b border-line px-3">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                {liveSessionCount > 0 && <span aria-hidden className="size-1.5 rounded-full bg-ok animate-pulse-dot" />}
                <span>Session</span>
                {liveSessionCount > 0 && <span className="tnum text-2xs font-medium text-fg-3">({liveSessionCount})</span>}
              </span>
              <button type="button" className="icon-btn size-7" aria-label="Close session drawer" title="Close session drawer" onClick={() => setShowSession(false)}>
                <X size={13} />
              </button>
            </div>
            <LiveSessionRail threadId={current?.id} />
          </aside>
        </>}
      </div>
    </div>}
    {sheetOpen && linkedTaskId && <TaskDetailDrawer key={linkedTaskId} id={linkedTaskId} initial={linkedTask} onClose={() => setSheetFor(undefined)}
      onNavigate={() => {}} canPrev={false} canNext={false} />}
    {modal && <AgentForm close={() => setModal(false)} onSaved={() => openChat()} />}
  </div>;
}
