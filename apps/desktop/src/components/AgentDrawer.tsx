import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowUpRight, Check, ChevronDown, FileText, Globe, Inbox, Lightbulb, Link2, ListChecks, ListTodo, X } from "lucide-react";
import { isTerminalRunStatus, type AgentId, type AgentRole, type PodBrowserTab, type ThreadId, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { formatMessageWithTabContext, sortTabs, tabContextLabel, urlHost } from "../lib/browser";
import { defaultRoleOf, upsert, applyEvent, useHelmStore } from "../store/useHelmStore";
import { ActiveRunBar } from "./ActiveRunBar";
import { CopyDebugLinkButton } from "./CopyDebugLinkButton";
import { ModelSwitcher } from "./ModelSwitcher";
import { ChatWelcome, ThreadMessages, useThreadRead, type StarterPrompt } from "./ThreadMessages";
import { Composer, cx, EmptyState, Kbd, RoleAvatar, type ComposerSeed } from "./ui";
import { modKey } from "../lib/presentation";
import { isWaiting, roleWaiting } from "../lib/attention";

export const DRAWER_MIN_WIDTH = 320;
export const DRAWER_MAX_WIDTH = 720;
export const DRAWER_DEFAULT_WIDTH = 420;
const DRAWER_WIDTH_KEY = "helm.agentDrawerWidth";

export const clampDrawerWidth = (value: number) =>
  Number.isFinite(value) ? Math.round(Math.min(DRAWER_MAX_WIDTH, Math.max(DRAWER_MIN_WIDTH, value))) : DRAWER_DEFAULT_WIDTH;

function readDrawerWidth(): number {
  try {
    const raw = localStorage.getItem(DRAWER_WIDTH_KEY);
    return raw ? clampDrawerWidth(Number(raw)) : DRAWER_DEFAULT_WIDTH;
  } catch {
    return DRAWER_DEFAULT_WIDTH;
  }
}

function saveDrawerWidth(width: number) {
  try { localStorage.setItem(DRAWER_WIDTH_KEY, String(width)); } catch { /* storage unavailable: width lasts this session */ }
}

/**
 * Drawer width, dragged from its left edge. While dragging, the native tab is hidden (as for a modal):
 * a `WebContentsView` would otherwise swallow the pointer once it crosses into the page.
 */
function useDrawerWidth() {
  const [width, setWidth] = useState(readDrawerWidth);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const latest = useRef(width);
  latest.current = width;
  const end = () => {
    if (!drag.current) return;
    drag.current = null;
    useHelmStore.getState().popOverlayModal();
    saveDrawerWidth(latest.current);
  };
  useEffect(() => () => { if (drag.current) { drag.current = null; useHelmStore.getState().popOverlayModal(); } }, []);
  return {
    width,
    handle: {
      onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { startX: event.clientX, startWidth: latest.current };
        useHelmStore.getState().pushOverlayModal();
      },
      onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
        if (drag.current) setWidth(clampDrawerWidth(drag.current.startWidth + drag.current.startX - event.clientX));
      },
      onPointerUp: end,
      onPointerCancel: end,
      onLostPointerCapture: end,
      onDoubleClick: () => { setWidth(DRAWER_DEFAULT_WIDTH); saveDrawerWidth(DRAWER_DEFAULT_WIDTH); },
      onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const step = event.key === "ArrowLeft" ? 16 : event.key === "ArrowRight" ? -16 : 0;
        if (!step) return;
        event.preventDefault();
        const next = clampDrawerWidth(latest.current + step);
        setWidth(next);
        saveDrawerWidth(next);
      },
    },
  };
}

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
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } };
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", away); window.removeEventListener("keydown", escape, true); };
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

/** Starter prompts for the drawer: page-aware when a tab is attached, otherwise a quick check-in. */
export function drawerStarterPrompts(hasTab: boolean): StarterPrompt[] {
  return hasTab
    ? [
      { label: "Summarize this page", icon: FileText },
      { label: "Find key action items", prompt: "Find the key action items on this page.", icon: ListChecks },
      { label: "Explain what I’m looking at", prompt: "Explain what I’m looking at on this page.", icon: Lightbulb },
    ]
    : [
      { label: "What needs my attention?", icon: Inbox },
      { label: "Review my open tasks", prompt: "Review my open tasks and suggest what to tackle next.", icon: ListTodo },
    ];
}

