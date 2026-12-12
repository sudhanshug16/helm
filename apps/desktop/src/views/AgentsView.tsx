import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Archive, ArrowUpRight, Boxes, Cpu, GitBranch, Inbox, ListTodo, MessageSquare, PanelRightClose, PanelRightOpen, Pencil, Plus, Sparkles, Star, Trash2 } from "lucide-react";
import { isTerminalRunStatus, type AgentRole, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { CopyDebugLinkButton } from "../components/CopyDebugLinkButton";
import { AgentForm, modelSummary } from "../components/AgentForm";
import { ModelSwitcher } from "../components/ModelSwitcher";
import { ChatWelcome, ThreadMessages, useThreadRead, type StarterPrompt } from "../components/ThreadMessages";
import { Composer, cx, EmptyState, Modal, Pill, RoleAvatar, useAction, ViewHeader, type ComposerSeed } from "../components/ui";
import { WaitingPill } from "../components/WaitingPill";
import { resolveTabContext, TabContextChip, type TabContextChoice } from "../components/AgentDrawer";
import { isWaiting, threadWaiting } from "../lib/attention";
import { formatMessageWithTabContext } from "../lib/browser";
import { age } from "../lib/presentation";
import { applyEvent, defaultRoleOf, upsert, useHelmStore } from "../store/useHelmStore";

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

function ChatCanvas({ role, thread, showSide, toggleSide, onFork, onForkThread, onEdit, onDelete, isMain, onNewChat, onStarted }: {
  role?: AgentRole; thread?: Thread; showSide: boolean; toggleSide: () => void; onFork: (message: ThreadMessage) => Promise<unknown>;
  /** Fork the whole (archived) thread into a fresh active side chat. */
  onForkThread: (thread: Thread) => Promise<unknown>;
  onEdit: () => void; onDelete: () => void; isMain: boolean; onNewChat: () => void; onStarted: (threadId: ThreadId) => void;
}) {
  const { call, callSystem, messageId, defaultRoleId, hasTabs } = useHelmStore(useShallow((state) => ({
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
  const makeDefault = useSetDefaultAgent();
  const isDefault = !!role && role.id === defaultRoleId;
  const running = useHelmStore((state) => !!thread && state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)));
  useThreadRead(thread?.id);
  /** First message to an agent with no chat yet: opens its main thread and wakes it. */
  const startChat = async (content: string) => {
    if (!role) return;
    const { threadId } = await callSystem("run.dispatch", { agent: role.id, content: withTab(content) });
    const { items } = await call("threads.list", { roleId: role.id, limit: 100 });
    useHelmStore.setState((state) => ({ threads: items.reduce(upsert, state.threads) }));
    onStarted(threadId as ThreadId);
  };
  const welcome = role && <ChatWelcome slug={role.slug} title={thread ? `Start a conversation with ${role.name}` : `Chat with ${role.name}`}
    prompts={thread?.status === "archived" ? undefined : agentStarterPrompts} onPrompt={(text) => setSeed({ text, nonce: Date.now() })}
    footer={!thread && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs text-fg-3" onClick={onNewChat}><Plus size={12} /> New side chat</button>}>
    {role.description?.trim() || "Brief this agent, explore an idea, or hand off work. Your first message opens its main thread and wakes it."}
  </ChatWelcome>;
  const context = !thread ? undefined : isMain ? "Main thread" : thread.kind === "task_thread" ? "Task thread" : "Side chat";
  return <section className="flex min-w-0 flex-1 flex-col">
    <header data-drag-region className={cx("flex h-[52px] shrink-0 items-center gap-2 border-b border-line pl-5", showSide ? "pr-3" : "pr-[calc(0.75rem+var(--wc-pad,0px))]")}>
      <RoleAvatar slug={role?.slug} live={running} />
      <div data-drag-region className="flex min-w-0 flex-1 items-baseline gap-2">
        <h2 className="flex min-w-0 shrink items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-fg">
          <span className="truncate">{isMain || !thread ? role?.name ?? "Agent" : thread.title || "Side chat"}</span>
          {isDefault && <DefaultPill />}
        </h2>
        {context && <span className="hidden shrink-0 text-xs text-fg-3 sm:inline">{isMain ? context : `${context} · ${role?.name ?? "Agent"}`}</span>}
      </div>
      {running && <Pill tone="info" className="rounded-full px-2"><span className="size-1.5 animate-pulse rounded-full bg-info" />Working</Pill>}
      {thread?.status === "archived" && <Pill>Archived</Pill>}
      {role && <span title={modelSummary(role.modelConfig)}
        className="hidden h-6 max-w-[240px] min-w-0 shrink items-center gap-1.5 rounded-full border border-line bg-field px-2.5 text-2xs font-medium text-fg-2 md:inline-flex">
        <Cpu size={11} className="shrink-0 text-fg-3" /><span className="truncate">{modelSummary(role.modelConfig)}</span>
        {role.modelConfig.provider === "acp" && <span className="shrink-0 text-fg-3">ACP</span>}
      </span>}
      {thread?.status === "archived" && <button type="button" className="btn h-7 px-2 text-xs" disabled={forking.busy}
        title="Continue in a new side chat branched from this one" onClick={() => void forking.run(() => onForkThread(thread))}><GitBranch size={12} /> Fork to new chat</button>}
      <div className="ml-1 flex shrink-0 items-center gap-0.5">
        {thread && <CopyDebugLinkButton target={{ kind: "thread", threadId: thread.id }} />}
        {role && !isDefault && <button className="icon-btn" disabled={makeDefault.busy} onClick={() => void makeDefault.run(role)}
          title="Set as default — send Quick Add tasks and unrouted events to this agent" aria-label="Set as default"><Star size={14} /></button>}
        {role && <button className="icon-btn" onClick={onEdit} title="Edit agent" aria-label="Edit agent"><Pencil size={14} /></button>}
        {role && <button className="icon-btn hover:text-bad" onClick={onDelete} title="Delete agent" aria-label="Delete agent"><Trash2 size={14} /></button>}
        <span aria-hidden className="mx-1 h-4 w-px bg-line" />
        <button className={cx("icon-btn", showSide && "text-fg-2")} onClick={toggleSide} title={showSide ? "Hide side chats" : "Show side chats"} aria-label="Toggle side chats" aria-expanded={showSide}>
          {showSide ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
        </button>
      </div>
    </header>
    {thread ? <>
      <ThreadMessages key={thread.id} threadId={thread.id} onFork={onFork} focusMessageId={messageId} emptyState={welcome} />
      <div className="shrink-0 px-6 pb-5"><div className="mx-auto flex max-w-[740px] flex-col">
        <ActiveRunBar threadId={thread.id} taskId={thread.taskId} />
        <Composer key={thread.id} autoFocus seed={seed} placeholder={thread.status === "archived" ? "This thread is archived" : `Message ${role?.name ?? "this agent"}…`}
          disabled={thread.status === "archived"} hint={tabHint}
          actions={role && <ModelSwitcher role={role} disabled={thread.status === "archived"} />}
          send={async (content) => {
            const { message } = await call("threads.send", { threadId: thread.id, content: withTab(content), wake: true });
            useHelmStore.setState((state) => applyEvent(state, { type: "message.created", message }));
          }} />
      </div></div>
    </> : <>
      <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto">
        {welcome || <EmptyState icon={MessageSquare} title="Pick an agent">Choose an agent in the sidebar, or create a new one.</EmptyState>}
      </div>
      {role && <div data-start-chat className="shrink-0 px-6 pb-5"><div className="mx-auto max-w-[740px]">
        <Composer key={role.id} autoFocus seed={seed} placeholder={`Message ${role.name}…`} hint={tabHint}
          actions={<ModelSwitcher role={role} />} send={startChat} />
      </div></div>}
    </>}
  </section>;
}

export function AgentsView() {
  const { roles, threads, threadId, agentRoleId, fallbackRoleId, openThread, openTask, openAgent, call, deleteAgent, tasks, session, decisions, secretRequests } = useHelmStore(useShallow((state) => ({
    roles: state.roles, threads: state.threads, threadId: state.threadId, agentRoleId: state.agentRoleId, fallbackRoleId: defaultRoleOf(state)?.id,
    openThread: state.openThread, openTask: state.openTask, openAgent: state.openAgent, call: state.call,
    deleteAgent: state.deleteAgent, tasks: state.tasks, session: state.session,
    decisions: state.decisions, secretRequests: state.secretRequests,
  })));
  const [selectedId, setSelectedId] = useState<Thread["id"] | undefined>(threadId);
  const [showSide, setShowSide] = useState(true);
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<AgentRole>();
  const [deleteId, setDeleteId] = useState<AgentRole["id"]>();
  const [newChat, setNewChat] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const action = useAction();
  const deleting = roles.find((item) => item.id === deleteId);

  // The sidebar picks the agent (`openAgent`) and thread (`openThread`); follow both.
  useEffect(() => {
    setSelectedId(threadId);
    if (threadId) setShowSide(true);
  }, [threadId, agentRoleId]);
  const role = roles.find((item) => item.id === threads.find((thread) => thread.id === selectedId)?.roleId)
    ?? roles.find((item) => item.id === agentRoleId) ?? roles.find((item) => item.id === fallbackRoleId) ?? roles[0];
  const roleThreads = threads.filter((item) => item.roleId === role?.id);
  const main = roleThreads.find((thread) => thread.kind === "role_main");
  const current = roleThreads.find((thread) => thread.id === selectedId) ?? defaultThreadFor(roleThreads);
  const side = roleThreads.filter((thread) => thread.kind !== "role_main").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const activeSide = side.filter((thread) => thread.status !== "archived");
  const archivedSide = side.filter((thread) => thread.status === "archived");
  const select = (thread?: Thread) => { setSelectedId(thread?.id); if (thread) openThread(thread.id); };
  const createSide = async (title: string, source?: Thread, message?: ThreadMessage, taskId?: Thread["taskId"]) => {
    if (!role) return;
    const { thread } = await call("threads.create", {
      roleId: role.id, kind: "side_chat", title, taskId: taskId ?? source?.taskId, parentThreadId: source?.id, branchFromMessageId: message?.id,
    });
    useHelmStore.setState((s) => ({ threads: upsert(s.threads, thread) }));
    select(thread);
    setShowSide(true);
    setNewChat(false);
  };
  // Stable identity so memoized transcript rows don't re-render on every store update.
  const forkSource = useRef({ current, role, createSide });
  forkSource.current = { current, role, createSide };
  const fork = useCallback((message: ThreadMessage) => {
    const { current: source, role: owner, createSide: create } = forkSource.current;
    return create(`Branch · ${source?.title || owner?.name}`, source, message);
  }, [forkSource]);
  const pending = { decisions, secretRequests };

  const sideItem = (thread: Thread) => {
    const task = tasks.find((item) => item.id === thread.taskId);
    const active = current?.id === thread.id;
    const waiting = threadWaiting(pending, thread);
    const blocked = isWaiting(waiting);
    return <div key={thread.id} data-waiting={blocked || undefined} className={cx("group rounded-lg border px-3 py-2.5 transition-colors",
      blocked ? cx("border-warn/50", active ? "bg-active" : "bg-warn/5 hover:bg-hover") : active ? "border-line-2 bg-active" : "border-transparent hover:bg-hover")}>
      <button className="flex w-full items-start gap-2 text-left" onClick={() => select(thread)}>
        {thread.parentThreadId ? <GitBranch size={13} className="mt-0.5 shrink-0 text-fg-3" /> : <MessageSquare size={13} className="mt-0.5 shrink-0 text-fg-3" />}
        <span className="min-w-0 flex-1"><span className="line-clamp-2 text-[13px] leading-[18px] font-medium text-fg">{thread.title || "Untitled side chat"}</span>
          <span className="mt-1 flex flex-wrap items-center gap-1 text-2xs text-fg-3">
            <WaitingPill waiting={waiting} label={waiting.approvals ? "Approval" : "Secret"} className="h-4 px-1.5 text-2xs" />
            {task && <span className="font-mono">{task.key}</span>}
            <span className="tnum">{age(thread.updatedAt)}</span>
            {thread.status !== "archived" && thread.autoArchiveOnTaskLand && <Pill className="h-4 px-1">Auto-archives on ship</Pill>}
          </span></span>
        {thread.unreadCount > 0 && <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-info" aria-label="Unread" />}
      </button>
      <div className="mt-1.5 flex gap-0.5 pl-5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 data-[active=true]:opacity-100" data-active={active}>
        <button className="btn btn-ghost h-6 px-1.5 text-2xs" disabled={action.busy} onClick={() => void action.run(() => createSide(`Branch · ${thread.title}`, thread))}><GitBranch size={11} /> Fork</button>
        {thread.status !== "archived" && <button className="btn btn-ghost h-6 px-1.5 text-2xs" disabled={action.busy} onClick={() => void action.run(async () => {
          await call("threads.archive", { threadId: thread.id });
          useHelmStore.setState((s) => ({ threads: s.threads.map((item) => item.id === thread.id ? { ...item, status: "archived" } : item) }));
          if (active) select(main);
        })}><Archive size={11} /> Archive</button>}
        {thread.taskId && <button className="btn btn-ghost h-6 px-1.5 text-2xs" onClick={() => openTask(thread.taskId)}><ArrowUpRight size={11} /> Task</button>}
      </div>
    </div>;
  };

  return <div className="flex min-h-0 flex-1 flex-col">
    {!roles.length ? <>
      <ViewHeader title="Agents" icon={Boxes} />
      <EmptyState icon={Boxes} title="No agents yet"
        action={<button className="btn btn-primary" onClick={() => setModal(true)}><Plus size={13} /> New Agent</button>}>
        Create your first agent or start from a Role Pack template.
      </EmptyState>
    </> : <div className="flex min-h-0 flex-1">
      <ChatCanvas key={session} role={role} thread={current} isMain={current?.kind === "role_main"} showSide={showSide} toggleSide={() => setShowSide(!showSide)}
        onFork={fork} onForkThread={(source) => createSide(`Branch · ${source.title || role?.name || "Side chat"}`, source)} onEdit={() => setEditing(role)} onDelete={() => setDeleteId(role?.id)} onNewChat={() => setNewChat(true)}
        onStarted={(id) => { setSelectedId(id); openThread(id); }} />
      {showSide && <aside className="flex w-[288px] shrink-0 flex-col border-l border-line bg-rail animate-fade-in">
        <header data-drag-region className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pr-[calc(1rem+var(--wc-pad,0px))] pl-4">
          <h2 className="text-sm font-semibold">Side chats</h2><span className="text-xs text-fg-3 tnum">{activeSide.length}</span>
          <button className="icon-btn ml-auto" title="New side chat" aria-label="New side chat" disabled={!role} onClick={() => setNewChat(true)}><Plus size={14} /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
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
          {main && activeSide.length > 0 && <div className="my-1 h-px bg-line" />}
          {activeSide.map(sideItem)}
          {!activeSide.length && <EmptyState compact title="No side chats">Explore an idea without cluttering the main thread. Task chats archive themselves when the task ships.</EmptyState>}
          {archivedSide.length > 0 && <button className="mt-2 px-3 text-left text-xs text-fg-3 hover:text-fg-2" onClick={() => setShowArchived(!showArchived)}>
            {showArchived ? "Hide" : "Show"} archived <span className="tnum">({archivedSide.length})</span></button>}
          {showArchived && archivedSide.map(sideItem)}
        </div>
      </aside>}
    </div>}
    {modal && <AgentForm close={() => setModal(false)} onSaved={(item) => openAgent(item.id)} />}
    {editing && roles.some((item) => item.id === editing.id) && <AgentForm role={editing} close={() => setEditing(undefined)} />}
    {deleting && <Modal title={`Delete ${deleting.name}?`} description="This removes the agent from the mesh. Its chat and run history is kept."
      onClose={() => { if (!action.busy) setDeleteId(undefined); }} width={420}>
      <div className="mt-2 flex justify-end gap-2">
        <button className="btn btn-ghost" autoFocus disabled={action.busy} onClick={() => setDeleteId(undefined)}>Cancel</button>
        <button className="btn btn-danger" disabled={action.busy} onClick={() => void action.run(async () => {
          await deleteAgent(deleting.id);
          setDeleteId(undefined);
        })}>Delete agent</button>
      </div>
    </Modal>}
    {newChat && <Modal title="New side chat" description={role ? `A focused thread with ${role.name}.` : undefined} onClose={() => setNewChat(false)} width={460}>
      <form className="flex flex-col gap-4" onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const taskId = tasks.find((item) => item.id === form.get("task"))?.id;
        void action.run(() => createSide(String(form.get("title")).trim(), main, undefined, taskId));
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
