import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Globe, Link2, MessageSquare, X } from "lucide-react";
import { isTerminalRunStatus, type AgentId, type PodBrowserTab, type ThreadId, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { formatMessageWithTabContext, sortTabs, tabContextLabel, urlHost } from "../lib/browser";
import { defaultRoleOf, upsert, applyEvent, useHelmStore } from "../store/useHelmStore";
import { ActiveRunBar } from "./ActiveRunBar";
import { ThreadMessages, useThreadRead } from "./ThreadMessages";
import { Composer, cx, EmptyState, Kbd, RoleAvatar } from "./ui";
import { modKey } from "../lib/presentation";

/**
 * Which tab a message references: `undefined` follows the tab on screen, `null` is detached, a number pins a picked tab.
 */
export type TabContextChoice = number | null | undefined;

/** Resolve the attached tab (and its Web App) from a chip choice. */
export function resolveTabContext(choice: TabContextChoice, fallbackTabId: number | undefined, tabs: readonly PodBrowserTab[], apps: readonly WebApp[]) {
  const id = choice === null ? undefined : choice ?? fallbackTabId;
  const tab = id === undefined ? undefined : tabs.find((item) => item.tabId === id);
  const app = tab?.appId ? apps.find((item) => item.id === tab.appId) : undefined;
  return { tab, app };
}

/** Composer chip: shows the attached tab, `×` detaches, clicking picks any open Web App / Browser tab. */
export function TabContextChip({ choice, onChange, fallbackTabId }: {
  choice: TabContextChoice; onChange: (choice: TabContextChoice) => void; fallbackTabId?: number;
}) {
  const { browserTabs, webApps } = useHelmStore(useShallow((state) => ({ browserTabs: state.browserTabs, webApps: state.webApps })));
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const { tab, app } = resolveTabContext(choice, fallbackTabId, browserTabs, webApps);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  if (!browserTabs.length) return null;
  const appFor = (item: PodBrowserTab) => item.appId ? webApps.find((candidate) => candidate.id === item.appId) : undefined;
  return <span ref={root} className="relative inline-flex min-w-0">
    <span className={cx("inline-flex h-6 min-w-0 items-center rounded-md border text-2xs", tab ? "border-line-2 bg-surface text-fg-2" : "border-dashed border-line text-fg-3")}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} title={tab ? `${tab.title || tab.url}\n${tab.url}` : "Reference an open tab"}
        onClick={() => setOpen((value) => !value)} className="inline-flex min-w-0 items-center gap-1.5 px-1.5 hover:text-fg">
        <Link2 size={11} className="shrink-0" />
        <span className="max-w-[200px] truncate">{tab ? tabContextLabel(tab, app) : "Attach tab"}</span>
      </button>
      {tab && <button type="button" aria-label="Detach tab" title="Detach tab" onClick={() => onChange(null)} className="grid h-full place-items-center pr-1 pl-0.5 hover:text-fg">
        <X size={11} /></button>}
    </span>
    {open && <span role="menu" aria-label="Open tabs"
      className="absolute bottom-[calc(100%+6px)] left-0 z-50 flex w-[260px] flex-col rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in">
      {sortTabs(browserTabs).map((item) => {
        const owner = appFor(item);
        return <button key={item.tabId} role="menuitemradio" aria-checked={tab?.tabId === item.tabId} type="button"
          onClick={() => { onChange(item.tabId); setOpen(false); }}
          className={cx("flex h-8 items-center gap-2 rounded-md px-2 text-left text-xs", tab?.tabId === item.tabId ? "bg-active text-fg" : "text-fg-2 hover:bg-hover")}>
          <Globe size={12} className="shrink-0 text-fg-3" />
          <span className="min-w-0 flex-1 truncate">{owner?.name ?? (item.title || item.url)}</span>
          <span className="max-w-[90px] shrink-0 truncate text-2xs text-fg-3">{urlHost(item.url)}</span>
        </button>;
      })}
      {tab && <button type="button" onClick={() => { onChange(null); setOpen(false); }}
        className="mt-1 flex h-8 items-center gap-2 rounded-md border-t border-line px-2 pt-1 text-left text-xs text-fg-3 hover:text-fg-2">
        <X size={12} /> Don’t reference a tab</button>}
    </span>}
  </span>;
}