/**
 * Drawer header agent picker: avatar + name + chevron (and a quiet dot when any agent waits on you).
 * Opens a compact listbox matching the composer's model switcher.
 */
export function AgentSwitcher({ roles, role, running = false, waiting, onPick, defaultOpen = false }: {
  roles: readonly AgentRole[]; role?: AgentRole; running?: boolean; waiting?: ReadonlySet<string>;
  onPick: (id: AgentId) => void; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } };
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", escape, true);
    requestAnimationFrame(() => (list.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? list.current?.querySelector<HTMLElement>("[role=option]"))?.focus());
    return () => { document.removeEventListener("mousedown", away); window.removeEventListener("keydown", escape, true); };
  }, [open]);
  const moveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const options = [...(list.current?.querySelectorAll<HTMLElement>("[role=option]") ?? [])];
    const index = options.indexOf(document.activeElement as HTMLElement);
    options[(index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length]?.focus();
  };
  const anyWaiting = !!waiting?.size;
  return <div ref={root} className="relative min-w-0 flex-1" data-agent-switcher>
    <button type="button" aria-label="Agent" aria-haspopup="listbox" aria-expanded={open} disabled={!roles.length}
      title={role ? `${role.name} — switch agent` : "No agents"} onClick={() => setOpen((value) => !value)}
      className={cx("inline-flex h-8 max-w-full min-w-0 items-center gap-2 rounded-lg pr-1.5 pl-1 text-left transition-colors hover:bg-hover disabled:opacity-50", open && "bg-hover")}>
      <RoleAvatar slug={role?.slug} size="sm" live={running} />
      <span className="min-w-0 truncate text-sm font-semibold text-fg">{role?.name ?? "No agents"}</span>
      {role && role.kind !== "permanent" && <span className="shrink-0 text-2xs text-fg-3">temp</span>}
      {anyWaiting && <span className="size-1.5 shrink-0 rounded-full bg-warn" role="img" data-drawer-waiting
        aria-label="An agent needs your approval or input" title="An agent needs your approval or input — pick it below" />}
      <ChevronDown size={13} className={cx("shrink-0 text-fg-3 transition-transform duration-150", open && "rotate-180")} />
    </button>
    {open && <div ref={list} role="listbox" aria-label="Agents" onKeyDown={moveFocus}
      className="absolute top-[calc(100%+6px)] left-0 z-50 flex max-h-[min(360px,60vh)] w-[260px] max-w-[calc(100vw-24px)] flex-col gap-0.5 overflow-y-auto rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in">
      <p className="px-2 pt-1 pb-1.5 text-[10px] font-semibold tracking-[0.06em] text-fg-3 uppercase">Agents</p>
      {roles.map((item) => {
        const selected = item.id === role?.id;
        const needs = waiting?.has(item.id);
        return <button key={item.id} type="button" role="option" aria-selected={selected} data-waiting={needs || undefined}
          aria-label={`${item.name}${item.kind !== "permanent" ? " (temp)" : ""}${needs ? ", needs approval" : ""}`}
          onClick={() => { onPick(item.id); setOpen(false); }}
          className={cx("flex h-9 min-w-0 shrink-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm outline-none transition-colors focus-visible:bg-hover",
            selected ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
          <RoleAvatar slug={item.slug} size="sm" />
          <span className="min-w-0 flex-1 truncate">{item.name}</span>
          {item.kind !== "permanent" && <span className="shrink-0 text-2xs text-fg-3">temp</span>}
          {needs && <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-warn">
            <span aria-hidden className="size-1.5 rounded-full bg-warn" />Needs approval</span>}
          {selected && <Check size={13} className="shrink-0 text-fg" />}
        </button>;
      })}
    </div>}
  </div>;
}

/** Collapsible right-hand chat with any agent, docked beside a Web App or Browser tab. */
export function AgentDrawer({ contextTabId }: { contextTabId?: number }) {
  const { roles, role, thread, running, setAgentDrawerRole, toggleAgentDrawer, openAgent, browserTabs, webApps, waitingIds } = useHelmStore(useShallow((state) => {
    const role = (state.agentDrawerRoleId && state.roles.find((item) => item.id === state.agentDrawerRoleId)) || defaultRoleOf(state);
    const own = role ? state.threads.filter((item) => item.roleId === role.id) : [];
    const thread = own.find((item) => item.kind === "role_main")
      ?? own.filter((item) => item.status === "active").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    return {
      roles: state.roles, role, thread,
      running: !!thread && state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)),
      setAgentDrawerRole: state.setAgentDrawerRole, toggleAgentDrawer: state.toggleAgentDrawer, openAgent: state.openAgent,
      browserTabs: state.browserTabs, webApps: state.webApps,
      // Agents with a pending approval / secure input (joined, so the selector stays shallow-stable).
      waitingIds: state.roles.filter((item) => isWaiting(roleWaiting(state, item.id))).map((item) => item.id).join("\n"),
    };
  }));
  const waiting = waitingIds ? new Set(waitingIds.split("\n")) : undefined;
  const { width, handle } = useDrawerWidth();
  const [choice, setChoice] = useState<TabContextChoice>(undefined);
  const [seed, setSeed] = useState<ComposerSeed>();
  const attached = resolveTabContext(choice, contextTabId, browserTabs, webApps).tab;
  // A new on-screen tab re-attaches by default.
  useEffect(() => { setChoice(undefined); }, [contextTabId]);
  useThreadRead(thread?.id);

  return <aside aria-label="Agent drawer" className="relative flex shrink-0 flex-col border-l border-line bg-rail" style={{ width }}>
    <div role="separator" aria-orientation="vertical" aria-label="Resize agent drawer" aria-valuemin={DRAWER_MIN_WIDTH}
      aria-valuemax={DRAWER_MAX_WIDTH} aria-valuenow={width} tabIndex={0} title="Drag to resize · double-click to reset" data-drawer-resize {...handle}
      className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:left-[3px] after:w-px after:bg-transparent after:transition-colors hover:after:bg-line-2 focus-visible:after:bg-info" />
    <header className="flex h-11 shrink-0 items-center gap-1 border-b border-line pr-2 pl-2">
      <AgentSwitcher roles={roles} role={role} running={running} waiting={waiting} onPick={setAgentDrawerRole} />
      {thread && <CopyDebugLinkButton target={{ kind: "thread", threadId: thread.id }} />}
      {role && <button type="button" className="icon-btn" title="Open full view" aria-label="Open full view" onClick={() => openAgent(role.id)}>
        <ArrowUpRight size={14} /></button>}
      <button type="button" className="icon-btn" title={`Close (${modKey}J)`} aria-label="Close agent drawer" onClick={() => toggleAgentDrawer(false)}><X size={14} /></button>
    </header>
    {(() => {
      const welcome = role && <ChatWelcome compact slug={role.slug} title={`Ask ${role.name}`}
        prompts={drawerStarterPrompts(!!attached)} onPrompt={(text) => setSeed({ text, nonce: Date.now() })}>
        {attached ? "Ask about this page, or hand off work that needs it." : "Check in, or hand off work. Your first message opens the agent’s main thread."}
      </ChatWelcome>;
      return thread ? <ThreadMessages key={thread.id} threadId={thread.id} variant="drawer" emptyState={welcome} />
        : <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto">
          {welcome || <EmptyState compact title="No agents yet">Create an agent from the sidebar.</EmptyState>}
        </div>;
    })()}
    {role && <div className="shrink-0 px-3 pb-3">
      {thread && <ActiveRunBar threadId={thread.id} taskId={thread.taskId} />}
      <Composer key={role.id} placeholder={`Ask ${role.name}…`} disabled={thread?.status === "archived"} seed={seed}
        hint={browserTabs.length ? <TabContextChip choice={choice} onChange={setChoice} fallbackTabId={contextTabId} />
          : <><Kbd>↵</Kbd> send</>}
        actions={<ModelSwitcher role={role} compact disabled={thread?.status === "archived"} />}
        send={async (text) => {
          const { tab, app } = resolveTabContext(choice, contextTabId, browserTabs, webApps);
          await sendToAgent(role.id, thread?.id, formatMessageWithTabContext(text, tab, app));
        }} />
    </div>}
  </aside>;
}
