import { useEffect, useState } from "react";
import { Archive, ArrowUpRight, GitBranch, MessageCircle, PanelRightClose, PanelRightOpen, Pencil, Plus } from "lucide-react";
import { type AgentRole, type Thread, type ThreadMessage } from "@helm/protocol";
import { AgentForm, modelSummary } from "../components/AgentForm";
import { ThreadMessages, useThreadRead } from "../components/ThreadMessages";
import { Badge, Composer, Empty, Modal, PageHeading, RoleAvatar, useAction } from "../components/ui";
import { age, textLabel } from "../lib/presentation";
import { applyEvent, upsert, useHelmStore } from "../store/useHelmStore";

function ActiveChat({ role, thread, showSide, toggleSide, onFork, onEdit }: {
  role?: AgentRole; thread?: Thread; showSide: boolean; toggleSide: () => void; onFork: (message: ThreadMessage) => Promise<unknown>; onEdit: () => void;
}) {
  const { call, messageId } = useHelmStore();
  useThreadRead(thread?.id);
  return <section className="surface chat-pane">
    <header className="chat-heading">
      <RoleAvatar slug={role?.slug} size={20} /><div><h2>{thread?.title || role?.name || "Agent chat"}</h2>
        <p>{thread?.kind === "role_main" ? "Role main thread" : thread?.kind === "task_thread" ? "Task thread" : "Side chat"}
          {role ? ` · ${modelSummary(role.modelConfig)}` : ""}</p></div>
      {role?.modelConfig.provider === "acp" && <Badge tone="blue">ACP</Badge>}
      {thread?.status === "archived" && <Badge>Archived</Badge>}
      {role && <button className="icon-btn" onClick={onEdit} title="Edit agent" aria-label="Edit agent"><Pencil size={17} /></button>}
      <button className="icon-btn" onClick={toggleSide} title="Side chats" aria-label="Toggle side chats" aria-expanded={showSide}>
        {showSide ? <PanelRightClose size={19} /> : <PanelRightOpen size={19} />}
      </button>
    </header>
    {thread ? <>
      <ThreadMessages key={thread.id} threadId={thread.id} onFork={onFork} focusMessageId={messageId} stickToBottom />
      <div className="chat-composer"><Composer key={thread.id} placeholder={thread.status === "archived" ? "Thread archived" : "Message this agent…"}
        disabled={thread.status === "archived"} send={async (content) => {
          const { message } = await call("threads.send", { threadId: thread.id, content, wake: true });
          useHelmStore.setState((state) => applyEvent(state, { type: "message.created", message }));
        }} /></div>
    </> : <Empty>{role ? "The daemon has not provisioned a main thread for this role." : "Select an agent to start."}</Empty>}
  </section>;
}

