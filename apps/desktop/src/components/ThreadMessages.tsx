import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ChevronDown, ChevronRight, Crosshair, Eye, GitBranch, Globe, History, MessageSquare, Paperclip, RotateCcw } from "lucide-react";
import type { AgentRun, ThreadId, ThreadMessage, ToolCall } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { parseMessageTabContext, urlHost, type MessageTabRef } from "../lib/browser";
import { dateTime, latestRun, shortTime } from "../lib/presentation";
import { parsePointContext } from "../lib/point-context";
import { parseTalkToAgentContext, type ParsedTalkContext } from "../lib/talk-context";
import { markThreadRead, useHelmStore, type HelmState } from "../store/useHelmStore";
import { cx, EmptyState, Initial, Markdown, Pill, RoleAvatar, Spinner, useAction } from "./ui";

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

/** Quiet single-line label for a collapsed group of tool calls between messages. */
export function toolCallsSummary(calls: readonly ToolCall[]): string {
  const count = calls.length;
  const base = count === 1 ? "1 tool call" : `${count} tool calls`;
  const running = calls.filter((call) => call.status === "running").length;
  const blocked = calls.filter((call) => call.status === "blocked").length;
  const failed = calls.filter((call) => call.status === "failed").length;
  const notes: string[] = [];
  if (running) notes.push(count === 1 ? "running" : `${running} running`);
  if (blocked) notes.push(count === 1 ? "needs decision" : `${blocked} needs decision`);
  if (failed) notes.push(count === 1 ? "failed" : `${failed} failed`);
  return notes.length ? `${base} · ${notes.join(" · ")}` : base;
}

const toolDotClass: Record<ToolCall["status"], string> = {
  pending: "bg-fg-3/50",
  running: "bg-info",
  succeeded: "bg-fg-3/50",
  blocked: "bg-warn",
  failed: "bg-bad/80",
};

