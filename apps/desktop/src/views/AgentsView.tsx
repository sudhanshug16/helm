import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Activity, Archive, ArchiveRestore, ArrowUpRight, Boxes, Check, CheckCheck, GitBranch, Inbox, ListChecks, ListTodo, MessageSquare, PanelRightClose, PanelRightOpen, Plus, Search, Sparkles, X } from "lucide-react";
import { isTerminalRunStatus, type ThreadSearchHit, type AgentRole, type Thread, type ThreadBulkAction, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { CopyDebugLinkButton } from "../components/CopyDebugLinkButton";
import { AgentForm } from "../components/AgentForm";
import { BackgroundWork } from "../components/BackgroundWork";
import { ChatWelcome, ThreadMessages, useThreadRead, type StarterPrompt } from "../components/ThreadMessages";
import { Composer, cx, EmptyState, Modal, Pill, RoleAvatar, Segmented, Spinner, useAction, ViewHeader, type ComposerSeed } from "../components/ui";
import { WaitingPill } from "../components/WaitingPill";
import { resolveTabContext, TabContextChip, type TabContextChoice } from "../components/AgentDrawer";
import { isWaiting, threadWaiting } from "../lib/attention";
import { formatMessageWithTabContext } from "../lib/browser";
import {
  bulkSummary, chatLabel, emptyChatSelection, pruneChatSelection, selectAllChats, toggleChatSelection, type ChatListFilter, type ChatSelection,
} from "../lib/chat-list";
import { dateTime, shortTime } from "../lib/presentation";
import { applyEvent, defaultRoleOf, markThreadRead, upsert, useHelmStore } from "../store/useHelmStore";

export { chatLabel };

/** The role's main thread, or — before one exists — its most recently active chat. */
export function defaultThreadFor(roleThreads: readonly Thread[]): Thread | undefined {
  return roleThreads.find((thread) => thread.kind === "role_main")
    ?? [...roleThreads].filter((thread) => thread.status === "active").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

/** "Default" marker for the agent that gets Quick Add tasks and unrouted events. */
export function DefaultPill() {
  return <Pill tone="info" className="h-4 shrink-0 px-1.5 text-2xs" title="Gets new Quick Add tasks and events no other routing rule claims">Default</Pill>;
}

/** Make an agent the default, with a confirmation toast. */
export function useSetDefaultAgent() {
  const setDefaultAgent = useHelmStore((state) => state.setDefaultAgent);
  const action = useAction();
  return {
    busy: action.busy,
    run: (role: AgentRole) => action.run(async () => {
      await setDefaultAgent(role.id);
      useHelmStore.getState().notify(`${role.name} is now the default agent`);
    }),
  };
}

/** Starter chips for an agent conversation with no messages yet. */
export const agentStarterPrompts: readonly StarterPrompt[] = [
  { label: "What needs my attention?", icon: Inbox },
  { label: "Give me a status update", prompt: "Give me a quick status update on what you’re working on.", icon: Activity },
  { label: "Review my open tasks", prompt: "Review my open tasks and suggest what to tackle next.", icon: ListTodo },
  { label: "What can you help me with?", icon: Sparkles },
];

function ChatCanvas({ role, thread, showSide, toggleSide, onFork, onForkThread, onUnarchive, isMain, onNewChat, onStarted }: {
  role?: AgentRole; thread?: Thread; showSide: boolean; toggleSide: () => void; onFork: (message: ThreadMessage) => Promise<unknown>;
  /** Fork the whole (archived) thread into a fresh active side chat. */
  onForkThread: (thread: Thread) => Promise<unknown>;
  /** Restore the archived thread on screen. */
  onUnarchive: (thread: Thread) => Promise<unknown>;
  isMain: boolean; onNewChat: () => void; onStarted: (threadId: ThreadId) => void;
}) {
  const { call, callSystem, messageId, hasTabs } = useHelmStore(useShallow((state) => ({
    call: state.call, callSystem: state.callSystem, messageId: state.messageId, defaultRoleId: state.defaultRoleId, hasTabs: state.browserTabs.length > 0,
  })));
  // Full-page chats reference a tab only when the owner attaches one.
  const [tabChoice, setTabChoice] = useState<TabContextChoice>(null);
  // An attached tab belongs to one conversation; drop it when switching agent or thread.
  useEffect(() => { setTabChoice(null); }, [thread?.id, role?.id]);
  const forking = useAction();
  const [seed, setSeed] = useState<ComposerSeed>();
  const withTab = (content: string) => {
    const { browserTabs, webApps } = useHelmStore.getState();
    const { tab, app } = resolveTabContext(tabChoice, undefined, browserTabs, webApps);
    return formatMessageWithTabContext(content, tab, app);
  };
  const tabHint = hasTabs ? <TabContextChip choice={tabChoice} onChange={setTabChoice} /> : undefined;
  const firstMessage = useHelmStore(s => thread && s.messages[thread.id]?.find(m => m.authorType === "owner")?.content);
  const running = useHelmStore((state) => !!thread && state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)));
  useThreadRead(thread?.id);
  /** First message to an agent with no chat yet: opens its main thread and wakes it. */
  const startChat = async (content: string) => {
    if (!role) return;
    const { threadId } = await callSystem("run.dispatch", { agent: role.id, content: withTab(content) });
    const { items } = await call("threads.list", { roleId: role.id, limit: 100, includeQuestions: true });
    useHelmStore.setState((state) => ({ threads: items.reduce(upsert, state.threads) }));
    onStarted(threadId as ThreadId);
  };
  const welcome = role && <ChatWelcome slug={role.slug} title="How can I help?"
    prompts={thread?.status === "archived" ? undefined : agentStarterPrompts} onPrompt={(text) => setSeed({ text, nonce: Date.now() })}
    footer={!thread && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs text-fg-3" onClick={onNewChat}><Plus size={12} /> New side chat</button>}>
    Ask a question, pick up a project or start something new.
  </ChatWelcome>;
  return <section className="flex min-w-0 flex-1 flex-col">
    <header data-drag-region className={cx("flex h-[52px] shrink-0 items-center gap-2 border-b border-line pl-5", showSide ? "pr-3" : "pr-[calc(0.75rem+var(--wc-pad,0px))]")}>
      <RoleAvatar slug={role?.slug} live={running} />
      <div data-drag-region className="flex min-w-0 flex-1 items-baseline gap-2">
        <h2 className="flex min-w-0 shrink items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-fg">
          <span className="truncate">{isMain || !thread ? "Chat" : chatLabel(thread, firstMessage).title}</span>
        </h2>
        {thread?.handoff && thread.parentThreadId && <button className="btn btn-ghost text-xs" onClick={() => useHelmStore.getState().openThread(thread.parentThreadId!)}>Back to conversation</button>}
      </div>
      {running && <Pill tone="info" className="rounded-full px-2"><span className="size-1.5 animate-pulse rounded-full bg-info" />Working</Pill>}
      {thread?.status === "archived" && <Pill>Archived</Pill>}
      {thread?.status === "archived" && <button type="button" className="btn h-7 px-2 text-xs" disabled={forking.busy}
        title="Continue in a new side chat branched from this one" onClick={() => void forking.run(() => onForkThread(thread))}><GitBranch size={12} /> Fork to new chat</button>}
      {thread?.status === "archived" && <button type="button" data-unarchive-thread className="btn h-7 px-2 text-xs" disabled={forking.busy}
        title="Restore this chat to your recent chats" onClick={() => void forking.run(() => onUnarchive(thread))}><ArchiveRestore size={12} /> Unarchive</button>}
      <div className="ml-1 flex shrink-0 items-center gap-0.5">
        {thread && <CopyDebugLinkButton target={{ kind: "thread", threadId: thread.id }} />}
        <span aria-hidden className="mx-1 h-4 w-px bg-line" />
        <button className={cx("icon-btn", showSide && "text-fg-2")} onClick={toggleSide} title={showSide ? "Hide side chats" : "Show side chats"} aria-label="Toggle side chats" aria-expanded={showSide}>
          {showSide ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
        </button>
      </div>
    </header>
    {thread ? <>
      <ThreadMessages key={thread.id} threadId={thread.id} onFork={onFork} focusMessageId={messageId} emptyState={welcome} />
      <div className="shrink-0 px-6 pb-5"><div className="mx-auto flex max-w-[740px] flex-col">
        <BackgroundWork parent={thread.id} />
        <ActiveRunBar threadId={thread.id} taskId={thread.taskId} />
        <Composer key={thread.id} autoFocus seed={seed} placeholder={thread.status === "archived" ? "This thread is archived" : "Message Helm…"}
          disabled={thread.status === "archived"} hint={tabHint}
          send={async (content) => {
            const { message } = await call("threads.send", { threadId: thread.id, content: withTab(content), wake: true });
            useHelmStore.setState((state) => applyEvent(state, { type: "message.created", message }));
          }} />
      </div></div>
    </> : <>
      <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto">
        {welcome || <EmptyState icon={MessageSquare} title="Chat">Connect Helm to start chatting.</EmptyState>}
      </div>
      {role && <div data-start-chat className="shrink-0 px-6 pb-5"><div className="mx-auto max-w-[740px]">
        <Composer key={role.id} autoFocus seed={seed} placeholder="Message Helm…" hint={tabHint}
          send={startChat} />
      </div></div>}
    </>}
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

/** The rail's 14px multi-select checkbox (filled when checked, a dash when partly checked). */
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
  return <div data-chat-toolbar data-selecting={selecting || undefined} className="flex h-6 items-center gap-1">
    {selecting ? <>
      <button type="button" role="checkbox" aria-checked={allSelected ? true : selectedCount ? "mixed" : false}
        aria-label={allSelected ? "Clear selection" : "Select all chats"} className="grid size-6 place-items-center rounded-md hover:bg-hover"
        onClick={() => onSelectAll(!allSelected)}>
        <SelectBox checked={allSelected} mixed={!allSelected && selectedCount > 0} />
      </button>
      <span data-selected-count className="tnum text-xs font-medium text-fg-2">{selectedCount} selected</span>
      {!allSelected && total > 0 && <button type="button" className="btn btn-ghost h-6 px-1.5 text-xs" title="Select every chat in this view"
        onClick={() => onSelectAll(true)}>Select all ({total})</button>}
      <button type="button" className="btn btn-ghost ml-auto h-6 px-1.5 text-xs" title="Leave selection (Esc)" onClick={onDone}><X size={12} /> Done</button>
    </> : <>
      <button type="button" className="btn btn-ghost h-6 px-1.5 text-xs text-fg-3" disabled={!total}
        title="Select chats to mark read or archive in one go" onClick={onSelect}><ListChecks size={12} /> Select</button>
      {unread > 0 && <button type="button" data-mark-all-read className="btn btn-ghost ml-auto h-6 px-1.5 text-xs" disabled={busy}
        title={`Mark ${unread} unread ${unread === 1 ? "chat" : "chats"} read`}
        onClick={onMarkAllRead}>{busyIcon(running, "mark_read", <CheckCheck size={12} />)} Mark all read</button>}
    </>}
  </div>;
}

/** Pinned to the bottom of the Chats rail while chats are selected: Mark read + Archive, or Unarchive in `Archived`. */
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
  const { roles, threads, threadId, agentRoleId, fallbackRoleId, openThread, openTask, openAgent, call, tasks, session, decisions, secretRequests,
    filter, setFilter, chatListNonce, bulkUpdateThreads, unarchiveThread, notify } = useHelmStore(useShallow((state) => ({
    roles: state.roles, threads: state.threads, threadId: state.threadId, agentRoleId: state.agentRoleId, fallbackRoleId: defaultRoleOf(state)?.id,
    openThread: state.openThread, openTask: state.openTask, openAgent: state.openAgent, call: state.call,
    deleteAgent: state.deleteAgent, tasks: state.tasks, session: state.session,
    decisions: state.decisions, secretRequests: state.secretRequests,
    filter: state.chatListFilter, setFilter: state.setChatListFilter, chatListNonce: state.chatListNonce,
    bulkUpdateThreads: state.bulkUpdateThreads, unarchiveThread: state.unarchiveThread, notify: state.notify,
  })));
  const [selectedId, setSelectedId] = useState<Thread["id"] | undefined>(threadId);
  const [showSide, setShowSide] = useState(true);
  const [modal, setModal] = useState(false);
  const [newChat, setNewChat] = useState(false);
  const [search, setSearch] = useState("");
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
  }, [query, filter]);
  // A selection belongs to one view: switching Recent / Unread / Archived starts over.
  useEffect(() => exitSelection(), [filter]);
  useEffect(() => {
    if (!selecting) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) exitSelection(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting]);
  // `openChatList` (e.g. the sidebar's `+N more unread`) reopens the Chats rail.
  useEffect(() => { if (chatListNonce) setShowSide(true); }, [chatListNonce]);
  useEffect(() => {
    setMatches(undefined);
    if (!query || !showSide) return;
    let ignore = false;
    const timer = setTimeout(() => {
      void call("threads.search", { query, limit: 30 }).then(({ items }) => {
        if (!ignore) setMatches({ query, hits: items });
      }).catch(() => { if (!ignore) setMatches({ query, hits: [], failed: true }); });
    }, 250);
    return () => { ignore = true; clearTimeout(timer); };
  }, [query, call, session, showSide]);
  const action = useAction();
  const bulk = useAction();
  // The sidebar picks the agent (`openAgent`) and thread (`openThread`); follow both.
  useEffect(() => {
    setSelectedId(threadId);
    if (threadId && threads.some((t) => t.id === threadId && t.handoff)) setShowSide(false);
  }, [threadId, agentRoleId]);
  const role = roles.find((item) => item.id === threads.find((thread) => thread.id === selectedId)?.roleId)
    ?? roles.find((item) => item.id === agentRoleId) ?? roles.find((item) => item.id === fallbackRoleId) ?? roles[0];
  const roleThreads = threads.filter((item) => item.roleId === role?.id);
  const main = threads.find(t => t.kind === "role_main" && t.roleId === fallbackRoleId)
    ?? roleThreads.find(t => t.kind === "role_main");
  const current = roleThreads.find((thread) => thread.id === selectedId) ?? defaultThreadFor(roleThreads.filter(t => !t.handoff));
  const pending = { decisions, secretRequests };
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const hits = new Map((matches?.query === query ? matches.hits : []).map(hit => [hit.threadId, hit]));
  const label = (t: Thread) => chatLabel(t, messages[t.id]?.find(m => m.authorType === "owner")?.content);
  const terms = query.split(/\s+/);
  const listed = threads.filter(t => !t.handoff && t.id !== main?.id);
  const unreadTotal = listed.filter(t => t.status !== "archived" && t.unreadCount > 0).length;
  const archivedTotal = listed.filter(t => t.status === "archived").length;
  const results = listed.filter(t => {
    if (filter === "archived" ? t.status !== "archived" : t.status === "archived") return false;
    if (filter === "unread" && !t.unreadCount) return false;
    if (!query || hits.has(t.id)) return true;
    const task = t.taskId && taskById.get(t.taskId);
    const text = [t.title, label(t).title, task?.key, task?.title].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // A pending decision must stay reachable even when it is older than the first page.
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
    setSelectedId(thread?.id);
    if (thread) openThread(thread.id, thread.id === main?.id ? undefined : hits.get(thread.id)?.messageId);
    else if (role) openAgent(role.id);
  };
  const runBulk = (ids: readonly ThreadId[], kind: ThreadBulkAction) => void bulk.run(async () => {
    setRunning(kind);
    try {
      const { updated, threadIds } = await bulkUpdateThreads(ids, kind);
      if (kind === "archive" && current && threadIds.includes(current.id)) select(main);
      exitSelection();
      notify(updated ? bulkSummary(kind, updated) : "Nothing to update");
    } finally {
      setRunning(undefined);
    }
  });
  const createSide = async (title: string, source?: Thread, message?: ThreadMessage, taskId?: Thread["taskId"]) => {
    if (!role) return;
    const { thread } = await call("threads.create", {
      roleId: role.id, kind: "side_chat", title, taskId: taskId ?? source?.taskId, parentThreadId: source?.id, branchFromMessageId: message?.id,
    });
    useHelmStore.setState((s) => ({ threads: upsert(s.threads, thread) }));
    setSearch("");
    setFilter("active");
    if (list.current) list.current.scrollTop = 0;
    select(thread);
    setShowSide(true);
    setNewChat(false);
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
    const active = current?.id === thread.id;
    const checked = selected.ids.has(thread.id);
    const waiting = threadWaiting(pending, thread);
    const blocked = isWaiting(waiting);
    const { title, source } = label(thread);
    const excerpt = !source && hits.get(thread.id)?.snippet?.split("<helm_point_context>", 1)[0];
    const secondary = excerpt || [source, task?.key, thread.autoArchiveOnTaskLand && thread.status === "active" && "Archives on ship"].filter(Boolean).join(" · ");
    const Icon = thread.parentThreadId ? GitBranch : thread.kind === "task_thread" ? ListTodo : MessageSquare;
    const archived = thread.status === "archived";
    // Shift+click extends a range; keep the browser from also selecting text.
    const noTextSelect = (event: MouseEvent) => { if (event.shiftKey) event.preventDefault(); };
    return <div key={thread.id} data-chat-row={thread.id} data-selected={checked || undefined} data-waiting={blocked || undefined} className={cx("group relative rounded-lg",
      checked ? "bg-info-soft" : active && !selecting ? "bg-active" : "hover:bg-hover focus-within:bg-hover", blocked && !checked && "bg-warn/5")}>
      <button type="button" aria-current={active ? "page" : undefined} title={title} className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left"
        onMouseDown={selecting ? noTextSelect : undefined} onClick={(event) => selecting ? toggle(thread.id, event.shiftKey) : select(thread)}>
        <Icon size={14} className={cx("mt-0.5 shrink-0 transition-opacity", active ? "text-info" : "text-fg-3",
          selecting || checked ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0")} />
        <span className="min-w-0 flex-1">
          <span className={cx("block truncate text-[13px] leading-[18px]", active || thread.unreadCount ? "font-semibold text-fg" : "text-fg-2")}>{title}</span>
          {(blocked || secondary) && <span className="mt-0.5 flex items-center gap-1.5 text-2xs text-fg-3">
            <WaitingPill waiting={waiting} label={waiting.approvals ? "Approval" : "Secret"} className="h-4 px-1.5 text-2xs" />
            <span className="truncate">{secondary}</span>
          </span>}
        </span>
        <span className={cx("flex h-[18px] shrink-0 items-center gap-1.5", !selecting && "group-hover:opacity-0 group-focus-within:opacity-0")}>
          {thread.unreadCount > 0 && <span className="size-1.5 rounded-full bg-info" aria-label="Unread" />}
          <time className="text-2xs text-fg-3 tnum" title={dateTime(thread.updatedAt)} dateTime={thread.updatedAt}>{shortTime(thread.updatedAt)}</time>
        </span>
      </button>
      {/* The checkbox takes the 14px icon's place on hover / while selecting: zero layout shift. */}
      <button type="button" role="checkbox" aria-checked={checked} aria-label={`Select ${title}`} title="Select · Shift+click selects a range"
        data-chat-select={thread.id} onMouseDown={noTextSelect} onClick={(event) => toggle(thread.id, event.shiftKey)}
        className={cx("absolute top-[7px] left-[7px] grid size-5 place-items-center rounded-md transition-opacity",
          selecting || checked ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")}>
        <SelectBox checked={checked} />
      </button>
      {!selecting && <div data-chat-row-actions className={cx("pointer-events-none absolute right-1 top-1 flex rounded-md opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-hover:pointer-events-auto group-focus-within:pointer-events-auto", active ? "bg-active" : "bg-hover")}>
        {archived
          ? <button title="Unarchive chat" aria-label="Unarchive chat" className="icon-btn size-6" disabled={action.busy} onClick={() => void action.run(() => unarchive(thread))}><ArchiveRestore size={13} /></button>
          : thread.unreadCount > 0 && <button title="Mark read" aria-label="Mark read" className="icon-btn size-6" disabled={action.busy} onClick={() => void action.run(() => markThreadRead(thread.id))}><Check size={13} /></button>}
        {thread.taskId && <button title="Open task" aria-label="Open task" className="icon-btn size-6" onClick={() => openTask(thread.taskId)}><ArrowUpRight size={13} /></button>}
        <button title="Fork chat" aria-label="Fork chat" className="icon-btn size-6" disabled={action.busy} onClick={() => void action.run(() => createSide(`Branch · ${title}`, thread))}><GitBranch size={13} /></button>
        {!archived && thread.kind !== "role_main" && <button title="Archive chat" aria-label="Archive chat" className="icon-btn size-6" disabled={action.busy} onClick={() => void action.run(async () => {
          await bulkUpdateThreads([thread.id], "archive");
          if (active) select(main);
        })}><Archive size={13} /></button>}
      </div>}
    </div>;
  };
  const selectedUnread = selectedThreads.some(t => t.unreadCount > 0);
  const archivable = selectedThreads.filter(t => t.kind !== "role_main" && t.status !== "archived").map(t => t.id);

  return <div className="flex min-h-0 flex-1 flex-col">
    {!roles.length ? <>
      <ViewHeader title="Chat" icon={MessageSquare} />
      <EmptyState icon={Boxes} title="Set up Helm"
        action={<button className="btn btn-primary" onClick={() => setModal(true)}><Plus size={13} /> Connect a model</button>}>
        Connect a model to start chatting.
      </EmptyState>
    </> : <div className="flex min-h-0 flex-1">
      <ChatCanvas key={session} role={role} thread={current} isMain={current?.id === main?.id} showSide={showSide} toggleSide={() => setShowSide(!showSide)}
        onFork={fork} onForkThread={(source) => createSide(`Branch · ${source.title || role?.name || "Side chat"}`, source)} onUnarchive={unarchive}
        onNewChat={() => setNewChat(true)} onStarted={(id) => { setSelectedId(id); openThread(id); }} />
      {showSide && <aside className="flex w-[304px] shrink-0 flex-col border-l border-line bg-rail animate-fade-in">
        <header data-drag-region className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pr-[calc(1rem+var(--wc-pad,0px))] pl-4">
          <h2 className="text-sm font-semibold">Chats</h2>
          <button className="btn btn-ghost ml-auto h-7 px-2 text-xs" title="New side chat" aria-label="New side chat" disabled={!role} onClick={() => setNewChat(true)}><Plus size={14} /> New chat</button>
        </header>
        <div className="flex shrink-0 flex-col gap-2 px-2.5 pt-3 pb-1">
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-2 text-fg-3" />
            <input aria-label="Search chats and messages" className="field h-[30px] w-full px-8 text-xs" placeholder="Search chats and messages" maxLength={200}
              value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
                if (e.key === "Escape" && search) { e.stopPropagation(); setSearch(""); }
                if (e.key === "Enter" && results[0] && !selecting) select(results[0]);
              }} />
            {search && <button className="icon-btn absolute right-1 top-1 size-[22px]" aria-label="Clear search" onClick={() => setSearch("")}><X size={12} /></button>}
          </div>
          {main && (() => {
            const waiting = threadWaiting(pending, main);
            const blocked = isWaiting(waiting);
            return <button onClick={() => select(main)} data-waiting={blocked || undefined} className={cx("flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-[13px] font-medium",
              blocked ? "border-warn/50" : "border-transparent",
              current?.id === main.id ? "bg-active text-fg" : cx("text-fg-2 hover:bg-hover", blocked && "bg-warn/5"))}><RoleAvatar slug={role?.slug} size="sm" />Main thread
              <span className="ml-auto flex items-center gap-1.5">
                <WaitingPill waiting={waiting} label={waiting.approvals ? "Approval" : "Secret"} className="h-4 px-1.5 text-2xs" />
                {main.unreadCount > 0 && <span className="size-1.5 rounded-full bg-info" />}
              </span></button>;
          })()}
          <Segmented label="Chat filter" size="sm" value={filter} onChange={setFilter} options={[
            { value: "active", label: "Recent" },
            { value: "unread", label: "Unread", ...(unreadTotal > 0 && { count: unreadTotal, title: `${unreadTotal} unread ${unreadTotal === 1 ? "chat" : "chats"}` }) },
            { value: "archived", label: "Archived", ...(archivedTotal > 0 && { count: archivedTotal, title: `${archivedTotal} archived ${archivedTotal === 1 ? "chat" : "chats"}` }) },
          ]} />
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
          {results.length > limit && <button className="btn btn-ghost mt-2 w-full text-xs" onClick={() => setLimit(limit + 60)}>Show more chats</button>}
          {!results.length && <p role="status" className="px-3 py-6 text-center text-xs text-fg-3">
            {query ? matches?.query === query ? "No matches in this view" : "Searching…" : filter === "unread" ? "You’re all caught up" : filter === "archived" ? "No archived chats" : "Your new chats will appear here"}
          </p>}
        </div>
        {selected.ids.size > 0 && <ChatMassActionBar filter={filter} count={selected.ids.size} canMarkRead={selectedUnread} canArchive={archivable.length > 0}
          busy={bulk.busy} running={running} onAction={(kind) => runBulk(kind === "archive" ? archivable : [...selected.ids], kind)} />}
      </aside>}
    </div>}
    {modal && <AgentForm close={() => setModal(false)} onSaved={(item) => openAgent(item.id)} />}
    {newChat && <Modal title="New side chat" description="Keep a separate conversation you can return to." onClose={() => setNewChat(false)} width={460}>
      <form className="flex flex-col gap-4" onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const taskId = tasks.find((item) => item.id === form.get("task"))?.id;
        void action.run(() => createSide(String(form.get("title")).trim(), undefined, undefined, taskId));
      }}>
        <label className="label">Title<input className="field" name="title" autoFocus required placeholder="What are you exploring?" /></label>
        <label className="label">Linked task<select className="field" name="task"><option value="">No task</option>
          {tasks.map((task) => <option key={task.id} value={task.id}>{task.key} · {task.title}</option>)}
        </select></label>
        <div className="flex justify-end gap-2"><button type="button" className="btn btn-ghost" onClick={() => setNewChat(false)}>Cancel</button>
          <button className="btn btn-primary" disabled={action.busy}>Create side chat</button></div>
      </form>
    </Modal>}
  </div>;
}
