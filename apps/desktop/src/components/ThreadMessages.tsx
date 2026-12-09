import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ChevronDown, GitBranch, Globe, History, MessageSquare, Paperclip, RotateCcw, Wrench } from "lucide-react";
import type { AgentRun, ThreadId, ThreadMessage, ToolCall } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { parseMessageTabContext, urlHost, type MessageTabRef } from "../lib/browser";
import { dateTime, latestRun, shortTime } from "../lib/presentation";
import { markThreadRead, useHelmStore, type HelmState } from "../store/useHelmStore";
import { cx, EmptyState, Initial, Markdown, Pill, RoleAvatar, Spinner, useAction, type Tone } from "./ui";

export function useThreadRead(id?: ThreadId) {
  const unreadCount = useHelmStore((state) => id ? state.threads.find((item) => item.id === id)?.unreadCount ?? 0 : 0);
  const load = useHelmStore((state) => state.loadMessages);
  const notify = useHelmStore((state) => state.notify);
  useEffect(() => {
    if (id) void load(id).catch((error: Error) => notify(error.message));
  }, [id, load, notify]);
  useEffect(() => {
    if (id && unreadCount) void markThreadRead(id).catch((error: Error) => notify(error.message));
  }, [id, unreadCount, notify]);
}

const toolTone: Record<ToolCall["status"], Tone> = { pending: "quiet", running: "info", succeeded: "ok", failed: "bad", blocked: "warn" };