function ToolCallRow({ call, defaultOpen = false }: { call: ToolCall; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const preview = toolArgsPreview(call.input);
  return <div className="flex min-w-0 max-w-full flex-col">
    <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
      title={call.error ?? `${call.tool} · ${call.status}`}
      className="group flex min-w-0 max-w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-xs transition-colors hover:bg-hover">
      {call.status === "running"
        ? <Spinner size={10} className="shrink-0 text-fg-3" />
        : <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", toolDotClass[call.status])} />}
      <span className="shrink-0 font-mono text-fg-2 group-hover:text-fg">{call.tool}</span>
      {preview && <span className="min-w-0 truncate font-mono text-2xs text-fg-3">{preview}</span>}
      {call.status === "blocked" && <span className="shrink-0 text-2xs text-warn">· needs decision</span>}
      {call.status === "failed" && <span className="shrink-0 text-2xs text-bad">· failed</span>}
      <ChevronDown size={10} className={cx("ml-auto shrink-0 text-fg-3 opacity-60 transition-transform", open && "rotate-180")} />
    </button>
    {open && <div className="mt-1 mb-1 flex flex-col gap-1.5 rounded-lg border border-line bg-canvas p-2.5 font-mono text-2xs leading-4 animate-fade-in">
      <p className="text-fg-3">{call.status}{call.startedAt ? ` · ${dateTime(call.startedAt)}` : ""}</p>
      {call.input !== undefined && <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap text-fg-2 selectable">{pretty(call.input)}</pre>}
      {call.output !== undefined && <><p className="text-fg-3">output</p>
        <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap text-fg-2 selectable">{pretty(call.output)}</pre></>}
      {call.error && <p className="whitespace-pre-wrap text-bad selectable">{call.error}</p>}
    </div>}
  </div>;
}

/**
 * Grouped, collapsed-by-default link text for tool calls so transcripts stay focused on conversation.
 * Clicking expands the quiet list of individual calls; clicking a call reveals its input/output.
 */
export function ToolCallsGroup({ calls, between = false, compact = false, defaultExpanded = false, anchorIds }: {
  calls: readonly ToolCall[];
  /** Align with the message text column (`pl-9`) when rendered between messages in the timeline. */
  between?: boolean;
  compact?: boolean;
  defaultExpanded?: boolean;
  anchorIds?: readonly string[];
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  if (!calls.length) return null;
  const running = calls.some((call) => call.status === "running");
  const summary = toolCallsSummary(calls);
  return <div data-tool-calls-group={calls.length}
    className={cx("flex min-w-0 max-w-full flex-col", between ? (compact ? "-my-2 pl-9" : "-my-3 pl-9") : "mt-2")}>
    {anchorIds?.map((id) => <span key={id} id={id} aria-hidden className="sr-only" />)}
    <button type="button" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}
      className="inline-flex max-w-full items-center gap-1 self-start text-left text-xs text-fg-3 transition-colors hover:text-fg-2 hover:underline underline-offset-2 focus-visible:text-fg-2 focus-visible:underline">
      {running && <Spinner size={10} className="shrink-0 text-fg-3" />}
      <span className="truncate">{summary}</span>
      <ChevronRight size={11} className={cx("shrink-0 opacity-60 transition-transform", expanded && "rotate-90")} />
    </button>
    {expanded && <div className="mt-1.5 flex min-w-0 max-w-full flex-col gap-0.5 border-l border-line pl-2.5 animate-fade-in">
      {calls.map((call) => <ToolCallRow key={call.id} call={call} defaultOpen={calls.length === 1} />)}
    </div>}
  </div>;
}

export type TranscriptItem =
  | { kind: "message"; message: ThreadMessage }
  | { kind: "tools"; key: string; anchorIds: string[]; calls: ToolCall[] };

/**
 * Split a sorted message list into conversational messages and grouped tool-call links between them.
 * Consecutive tool-only messages (and a message's own tool calls followed by tool-only turns) merge
 * into one quiet collapsed link so tool traffic never breaks up the conversation.
 */
export function groupTranscriptItems(messages: readonly ThreadMessage[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  const pushTools = (key: string, calls: ToolCall[], anchorId?: string) => {
    if (!calls.length) return;
    const prev = out.at(-1);
    if (prev?.kind === "tools") {
      prev.calls.push(...calls);
      if (anchorId) prev.anchorIds.push(anchorId);
      return;
    }
    out.push({ kind: "tools", key, anchorIds: anchorId ? [anchorId] : [], calls: [...calls] });
  };
  for (const message of messages) {
    const toolOnly = !message.content.trim() && message.attachments.length === 0 && message.toolCalls.length > 0;
    if (toolOnly) {
      pushTools(message.id, message.toolCalls, message.id);
      continue;
    }
    out.push({ kind: "message", message });
    if (message.toolCalls.length > 0) pushTools(`${message.id}:tools`, message.toolCalls);
  }
  return out;
}

/** Talk to Agent view context, folded into one quiet line that expands to the full block the agent saw. */
export function ViewContextChip({ context }: { context: Required<Pick<ParsedTalkContext, "context">> & Pick<ParsedTalkContext, "summary"> }) {
  const [open, setOpen] = useState(false);
  return <div className="mt-2" data-view-context>
    <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
      title="What you were looking at when you started talking (shared with the agent)"
      className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-md border border-line bg-surface px-1.5 text-2xs text-fg-2 transition-colors hover:border-line-2 hover:text-fg">
      <Eye size={11} className="shrink-0 text-fg-3" />
      <span className="shrink-0 text-fg-3">Viewing</span>
      <span className="min-w-0 truncate font-medium">{context.summary ?? "your screen"}</span>
      {open ? <ChevronDown size={11} className="shrink-0 text-fg-3" /> : <ChevronRight size={11} className="shrink-0 text-fg-3" />}
    </button>
    {open && <pre className="selectable mt-1.5 overflow-x-auto rounded-md border border-line bg-field/40 px-2.5 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-fg-2">
      {context.context.join("\n")}</pre>}
  </div>;
}

/** Point & Ask: what the owner pointed at on screen, folded into one quiet "Pointed at …" line. */
export function PointContextChip({ context }: { context: Required<Pick<ParsedTalkContext, "context">> & Pick<ParsedTalkContext, "summary"> }) {
  const [open, setOpen] = useState(false);
  return <div className="mt-2" data-point-context>
    <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
      title="What you pointed at on screen (shared with the agent)"
      className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-md border border-line bg-surface px-1.5 text-2xs text-fg-2 transition-colors hover:border-line-2 hover:text-fg">
      <Crosshair size={11} className="shrink-0 text-info" />
      <span className="shrink-0 text-fg-3">Pointed at</span>
      <span className="min-w-0 truncate font-medium">{context.summary ?? "your screen"}</span>
      {open ? <ChevronDown size={11} className="shrink-0 text-fg-3" /> : <ChevronRight size={11} className="shrink-0 text-fg-3" />}
    </button>
    {open && <pre className="selectable mt-1.5 max-h-[320px] overflow-auto rounded-md border border-line bg-field/40 px-2.5 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-fg-2">
      {context.context.join("\n")}</pre>}
  </div>;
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

export const MessageRow = memo(function MessageRow({ message, fallbackSlug, focused, chat, onFork, hideToolCalls = false }: {
  message: ThreadMessage; fallbackSlug?: string; focused: boolean; chat: boolean; onFork?: (message: ThreadMessage) => Promise<unknown>;
  hideToolCalls?: boolean;
}) {
  const isAgent = message.authorType === "agent";
  const slug = useHelmStore((state) => isAgent ? state.roles.find((item) => item.id === message.authorId)?.slug ?? fallbackSlug : undefined);
  const owner = message.authorType === "owner" || message.authorType === "team_member";
  const action = useAction();
  const { tabRef, body, viewContext, pointContext } = useMemo(() => {
    if (!owner) return { tabRef: undefined, body: message.content, viewContext: undefined, pointContext: undefined };
    const point = parsePointContext(message.content);
    const talk = parseTalkToAgentContext(point.body);
    const parsed = parseMessageTabContext(talk.body);
    return {
      ...parsed,
      viewContext: talk.context ? { context: talk.context, summary: talk.summary } : undefined,
      pointContext: point.context ? { context: point.context, summary: point.summary } : undefined,
    };
  }, [owner, message.content]);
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
        {pointContext && <PointContextChip context={pointContext} />}
        {viewContext && <ViewContextChip context={viewContext} />}
      </div>
      {!hideToolCalls && <ToolCallsGroup calls={message.toolCalls} />}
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
  const timelineItems = useMemo(() => groupTranscriptItems(items), [items]);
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
    {timelineItems.map((entry) => entry.kind === "tools"
      ? <ToolCallsGroup key={entry.key} calls={entry.calls} between compact={compact || !chat} anchorIds={entry.anchorIds} />
      : <MessageRow key={entry.message.id} message={entry.message} fallbackSlug={agentSlug} focused={entry.message.id === focusMessageId}
        chat={chat} onFork={onFork} hideToolCalls />)}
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