/** Send to an agent's thread, or wake it with a first message when it has none yet. */
export async function sendToAgent(roleId: AgentId, threadId: ThreadId | undefined, content: string): Promise<ThreadId> {
  const { call, callSystem } = useHelmStore.getState();
  if (threadId) {
    const { message } = await call("threads.send", { threadId, content, wake: true });
    useHelmStore.setState((state) => applyEvent(state, { type: "message.created", message }));
    return threadId;
  }
  const started = await callSystem("run.dispatch", { agent: roleId, content });
  const { items } = await call("threads.list", { roleId, limit: 100 });
  useHelmStore.setState((state) => ({ threads: items.reduce(upsert, state.threads) }));
  return started.threadId as ThreadId;
}

/** Collapsible right-hand chat with any agent, docked beside a Web App or Browser tab. */
export function AgentDrawer({ contextTabId }: { contextTabId?: number }) {
  const { roles, role, thread, running, setAgentDrawerRole, toggleAgentDrawer, openAgent, browserTabs, webApps } = useHelmStore(useShallow((state) => {
    const role = (state.agentDrawerRoleId && state.roles.find((item) => item.id === state.agentDrawerRoleId)) || defaultRoleOf(state);
    const own = role ? state.threads.filter((item) => item.roleId === role.id) : [];
    const thread = own.find((item) => item.kind === "role_main")
      ?? own.filter((item) => item.status === "active").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    return {
      roles: state.roles, role, thread,
      running: !!thread && state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)),
      setAgentDrawerRole: state.setAgentDrawerRole, toggleAgentDrawer: state.toggleAgentDrawer, openAgent: state.openAgent,
      browserTabs: state.browserTabs, webApps: state.webApps,
    };
  }));
  const [choice, setChoice] = useState<TabContextChoice>(undefined);
  // A new on-screen tab re-attaches by default.
  useEffect(() => { setChoice(undefined); }, [contextTabId]);
  useThreadRead(thread?.id);

  return <aside aria-label="Agent drawer" className="flex w-[380px] shrink-0 flex-col border-l border-line bg-rail">
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
      <RoleAvatar slug={role?.slug} size="sm" live={running} />
      <select aria-label="Agent" className="field h-7 min-w-0 flex-1 text-sm" value={role?.id ?? ""} disabled={!roles.length}
        onChange={(event) => setAgentDrawerRole(event.target.value as AgentId)}>
        {!roles.length && <option value="">No agents</option>}
        {roles.map((item) => <option key={item.id} value={item.id}>{item.name}{item.kind !== "permanent" ? " (temp)" : ""}</option>)}
      </select>
      {role && <button type="button" className="icon-btn" title="Open full view" aria-label="Open full view" onClick={() => openAgent(role.id)}>
        <ArrowUpRight size={14} /></button>}
      <button type="button" className="icon-btn" title={`Close (${modKey}J)`} aria-label="Close agent drawer" onClick={() => toggleAgentDrawer(false)}><X size={14} /></button>
    </header>
    {thread ? <ThreadMessages key={thread.id} threadId={thread.id} />
      : <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto">
        <EmptyState compact icon={MessageSquare} title={role ? `Ask ${role.name}` : "No agents yet"}>
          {role ? "Ask about this page, or hand off work that needs it. Your first message opens the agent’s main thread." : "Create an agent from the sidebar."}
        </EmptyState>
      </div>}
    {role && <div className="shrink-0 px-3 pb-3">
      {thread && <ActiveRunBar threadId={thread.id} taskId={thread.taskId} />}
      <Composer key={role.id} placeholder={`Ask ${role.name}…`} disabled={thread?.status === "archived"}
        hint={browserTabs.length ? <TabContextChip choice={choice} onChange={setChoice} fallbackTabId={contextTabId} />
          : <><Kbd>↵</Kbd> send</>}
        send={async (text) => {
          const { tab, app } = resolveTabContext(choice, contextTabId, browserTabs, webApps);
          await sendToAgent(role.id, thread?.id, formatMessageWithTabContext(text, tab, app));
        }} />
    </div>}
  </aside>;
}