/** One-line preview of a tool call's arguments: `{"path":"src/a.ts"}` → `path: src/a.ts`. */
export function toolArgsPreview(input: unknown, max = 60): string {
  if (input === undefined || input === null) return "";
  let text: string;
  if (typeof input === "object" && !Array.isArray(input)) {
    text = Object.entries(input as Record<string, unknown>)
      .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join(", ");
  } else {
    text = typeof input === "string" ? input : JSON.stringify(input);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function pretty(value: unknown) {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function ToolCallChip({ call }: { call: ToolCall }) {
  const [open, setOpen] = useState(false);
  const preview = toolArgsPreview(call.input);
  return <div className={cx("flex min-w-0 max-w-full flex-col", open && "w-full")}>
    <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} title={call.error ?? `${call.tool} · ${call.status}`}
      className={cx("pill max-w-full gap-1.5 text-left transition-colors hover:border-line-2", toneClassFor(call.status))}>
      {call.status === "running" ? <Spinner size={10} className="text-current" /> : <Wrench size={10} />}
      <span className="shrink-0 font-mono">{call.tool}</span>
      {preview && <span className="min-w-0 truncate font-mono opacity-70">{preview}</span>}
      {call.status === "blocked" && <span className="shrink-0">· needs decision</span>}
      {call.status === "failed" && <span className="shrink-0">· failed</span>}
      <ChevronDown size={10} className={cx("shrink-0 transition-transform", open && "rotate-180")} />
    </button>
    {open && <div className="mt-1.5 flex flex-col gap-1.5 rounded-lg border border-line bg-canvas p-2.5 font-mono text-2xs leading-4 animate-fade-in">
      <p className="text-fg-3">{call.status}{call.startedAt ? ` · ${dateTime(call.startedAt)}` : ""}</p>
      {call.input !== undefined && <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap text-fg-2 selectable">{pretty(call.input)}</pre>}
      {call.output !== undefined && <><p className="text-fg-3">output</p>
        <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap text-fg-2 selectable">{pretty(call.output)}</pre></>}
      {call.error && <p className="whitespace-pre-wrap text-bad selectable">{call.error}</p>}
    </div>}
  </div>;
}

const toneClassFor = (status: ToolCall["status"]) => ({ ok: "pill-ok", warn: "pill-warn", bad: "pill-bad", info: "pill-info", quiet: "" })[toolTone[status]];

function ToolCalls({ calls }: { calls: ToolCall[] }) {
  if (!calls.length) return null;
  return <div className="mt-2 flex flex-wrap gap-1">{calls.map((call) => <ToolCallChip key={call.id} call={call} />)}</div>;
}

/** The `[Browser Tab #…]` reference an owner message was sent with, as a chip that jumps to the tab when it is still open. */
export function TabRefChip({ tabRef }: { tabRef: MessageTabRef }) {
  const { appId, open } = useHelmStore(useShallow((state) => {
    const tab = state.browserTabs.find((item) => item.tabId === tabRef.tabId);
    return { open: !!tab, appId: tab?.appId };
  }));
  const go = () => {
    const state = useHelmStore.getState();
    if (appId) return state.openWebApp(appId);
    state.openBrowser(tabRef.tabId);
    void state.updateBrowserTab({ tabId: tabRef.tabId, active: true }).catch(() => {});
  };
  return <button type="button" disabled={!open} onClick={go} data-tab-ref={tabRef.tabId}
    title={`${tabRef.url}${open ? "\nOpen this tab" : "\nThis tab is no longer open"}`}
    className="mb-1.5 inline-flex h-6 max-w-full items-center gap-1.5 rounded-md border border-line bg-surface px-1.5 text-2xs text-fg-2 transition-colors enabled:hover:border-line-2 enabled:hover:text-fg disabled:opacity-60">
    <Globe size={11} className="shrink-0 text-fg-3" />
    <span className="min-w-0 truncate font-medium">{tabRef.label}</span>
    <span className="max-w-[140px] shrink-0 truncate text-fg-3">{urlHost(tabRef.url)}</span>
  </button>;
}

export const MessageRow = memo(function MessageRow({ message, fallbackSlug, focused, chat, onFork }: {
  message: ThreadMessage; fallbackSlug?: string; focused: boolean; chat: boolean; onFork?: (message: ThreadMessage) => Promise<unknown>;
}) {
  const isAgent = message.authorType === "agent";
  const slug = useHelmStore((state) => isAgent ? state.roles.find((item) => item.id === message.authorId)?.slug ?? fallbackSlug : undefined);
  const owner = message.authorType === "owner" || message.authorType === "team_member";
  const action = useAction();
  const { tabRef, body } = useMemo(() => owner ? parseMessageTabContext(message.content) : { tabRef: undefined, body: message.content },
    [owner, message.content]);
  return <article id={message.id}
    className={cx("group relative flex gap-3", focused && "-mx-3 rounded-lg bg-info-soft px-3 py-2")}>
    {isAgent ? <RoleAvatar slug={slug} /> : <Initial name={message.authorName || "System"} />}
    <div className="min-w-0 flex-1">
      <header className="flex h-6 items-center gap-2">
        <strong className="text-sm font-semibold text-fg">{message.authorName || (message.authorType === "system" ? "Helm" : "Unknown")}</strong>
        {message.authorType === "system" && <Pill>system</Pill>}
        <time className="text-2xs text-fg-3 tnum" title={dateTime(message.createdAt)}>{shortTime(message.createdAt)}</time>
        {onFork && <button className="icon-btn ml-auto size-6 opacity-0 group-hover:opacity-100 focus-visible:opacity-100" type="button" title="Branch a side chat from here"
          aria-label="Branch from this message" disabled={action.busy} onClick={() => void action.run(() => onFork(message))}><GitBranch size={12} /></button>}
      </header>
      <div className={cx("min-w-0", owner && chat && "mt-1 rounded-lg border border-line bg-surface px-3.5 py-2.5")}>
        {tabRef && <TabRefChip tabRef={tabRef} />}
        <Markdown content={body} />
      </div>
      <ToolCalls calls={message.toolCalls} />
      {message.attachments.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{message.attachments.map((item) =>
        <Pill key={item.id}><Paperclip size={10} />{item.name}</Pill>)}</div>}
    </div>
  </article>;
});

const StreamingRow = memo(function StreamingRow({ id, slug, name }: { id: string; slug?: string; name?: string }) {
  const text = useHelmStore((state) => state.streaming[id]?.text ?? "");
  return <article aria-live="polite" className="flex gap-3">
    <RoleAvatar slug={slug} live />
    <div className="min-w-0 flex-1">
      <header className="flex h-6 items-center gap-2"><strong className="text-sm font-semibold text-fg">{name ?? "Agent"}</strong>
        <span className="flex items-center gap-1 text-2xs text-info"><span className="size-1.5 animate-pulse rounded-full bg-info" />Streaming</span></header>
      <div className="relative">
        <Markdown content={text || "…"} />
        <span aria-hidden className="ml-0.5 inline-block h-4 w-[2px] translate-y-0.5 animate-pulse bg-fg-2" />
      </div>
    </div>
  </article>;
});

/** Clean error banner + Retry when the thread's most recent run failed. */
export function FailedRunBanner({ run }: { run: AgentRun }) {
  const retry = useHelmStore((state) => state.retryThread);
  const action = useAction();
  return <div role="alert" className="flex items-start gap-3 rounded-xl border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft px-4 py-3 shadow-card">
    <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
    <div className="min-w-0 flex-1">
      <p className="text-sm font-semibold text-fg">Agent run failed</p>
      <p className="mt-0.5 line-clamp-4 text-sm whitespace-pre-wrap text-fg-2 selectable" title={run.error}>{run.error?.trim() || "The run stopped without an error message."}</p>
      {run.finishedAt && <p className="mt-1 text-2xs text-fg-3 tnum">{dateTime(run.finishedAt)} · {run.model}</p>}
    </div>
    <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" disabled={action.busy} onClick={() => void action.run(() => retry(run.threadId))}>
      {action.busy ? <Spinner size={11} /> : <RotateCcw size={12} />} Retry</button>
  </div>;
}

/** Everything the transcript needs, selected so unrelated frames (other threads' deltas, sync progress) don't re-render it. */
export function selectThreadView(threadId?: ThreadId) {
  return (state: HelmState) => {
    const thread = threadId ? state.threads.find((item) => item.id === threadId) : undefined;
    const agent = thread ? state.roles.find((item) => item.id === thread.roleId) : undefined;
    const run = latestRun(state.runs, threadId);
    return {
      messages: threadId ? state.messages[threadId] : undefined,
      agentSlug: agent?.slug,
      agentName: agent?.name,
      pendingIds: Object.keys(state.streaming).filter((id) => state.streaming[id]!.threadId === threadId).join("\n"),
      hasOlder: !!threadId && !!state.messageCursors[threadId],
      failedRun: run?.status === "failed" ? run : undefined,
      loadOlder: state.loadOlderMessages,
    };
  };
}

/** Bytes streamed so far on a thread (a cheap, comparable signal for auto-scroll). */
export function selectStreamSignal(threadId?: ThreadId) {
  return (state: HelmState) => {
    let size = 0;
    for (const item of Object.values(state.streaming)) if (item.threadId === threadId) size += item.text.length + 1;
    return size;
  };
}

/**
 * Thread transcript. `chat` is the roomy agent canvas; `document` is the compact
 * inline form used inside the task inspector. Neither uses chat bubbles for agents.
 */
export function ThreadMessages({ threadId, onFork, focusMessageId, variant = "chat" }: {
  threadId?: ThreadId; focusMessageId?: ThreadMessage["id"]; onFork?: (message: ThreadMessage) => Promise<unknown>;
  /** `drawer` is the chat transcript with compact padding, for the narrow Agent Drawer. */
  variant?: "chat" | "drawer" | "document";
}) {
  const view = useHelmStore(useShallow(selectThreadView(threadId)));
  const streamed = useHelmStore(selectStreamSignal(threadId));
  const { messages: messagesForThread, agentSlug, agentName, hasOlder, failedRun } = view;
  const pending = useMemo(() => view.pendingIds ? view.pendingIds.split("\n") : [], [view.pendingIds]);
  const timeline = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const older = useAction();
  const [atBottom, setAtBottom] = useState(true);
  const chat = variant !== "document";
  const compact = variant === "drawer";
  useEffect(() => {
    if (chat && nearBottom.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [chat, threadId, messagesForThread, streamed, failedRun]);
  useEffect(() => {
    if (focusMessageId && messagesForThread?.some((message) => message.id === focusMessageId)) {
      document.getElementById(focusMessageId)?.scrollIntoView({ block: "center" });
    }
  }, [focusMessageId, messagesForThread]);
  const items = useMemo(() => [...(messagesForThread ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)), [messagesForThread]);
  // Hide the banner once a newer message (e.g. the owner's follow-up) landed after the failure.
  const showFailure = failedRun && !items.some((message) => message.createdAt > (failedRun.finishedAt ?? failedRun.startedAt ?? ""));

  const loadOlder = () => {
    if (!threadId) return;
    const node = timeline.current;
    const before = node ? node.scrollHeight - node.scrollTop : 0;
    void older.run(async () => {
      await view.loadOlder(threadId);
      // Keep the reader's place: older messages grow the list upward.
      requestAnimationFrame(() => { if (node) node.scrollTop = node.scrollHeight - before; });
    });
  };

  const jumpToLatest = () => {
    const node = timeline.current;
    nearBottom.current = true;
    setAtBottom(true);
    node?.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
  };

  const list = <div className={cx("flex flex-col", compact ? "w-full gap-4 px-4 py-4" : chat ? "mx-auto w-full max-w-[760px] gap-6 px-8 py-8" : "gap-5")}>
    {hasOlder && <button type="button" onClick={loadOlder} disabled={older.busy}
      className="mx-auto flex h-7 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-xs text-fg-3 shadow-card transition-colors hover:border-line-2 hover:text-fg-2">
      {older.busy ? <Spinner size={11} /> : <History size={12} />} Load older messages</button>}
    {!items.length && !pending.length && !showFailure && (chat
      ? <EmptyState icon={MessageSquare} title={`Start a conversation${agentName ? ` with ${agentName}` : ""}`}>
        Ask a question, hand off work, or paste context. Replies stream in live.</EmptyState>
      : <p className="text-sm text-fg-3">{threadId ? "No messages yet. Reply below to brief the agent." : "No thread yet. Your first reply creates one and dispatches the owner role."}</p>)}
    {items.map((message) => <MessageRow key={message.id} message={message} fallbackSlug={agentSlug} focused={message.id === focusMessageId}
      chat={chat} onFork={onFork} />)}
    {pending.map((id) => <StreamingRow key={id} id={id} slug={agentSlug} name={agentName} />)}
    {showFailure && <FailedRunBanner run={failedRun} />}
  </div>;

  if (!chat) return list;
  return <div className="relative flex min-h-0 flex-1 flex-col" data-transcript={variant}>
    <div ref={timeline} className="min-h-0 flex-1 overflow-y-auto"
      onScroll={(event) => {
        const node = event.currentTarget;
        nearBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
        if (nearBottom.current !== atBottom) setAtBottom(nearBottom.current);
      }}>{list}</div>
    {!atBottom && <button type="button" onClick={jumpToLatest} aria-label="Jump to latest message"
      className="absolute bottom-3 left-1/2 z-10 flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full border border-line-2 bg-raised px-3 text-xs text-fg-2 shadow-pop transition-colors animate-fade-in hover:text-fg">
      <ArrowDown size={12} /> Jump to latest</button>}
  </div>;
}
