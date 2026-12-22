import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowUpRight, Bell, FileText, Lightbulb, ListChecks, ListTodo, X } from "lucide-react";
import { isTerminalRunStatus, type AgentId, type Attachment, type MessageDelivery, type AgentRole, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { defaultRoleOf, upsert, applyEvent, useHelmStore } from "../store/useHelmStore";
import { ChatPane } from "./ChatPane";
import { CopyDebugLinkButton } from "./CopyDebugLinkButton";
import { ChatWelcome, useThreadRead, type StarterPrompt } from "./ThreadMessages";
import { EmptyState, RoleAvatar, type ComposerSeed } from "./ui";
import { modKey } from "../lib/presentation";
import { helmWaiting, isWaiting } from "../lib/attention";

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

export { resolveTabContext, TabContextChip, type TabContextChoice } from "./ChatPane";

/** Send to an agent's thread, or wake it with a first message when it has none yet. */
export async function sendToAgent(roleId: AgentId, threadId: ThreadId | undefined, content: string, opts?: { delivery?: MessageDelivery; attachments?: Attachment[] }): Promise<ThreadId> {
  const attachments = opts?.attachments?.length ? { attachments: opts.attachments } : {};
  const { call, callSystem } = useHelmStore.getState();
  if (threadId) {
    const { message } = await call("threads.send", { threadId, content, wake: true, ...(opts?.delivery ? { delivery: opts.delivery } : {}), ...attachments });
    useHelmStore.setState((state) => applyEvent(state, { type: "message.created", message }));
    return threadId;
  }
  const started = await callSystem("run.dispatch", { agent: roleId, content, ...attachments });
  const { items } = await call("threads.list", { limit: 100 });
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
      { label: "What needs my attention?", icon: Bell },
      { label: "Review my open tasks", prompt: "Review my open tasks and suggest what to tackle next.", icon: ListTodo },
    ];
}

/** The drawer's title: Helm (one agent) with live / needs-you markers. */
export function HelmDrawerTitle({ role, running = false, waiting = false }: { role?: AgentRole; running?: boolean; waiting?: boolean }) {
  return <div className="inline-flex h-8 min-w-0 flex-1 items-center gap-2 pl-1" data-helm-title>
    <RoleAvatar slug={role?.slug} size="sm" live={running} />
    <span className="min-w-0 truncate text-sm font-semibold text-fg">{role ? "Helm" : "Helm is not set up"}</span>
    {waiting && <span className="size-1.5 shrink-0 rounded-full bg-warn" role="img" data-drawer-waiting
      aria-label="Helm needs your input" title="Helm needs your input" />}
  </div>;
}

/** Collapsible right-hand chat with Helm, docked beside a Web App or Browser tab. */
export function AgentDrawer({ contextTabId }: { contextTabId?: number }) {
  const { role, thread, running, toggleAgentDrawer, openChat, waiting } = useHelmStore(useShallow((state) => {
    const role = defaultRoleOf(state);
    const chats = role ? state.threads.filter((item) => !item.handoff && item.kind !== "task_thread") : [];
    const thread = chats.find((item) => item.kind === "role_main")
      ?? chats.filter((item) => item.status === "active").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    return {
      role, thread,
      running: !!thread && state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)),
      toggleAgentDrawer: state.toggleAgentDrawer, openChat: state.openChat,
      // A pending secure-input request anywhere in Helm's chats.
      waiting: isWaiting(helmWaiting(state)),
    };
  }));
  const { width, handle } = useDrawerWidth();
  const [seed, setSeed] = useState<ComposerSeed>();
  useThreadRead(thread?.id);
  const archived = thread?.status === "archived";

  return <aside aria-label="Agent drawer" className="relative flex shrink-0 flex-col border-l border-line bg-rail" style={{ width }}>
    <div role="separator" aria-orientation="vertical" aria-label="Resize agent drawer" aria-valuemin={DRAWER_MIN_WIDTH}
      aria-valuemax={DRAWER_MAX_WIDTH} aria-valuenow={width} tabIndex={0} title="Drag to resize · double-click to reset" data-drawer-resize {...handle}
      className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:left-[3px] after:w-px after:bg-transparent after:transition-colors hover:after:bg-line-2 focus-visible:after:bg-info" />
    <header className="flex h-11 shrink-0 items-center gap-1 border-b border-line pr-2 pl-2">
      <HelmDrawerTitle role={role} running={running} waiting={waiting} />
      {thread && <CopyDebugLinkButton target={{ kind: "thread", threadId: thread.id }} />}
      {role && <button type="button" className="icon-btn" title="Open full view" aria-label="Open full view" onClick={() => openChat()}>
        <ArrowUpRight size={14} /></button>}
      <button type="button" className="icon-btn" title={`Close (${modKey}J)`} aria-label="Close agent drawer" onClick={() => toggleAgentDrawer(false)}><X size={14} /></button>
    </header>
    {role ? <ChatPane threadId={thread?.id} taskId={thread?.taskId} role={role} running={running} archived={archived}
      placeholder="Ask Helm…" seed={seed} composerKey={role.id} autoAttachTabId={contextTabId}
      emptyState={({ attached }) => <ChatWelcome compact slug={role.slug} title="Ask Helm"
        prompts={drawerStarterPrompts(attached)} onPrompt={(text) => setSeed({ text, nonce: Date.now() })}>
        {attached ? "Ask about this page, or hand off work that needs it." : "Check in, or hand off work. Your first message opens Helm’s main thread."}
      </ChatWelcome>}
      send={(content, opts) => sendToAgent(role.id, thread?.id, content, { delivery: opts.delivery, attachments: opts.attachments })} />
      : <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto">
        <EmptyState compact title="Helm is not set up">Connect a model in Chat to start.</EmptyState>
      </div>}
  </aside>;
}