export function AgentsView() {
  const state = useHelmStore();
  const { roles, threads, threadId, openThread, call, tasks, session } = state;
  const [roleId, setRoleId] = useState<AgentRole["id"]>();
  const [selectedId, setSelectedId] = useState<Thread["id"] | undefined>(threadId);
  const [showSide, setShowSide] = useState(true);
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<AgentRole>();
  const [newChat, setNewChat] = useState(false);
  const action = useAction();

  useEffect(() => {
    if (threadId) {
      setSelectedId(threadId);
      setShowSide(true);
    }
  }, [threadId]);
  const role = roles.find((item) => item.id === threads.find((thread) => thread.id === selectedId)?.roleId)
    ?? roles.find((item) => item.id === roleId) ?? roles[0];
  const roleThreads = threads.filter((item) => item.roleId === role?.id);
  const main = roleThreads.find((thread) => thread.kind === "role_main");
  const current = roleThreads.find((thread) => thread.id === selectedId) ?? main;
  const side = roleThreads.filter((thread) => thread.kind === "side_chat").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const unread = side.reduce((count, item) => count + item.unreadCount, 0);
  const select = (thread?: Thread) => { setSelectedId(thread?.id); if (thread) openThread(thread.id); };
  const createSide = async (title: string, source?: Thread, message?: ThreadMessage, taskId?: Thread["taskId"]) => {
    if (!role) return;
    const { thread } = await call("threads.create", {
      roleId: role.id, kind: "side_chat", title, taskId: taskId ?? source?.taskId, parentThreadId: source?.id, branchFromMessageId: message?.id,
    });
    useHelmStore.setState((state) => ({ threads: upsert(state.threads, thread) }));
    select(thread);
    setShowSide(true);
    setNewChat(false);
  };

  return <main className="agents-page">
    <PageHeading title="Agents" subtitle="Your role packs and their conversations." actions={
      <button className="btn primary" onClick={() => setModal(true)}><Plus size={16} /> New agent</button>
    } />
    <div className="agent-layout" data-side={showSide}>
      <aside className="surface agents-roster">
        <header><h2>Roles</h2><Badge>{roles.length}</Badge></header>
        {roles.map((item) => <button className="agent-item" key={item.id} data-active={role?.id === item.id} onClick={() => {
          setRoleId(item.id); select(threads.find((thread) => thread.kind === "role_main" && thread.roleId === item.id));
        }}><RoleAvatar slug={item.slug} /><span><strong>{item.name}</strong><small>{item.isDefaultPack ? "Role pack" : textLabel(item.kind)}</small></span></button>)}
        {!roles.length && <p className="muted pad">No agent roles.</p>}
      </aside>
      <ActiveChat key={session} role={role} thread={current} showSide={showSide} toggleSide={() => setShowSide(!showSide)}
        onFork={(message) => createSide(`Branch · ${current?.title || role?.name}`, current, message)} onEdit={() => setEditing(role)} />
      {showSide && <aside className="surface side-chats"><header>
        <div><h2>Side chats</h2>{unread > 0 && <Badge tone="accent">{unread}</Badge>}</div>
        <button className="icon-btn" title="New side chat" aria-label="New side chat" disabled={!role} onClick={() => setNewChat(true)}><Plus size={17} /></button>
      </header>
        {side.map((thread) => <article className="side-chat" key={thread.id} data-active={current?.id === thread.id}>
          <button className="side-chat-title" onClick={() => select(thread)}><MessageCircle size={15} /><strong>{thread.title || "Untitled side chat"}</strong>
            {thread.unreadCount > 0 && <i className="unread-dot" aria-label="Unread" />}</button>
          <div className="side-chat-meta">{thread.status === "archived" ? <Badge>Archived</Badge>
            : thread.autoArchiveOnTaskLand ? <Badge tone="accent">Auto-archives on task ship</Badge> : <span>{age(thread.updatedAt)}</span>}</div>
          <div className="side-chat-actions">
            <button className="icon-btn" aria-label="Fork side chat" title="Fork / branch" disabled={action.busy}
              onClick={() => void action.run(() => createSide(`Branch · ${thread.title}`, thread))}><GitBranch size={15} /></button>
            {thread.status !== "archived" && <button className="icon-btn" aria-label="Archive side chat" title="Archive chat" disabled={action.busy} onClick={() => void action.run(async () => {
              await call("threads.archive", { threadId: thread.id });
              useHelmStore.setState((s) => ({ threads: s.threads.map((item) => item.id === thread.id ? { ...item, status: "archived" } : item) }));
            })}><Archive size={15} /></button>}
            {thread.taskId && <button className="icon-btn" aria-label="Open linked task" title="Open linked task"
              onClick={() => state.openTask(thread.taskId)}><ArrowUpRight size={15} /></button>}
          </div>
        </article>)}
        {!side.length && <p className="muted pad">No side chats for this role.</p>}
      </aside>}
    </div>
    {modal && <AgentForm close={() => setModal(false)} onSaved={(item) => { setRoleId(item.id); select(undefined); }} />}
    {editing && <AgentForm role={editing} close={() => setEditing(undefined)} />}
    {newChat && <Modal title="New side chat" onClose={() => setNewChat(false)}>
      <form className="modal-form" onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const taskId = tasks.find((item) => item.id === form.get("task"))?.id;
        void action.run(() => createSide(String(form.get("title")).trim(), main, undefined, taskId));
      }}>
        <label>Title<input name="title" autoFocus required placeholder="What are you exploring?" /></label>
        <label>Linked task<select name="task"><option value="">No task</option>
          {tasks.map((task) => <option key={task.id} value={task.id}>{task.key} · {task.title}</option>)}
        </select></label>
        <button className="btn primary" disabled={action.busy}>Create side chat</button>
      </form>
    </Modal>}
  </main>;
}
