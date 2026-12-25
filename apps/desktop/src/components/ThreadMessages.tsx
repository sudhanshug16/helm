import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { LucideIcon } from "lucide-react";
import { AlertTriangle, AppWindow, ArrowDown, Check, ChevronDown, ChevronRight, Copy, Crosshair, ExternalLink, Eye, FilePenLine, FileText, GitBranch, Globe, History, ListTodo, MessageSquare, Quote, RotateCcw, Search, Sparkles, Terminal, Wrench } from "lucide-react";
import { isTerminalRunStatus, type AgentRun, type ThreadId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { parseMessageTabContext, urlHost, type MessageTabRef } from "../lib/browser";
import { dateTime, formatTokenCount, isMac, latestRun, runTokenUsage, shortTime } from "../lib/presentation";
import { parsePointContext } from "../lib/point-context";
import { parseTalkToAgentContext, type ParsedTalkContext } from "../lib/talk-context";
import { formatToolCall, type ToolFormatKind } from "../lib/tool-format";
import { errorText, markThreadRead, toolDetailsKey, useHelmStore, type HelmState, type StreamingMessage } from "../store/useHelmStore";
import { MessageAttachments } from "./Attachments";
import { MINIMAP_MIN_TURNS, TimelineMinimap } from "./TimelineMinimap";
import { cx, Markdown, openInHelm, Pill, RoleAvatar, Spinner, useAction, useCopy, type Tone } from "./ui";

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
  pending: "bg-fg-3/60",
  running: "bg-info",
  succeeded: "bg-ok/80",
  blocked: "bg-warn",
  failed: "bg-bad",
};
const toolStatusTone: Record<ToolCall["status"], Tone> = { pending: "quiet", running: "info", succeeded: "quiet", blocked: "warn", failed: "bad" };
const toolStatusLabel: Record<ToolCall["status"], string> = { pending: "pending", running: "running", succeeded: "done", blocked: "needs decision", failed: "failed" };

function ToolStatusMark({ status }: { status: ToolCall["status"] }) {
  // Fixed-size slot so a spinner swapping to a dot never shifts the tool name.
  return <span className="grid size-[11px] shrink-0 place-items-center">
    {status === "running"
      ? <Spinner size={11} className="shrink-0 text-info" />
      : <span aria-hidden className={cx("size-1.5 rounded-full", toolDotClass[status])} />}
  </span>;
}

function InspectorBlock({ label, children, tone }: { label: string; children: ReactNode; tone?: "bad" }) {
  return <div className="flex min-w-0 flex-col gap-1">
    <span className={cx("font-sans text-[10px] font-semibold tracking-[0.06em] uppercase", tone === "bad" ? "text-bad" : "text-fg-3")}>{label}</span>
    {children}
  </div>;
}

/** Compact elapsed time: `850ms`, `4s`, `1m 12s`, `2h 5m`. */
export function formatToolDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Re-render once a second while `active`, so a running call's elapsed time ticks. */
function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function ToolElapsed({ call }: { call: ToolCall }) {
  const running = call.status === "running";
  const now = useTicker(running);
  const start = call.startedAt ? Date.parse(call.startedAt) : NaN;
  const end = call.finishedAt ? Date.parse(call.finishedAt) : running ? Math.max(now, start) : NaN;
  const label = formatToolDuration(end - start);
  return label ? <span data-tool-elapsed className="shrink-0 text-2xs text-fg-3 tnum">{label}</span> : null;
}

/** Called when a disclosure in the transcript was opened, filled or closed, so following the newest reply does not move what is being read. */
const TranscriptResized = createContext<(open: boolean) => void>(() => {});
const useResized = (open: boolean, ...changes: unknown[]) => {
  const resized = useContext(TranscriptResized);
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) first.current = false;
    else resized(open);
  }, [open, ...changes]);
};

/** The message a stored tool call belongs to, which is where values its page left out are loaded from. */
export type ToolCallSource = Pick<ThreadMessage, "id" | "threadId">;

/** `call` with every value once an open row has loaded the ones its page left out; until then, how that is going. */
function useWholeCall(call: ToolCall, source: ToolCallSource | undefined, open: boolean): { whole?: ToolCall; error?: string; retry: () => void } {
  const loaded = useHelmStore((state) => source && call.omitted ? state.toolDetails[source.threadId]?.[toolDetailsKey(source.id, call)] : undefined);
  const online = useHelmStore((state) => state.streamOnline);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const missing = !!call.omitted && !loaded;
  const { id, status } = call;
  const { id: messageId, threadId } = source ?? {};
  // Also asks again when the connection comes back.
  useEffect(() => {
    if (!open || !missing || !messageId || !threadId) return;
    let current = true;
    setError(undefined);
    useHelmStore.getState().loadToolDetails(threadId, messageId, { id, status }).catch((reason: unknown) => { if (current) setError(errorText(reason)); });
    return () => { current = false; };
  }, [open, missing, threadId, messageId, id, status, online, attempt]);
  return { whole: missing ? undefined : loaded ?? call, error, retry: () => setAttempt((value) => value + 1) };
}

/** Maximum visible collapsed tool steps in a live worklog before earlier steps fold behind a toggle. */
export const LIVE_TOOL_STEP_WINDOW = 6;

export interface CollapsedToolStep {
  /** Representative (latest) call for header display. */
  call: ToolCall;
  /** Every individual call collapsed into this step, in chronological order (`calls.length === count`). */
  calls: ToolCall[];
  count: number;
}

function canonicalInputKey(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalInputKey).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalInputKey(v)}`).join(",")}}`;
}

/**
 * Exact identity key for consecutive call deduplication.
 * Uses the full untruncated `call.input` so two calls with long shared prefixes (e.g. reading different files in
 * the same directory) are NEVER falsely collapsed. Returns `undefined` when an omitted/budgeted `inputLine` was
 * truncated (`…`), because the truncated suffix could differ.
 */
function toolStepSignature(call: ToolCall): string | undefined {
  if (call.omitted?.includes("input")) {
    if (!call.inputLine || call.inputLine.endsWith("…")) return undefined;
    return `${call.tool}\0line:${call.inputLine}`;
  }
  if (call.input !== undefined && call.input !== null) {
    return `${call.tool}\0json:${canonicalInputKey(call.input)}`;
  }
  if (call.inputLine !== undefined) {
    if (call.inputLine.endsWith("…")) return undefined;
    return `${call.tool}\0line:${call.inputLine}`;
  }
  return `${call.tool}\0empty`;
}

/**
 * Collapse consecutive settled (`succeeded`) identical calls (same tool name and full untruncated input)
 * into `{ call: lastCall, calls: [...allCalls], count }`. Running, pending, blocked, failed, and
 * truncated-input calls are never collapsed.
 */
export function collapseConsecutiveTools(calls: readonly ToolCall[]): CollapsedToolStep[] {
  const out: CollapsedToolStep[] = [];
  let prevSig: string | undefined;
  for (const call of calls) {
    const sig = call.status === "succeeded" ? toolStepSignature(call) : undefined;
    const prev = out.at(-1);
    if (
      sig !== undefined &&
      prev &&
      prev.call.status === "succeeded" &&
      prevSig === sig
    ) {
      prev.call = call;
      prev.calls.push(call);
      prev.count += 1;
    } else {
      out.push({ call, calls: [call], count: 1 });
      prevSig = sig;
    }
  }
  return out;
}

/** Whether a tool group contains only settled routine (`succeeded`) calls. */
export function isRoutineToolGroup(calls: readonly ToolCall[]): boolean {
  return calls.length > 0 && calls.every((call) => call.status === "succeeded");
}

const toolKindIcon: Record<ToolFormatKind, LucideIcon> = {
  read: FileText,
  edit: FilePenLine,
  run: Terminal,
  search: Search,
  t3: GitBranch,
  task: ListTodo,
  slack: MessageSquare,
  browser: Globe,
  generic: Wrench,
};

function ToolCallInspector({ call, source }: { call: ToolCall; source?: ToolCallSource }) {
  const { whole, error: loadError, retry } = useWholeCall(call, source, true);
  const online = useHelmStore((state) => state.streamOnline);
  useResized(true, !!whole, loadError);
  return <div className="mt-1 mb-1.5 ml-2 flex min-w-0 flex-col gap-2.5 rounded-lg border border-line bg-code p-3 font-mono text-2xs leading-[1.55] animate-fade-in">
    <p className="font-sans text-2xs text-fg-3">{call.tool} · {toolStatusLabel[call.status]}{call.startedAt ? ` · ${dateTime(call.startedAt)}` : ""}</p>
    {!whole && (loadError
      ? <div role="alert" data-tool-details="failed" className="flex items-center gap-2 font-sans text-fg-2 select-none">
        <span className="min-w-0 flex-1">{online ? `Could not load the details. ${loadError}` : "Not connected. The details load when the pod is back."}</span>
        <button type="button" className="btn h-6 shrink-0 px-2 text-2xs" onClick={retry}><RotateCcw size={11} /> Retry</button>
      </div>
      : <p role="status" data-tool-details="loading" className="flex items-center gap-2 font-sans text-fg-3 select-none"><Spinner size={11} /> Loading details…</p>)}
    {whole && whole.input !== undefined && <InspectorBlock label="Input">
      <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap text-fg-2 selectable">{pretty(whole.input)}</pre></InspectorBlock>}
    {whole && whole.output !== undefined && <InspectorBlock label="Output">
      <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap text-fg-2 selectable">{pretty(whole.output)}</pre></InspectorBlock>}
    {call.error && <InspectorBlock label="Error" tone="bad"><p className="whitespace-pre-wrap text-bad selectable">{call.error}</p></InspectorBlock>}
  </div>;
}

function RepeatedCallSubRow({ call, index, total, defaultOpen = false }: {
  call: ToolCall; index: number; total: number; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useResized(open);
  const isLatest = index === total - 1;
  return <div className="flex min-w-0 max-w-full flex-col" data-tool-repeat-item={index + 1}>
    <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
      className="flex h-6 min-w-0 max-w-full items-center gap-2 rounded-md px-2 text-left text-2xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2">
      <ToolStatusMark status={call.status} />
      <span className="shrink-0 font-mono font-medium text-fg-2 tnum">#{index + 1}</span>
      {call.startedAt && <time className="min-w-0 truncate tnum" dateTime={call.startedAt} title={dateTime(call.startedAt)}>{shortTime(call.startedAt)}</time>}
      {isLatest && <span className="shrink-0 rounded bg-hover px-1 text-[10px] text-fg-3">latest</span>}
      <span className="flex-1" />
      <ToolElapsed call={call} />
      <ChevronRight size={10} className={cx("shrink-0 text-fg-3 transition-transform duration-150", open && "rotate-90")} />
    </button>
    {open && <ToolCallInspector call={call} />}
  </div>;
}

export function ToolCallRow({ call, calls, source, defaultOpen = false, live = false, count = 1 }: {
  call: ToolCall; calls?: readonly ToolCall[]; source?: ToolCallSource; defaultOpen?: boolean; live?: boolean; count?: number;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useResized(open);
  const formatted = useMemo(() => formatToolCall(call), [call]);
  const Icon = toolKindIcon[formatted.kind];
  const activeRunning = live && call.status === "running";
  const items = calls && calls.length > 1 ? calls : undefined;
  const repeatCount = items ? items.length : count;
  return <div className="flex min-w-0 max-w-full flex-col" data-tool-call={call.status} {...(live && { "data-live-tool-call": call.id })}>
    <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
      title={call.error ?? `${call.tool} · ${call.status}${repeatCount > 1 ? ` · ${repeatCount} identical calls` : ""}`}
      className={cx(
        "group/tool flex h-7 min-w-0 max-w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors",
        activeRunning ? "border border-info/20 bg-info-soft/50 hover:bg-info-soft/70" : "hover:bg-hover",
      )}>
      <ToolStatusMark status={call.status} />
      <Icon size={12} strokeWidth={1.8} className="shrink-0 text-fg-3 group-hover/tool:text-fg-2" />
      <span className="shrink-0 text-xs font-medium text-fg-2 group-hover/tool:text-fg">{formatted.verb}</span>
      {repeatCount > 1 && <span data-tool-repeat={repeatCount} className="shrink-0 rounded bg-hover px-1 font-mono text-[10px] font-medium text-fg-3 tnum">×{repeatCount}</span>}
      <span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg-3">{formatted.detail}</span>
      <ToolElapsed call={call} />
      {call.status !== "succeeded" && <Pill tone={toolStatusTone[call.status]} className="h-[18px] px-1.5">{toolStatusLabel[call.status]}</Pill>}
      <ChevronRight size={11} className={cx("shrink-0 text-fg-3 transition-transform duration-150", open && "rotate-90")} />
    </button>
    {open && (items
      ? <div data-tool-repeat-list={items.length} className="mt-1 mb-1.5 ml-3 flex min-w-0 max-w-full flex-col gap-0.5 border-l border-line pl-2 animate-fade-in">
        {items.map((item, idx) => <RepeatedCallSubRow key={item.id} call={item} index={idx} total={items.length} defaultOpen={idx === items.length - 1} />)}
      </div>
      : <ToolCallInspector call={call} source={source} />)}
  </div>;
}

/**
 * Tool activity as one quiet, borderless collapsed-by-default disclosure row so transcripts stay
 * focused on conversation. Expanding lists each call; clicking a call reveals its raw inspector.
 */
export function ToolCallsGroup({ calls, sources, between = false, flush = false, compact = false, defaultExpanded = false, anchorIds }: {
  calls: readonly ToolCall[];
  /** The message each of `calls` came with. */
  sources?: readonly ToolCallSource[];
  /** Rendered between messages in the timeline (its own row) rather than under a message. */
  between?: boolean;
  /** No top margin (sits right under the turn's identity line). */
  flush?: boolean;
  compact?: boolean;
  defaultExpanded?: boolean;
  anchorIds?: readonly string[];
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  useResized(expanded);
  const verbSummary = useMemo(() => {
    const seen: string[] = [];
    for (const call of calls) {
      const verb = formatToolCall(call).verb;
      if (verb && !seen.includes(verb)) {
        seen.push(verb);
        if (seen.length === 2) break;
      }
    }
    return seen.join(", ");
  }, [calls]);
  if (!calls.length) return null;
  const running = calls.some((call) => call.status === "running");
  const failed = calls.some((call) => call.status === "failed");
  const blocked = calls.some((call) => call.status === "blocked");
  const summary = toolCallsSummary(calls);
  return <div data-tool-calls-group={calls.length}
    className={cx("flex min-w-0 max-w-full flex-col", between ? (compact ? "-mt-1" : "-mt-1.5") : !flush && "mt-2")}>
    {anchorIds?.map((id) => <span key={id} id={id} aria-hidden className="sr-only" />)}
    <button type="button" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded} aria-label={summary}
      className="inline-flex h-6 max-w-full items-center gap-1.5 self-start px-0 text-left text-xs text-fg-3 transition-colors hover:text-fg-2 focus-visible:text-fg">
      <ChevronRight size={11} className={cx("shrink-0 text-fg-3 transition-transform duration-150", expanded && "rotate-90")} />
      {running ? <Spinner size={11} className="shrink-0 text-info" />
        : failed ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-bad" />
        : blocked ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warn" />
        : null}
      <span className={cx("shrink-0", failed ? "text-bad" : blocked ? "text-warn" : undefined)}>{summary}</span>
      {!expanded && verbSummary && <span className="min-w-0 truncate text-fg-3/70">· {verbSummary}</span>}
    </button>
    {expanded && <div className="mt-1 ml-1.5 flex min-w-0 max-w-full flex-col gap-px border-l border-line pl-2.5 animate-fade-in">
      {calls.map((call, index) => <ToolCallRow key={call.id} call={call} source={sources?.[index]} defaultOpen={calls.length === 1} />)}
    </div>}
  </div>;
}

export type TranscriptItem =
  | { kind: "message"; message: ThreadMessage }
  | { kind: "tools"; key: string; anchorIds: string[]; calls: ToolCall[]; sources: ToolCallSource[] };

/**
 * Split a sorted message list into conversational messages and grouped tool-call rows placed
 * chronologically BEFORE the response they produced. Consecutive tool-only messages merge cleanly
 * with the following message's pre-response tools so tool traffic never breaks up the conversation.
 */
export function groupTranscriptItems(messages: readonly ThreadMessage[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  const pushTools = (key: string, message: ThreadMessage, anchorId?: string) => {
    const calls = message.toolCalls;
    if (!calls.length) return;
    const sources = calls.map(() => message);
    const prev = out.at(-1);
    if (prev?.kind === "tools") {
      prev.calls.push(...calls);
      prev.sources.push(...sources);
      if (anchorId) prev.anchorIds.push(anchorId);
      return;
    }
    out.push({ kind: "tools", key, anchorIds: anchorId ? [anchorId] : [], calls: [...calls], sources });
  };
  for (const message of messages) {
    const toolOnly = !message.content.trim() && message.attachments.length === 0 && message.toolCalls.length > 0;
    if (toolOnly) {
      pushTools(message.id, message, message.id);
      continue;
    }
    if (message.toolCalls.length > 0) pushTools(`${message.id}:tools`, message);
    out.push({ kind: "message", message });
  }
  return out;
}

/** What the owner was viewing, or pointed at (Point & Ask), folded into one quiet line that expands to the full block the agent saw. */
function ContextChip({ kind, context }: { kind: "view" | "point"; context: Required<Pick<ParsedTalkContext, "context">> & Pick<ParsedTalkContext, "summary"> & { viewing?: boolean } }) {
  const [open, setOpen] = useState(false);
  const point = kind === "point";
  const viewing = !point || Boolean(context.viewing);
  return <div className="flex min-w-0 max-w-full flex-col items-end" {...{ [`data-${kind}-context`]: true }}>
    <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
      title={point ? (context.viewing ? "What was on your screen (shared with the agent)" : "What you pointed at on screen (shared with the agent)") : "What you were looking at when you started talking (shared with the agent)"}
      className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface px-2 text-2xs text-fg-2 transition-colors hover:border-line-2 hover:text-fg">
      {point ? (context.viewing ? <AppWindow size={11} className="shrink-0 text-info" /> : <Crosshair size={11} className="shrink-0 text-info" />) : <Eye size={11} className="shrink-0 text-fg-3" />}
      <span className="shrink-0 text-fg-3">{viewing ? "Viewing" : "Pointed at"}</span>
      <span className="min-w-0 truncate font-medium">{context.summary ?? "your screen"}</span>
      {open ? <ChevronDown size={11} className="shrink-0 text-fg-3" /> : <ChevronRight size={11} className="shrink-0 text-fg-3" />}
    </button>
    {open && <pre className={cx("selectable mt-1.5 rounded-md border border-line bg-field/40 px-2.5 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-fg-2", point ? "max-h-[320px] overflow-auto" : "overflow-x-auto")}>
      {context.context.join("\n")}</pre>}
  </div>;
}

/** The `[Browser Tab #…]` reference an owner message was sent with, as a chip that jumps to the tab when it is still open. */
export function TabRefChip({ tabRef, className = "mb-1.5" }: { tabRef: MessageTabRef; className?: string }) {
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
    className={cx("inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface px-2 text-2xs text-fg-2 transition-colors enabled:hover:border-line-2 enabled:hover:text-fg disabled:opacity-60", className)}>
    <Globe size={11} className="shrink-0 text-fg-3" />
    <span className="min-w-0 truncate font-medium">{tabRef.label}</span>
    <span className="max-w-[140px] shrink-0 truncate text-fg-3">{urlHost(tabRef.url)}</span>
  </button>;
}

const actionButton = "inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-md px-1.5 text-2xs font-medium text-fg-3 transition-colors duration-100 hover:bg-hover hover:text-fg disabled:opacity-40";

/** A background chat's report, filed for Helm by the daemon's `returnHandoff`; Helm then writes the owner's version. */
export function isHandoffResult(message: Pick<ThreadMessage, "authorType" | "authorId">): boolean {
  return message.authorType === "system" && message.authorId === "helm-handoff";
}

/** `Background chat "<title>" (<id>) finished.` → the same one-line row a T3 Code run gets. */
export function parseHandoffResult(content: string): ParsedT3CodeEvent {
  const [, title, state] = /^Background chat "(.*)" \(thr_\w+\) (finished|failed)\./.exec(content.trimStart()) ?? [];
  const failed = state === "failed";
  return { summary: `${title || "Background chat"} ${failed ? "failed" : "finished"}`, tone: failed ? "bad" : "ok" };
}

/** A T3 Code run notification posted by the daemon's `t3-mcp-watcher` (an internal system note, not a chat turn). */
export function isT3CodeEvent(message: Pick<ThreadMessage, "authorType" | "authorId" | "authorName">): boolean {
  return message.authorType === "system" && (message.authorId === "t3-mcp-watcher" || message.authorName === "T3 Code");
}

export type T3CodeEventTone = "ok" | "warn" | "bad" | "quiet";
export type ParsedT3CodeEvent = { summary: string; tone: T3CodeEventTone; url?: string };

/** `T3 Code thread <link> (<server>) settled: **completed**.` → a one-line status, tone, and thread URL. */
export function parseT3CodeEvent(content: string): ParsedT3CodeEvent {
  const first = content.trimStart().split("\n", 1)[0] ?? "";
  const url = first.match(/https?:\/\/[^\s)]+/)?.[0];
  const status = (first.match(/settled:\s*\*{0,2}([^*.\n]+?)\*{0,2}\.?\s*$/i)?.[1] ?? "").trim().toLowerCase();
  if (/waiting|input/.test(status)) return { summary: "T3 Code waiting for input", tone: "warn", url };
  if (/still running|timed? ?out/.test(status)) return { summary: "T3 Code timed out", tone: "warn", url };
  if (/fail|error|unknown/.test(status)) return { summary: "T3 Code failed", tone: "bad", url };
  if (/cancel|interrupt|stop/.test(status)) return { summary: "T3 Code cancelled", tone: "quiet", url };
  if (/complete|idle|done|success/.test(status)) return { summary: "T3 Code completed", tone: "ok", url };
  return { summary: status ? `T3 Code ${status}` : "T3 Code update", tone: "quiet", url };
}

const t3ToneClass: Record<T3CodeEventTone, string> = { ok: "text-ok", warn: "text-warn", bad: "text-bad", quiet: "text-fg-3" };

/**
 * A T3 Code run notification as one quiet, collapsed-by-default event row (the weight of a tool-call
 * group, not a chat turn): status, a link to the T3 thread, time; expanding shows the full details.
 */
export function T3CodeEventRow({ message, focused = false, defaultExpanded = false }: {
  message: ThreadMessage; focused?: boolean; defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const { copied, copy } = useCopy();
  const handoff = isHandoffResult(message);
  const event = useMemo(() => handoff ? parseHandoffResult(message.content) : parseT3CodeEvent(message.content), [handoff, message.content]);
  const what = handoff ? "report" : "T3 Code details";
  const openLink = (url: string) => void openInHelm(url).catch((error) => useHelmStore.getState().notify(errorText(error)));
  return <div id={message.id} data-message-role="system" data-t3-code-event={expanded ? "expanded" : "collapsed"}
    className={cx("flex min-w-0 max-w-full flex-col", focused && "-mx-3 rounded-lg bg-info-soft px-3 py-2")}>
    <div role="button" tabIndex={0} aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setExpanded((value) => !value); } }}
      title={expanded ? `Hide ${what}` : `Show ${what}`}
      className={cx("flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-2 self-start rounded-lg border bg-field/40 px-2.5 py-1.5 text-left text-xs text-fg-2 transition-colors",
        "hover:border-line-2 hover:bg-hover hover:text-fg focus-visible:border-line-2", expanded ? "border-line-2" : "border-line")}>
      <Terminal size={11} strokeWidth={2} className={cx("shrink-0", t3ToneClass[event.tone])} />
      <span className="min-w-0 truncate font-medium">{event.summary}</span>
      {event.url && <a href={event.url} target="_blank" rel="noreferrer" data-t3-code-link title={event.url}
        className="inline-flex shrink-0 items-center gap-1 text-2xs text-fg-3 hover:text-fg hover:underline"
        onClick={(e) => { e.stopPropagation(); e.preventDefault(); openLink(event.url!); }}
        onKeyDown={(e) => e.stopPropagation()}>
        Open thread <ExternalLink size={10} /></a>}
      <time className="shrink-0 text-2xs text-fg-3 tnum" dateTime={message.createdAt} title={dateTime(message.createdAt)}>{shortTime(message.createdAt)}</time>
      <ChevronRight size={12} className={cx("shrink-0 text-fg-3 transition-transform duration-150", expanded && "rotate-90")} />
    </div>
    {expanded && <div data-t3-code-details className="relative mt-1.5 ml-3 max-h-96 min-w-0 max-w-full overflow-y-auto rounded-lg border border-line bg-field/40 px-3 py-2 text-xs animate-fade-in">
      <button type="button" className={cx(actionButton, "float-right -mt-0.5 -mr-1.5 ml-2", copied && "text-ok hover:text-ok")}
        aria-label={copied ? "Copied details" : "Copy details"} title="Copy details" onClick={() => copy(message.content)}>
        {copied ? <><Check size={12} strokeWidth={2.2} /><span>Copied</span></> : <Copy size={12} />}
      </button>
      <Markdown content={message.content} className="markdown-chat" />
    </div>}
  </div>;
}


/** Quiet per-message actions (Copy, Branch, time, optional trailing token usage). Always laid out so revealing them on hover never shifts the transcript. */
export function MessageActions({ copyText, createdAt, onFork, forking = false, align = "start", className, trailing }: {
  copyText: string; createdAt: string; onFork?: () => void; forking?: boolean; align?: "start" | "end"; className?: string; trailing?: ReactNode;
}) {
  const { copied, copy } = useCopy();
  const time = <time className="px-1 text-2xs text-fg-3 tnum" dateTime={createdAt} title={dateTime(createdAt)}>{shortTime(createdAt)}</time>;
  return <div data-message-actions
    className={cx("flex h-6 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100",
      align === "end" ? "justify-end" : "-ml-1.5", copied && "opacity-100", className)}>
    {align === "end" && time}
    {copyText.trim() && <button type="button" className={cx(actionButton, copied && "text-ok hover:text-ok")} aria-label={copied ? "Copied message" : "Copy message"}
      title="Copy message" onClick={() => copy(copyText)}>
      {copied ? <><Check size={12} strokeWidth={2.2} /><span>Copied</span></> : <Copy size={12} />}
    </button>}
    {onFork && <button type="button" className={actionButton} title="Branch a side chat from here" aria-label="Branch from this message"
      disabled={forking} onClick={onFork}>{forking ? <Spinner size={11} /> : <GitBranch size={12} />}</button>}
    {align === "start" && time}
    {trailing}
  </div>;
}

/** Quiet token readout for a finished run (`14.2k tok`); the tooltip breaks it down. Nothing for live or empty runs. */
export function RunUsage({ run, toolCount = 0, className }: {
  run?: Pick<AgentRun, "status" | "inputTokens" | "outputTokens" | "cachedTokens">; toolCount?: number; className?: string;
}) {
  if (!run || !isTerminalRunStatus(run.status)) return null;
  const usage = runTokenUsage(run);
  if (!usage.total) return null;
  const detail = [`Input ${formatTokenCount(usage.input)}`, `cached ${formatTokenCount(usage.cached)}`, `output ${formatTokenCount(usage.output)}`,
    ...(toolCount ? [`${toolCount} tool call${toolCount === 1 ? "" : "s"}`] : [])].join(" · ");
  return <span data-run-usage className={cx("px-1 text-2xs text-fg-3 tnum", className)} title={detail} aria-label={`${formatTokenCount(usage.total)} tokens: ${detail}`}>
    {formatTokenCount(usage.total)} tok</span>;
}

/** Small identity line above agent prose: avatar + name, no bold header noise. */
function AuthorLine({ slug, name, system = false, live = false }: { slug?: string; name: string; system?: boolean; live?: boolean }) {
  return <header className="mb-1.5 flex h-5 min-w-0 items-center gap-2">
    <RoleAvatar slug={slug} size="sm" live={live} />
    <span className="truncate text-xs font-medium text-fg-2">{name}</span>
    {system && <Pill className="h-4 px-1">system</Pill>}
  </header>;
}

/**
 * One transcript message in Helm's single chat layout (the same everywhere: ⌘J, Chat, Board task sheet,
 * background work): owner turns as right-aligned soft bubbles, agent / system turns as editorial prose.
 */
export const MessageRow = memo(function MessageRow({ message, fallbackSlug, focused, onFork, hideToolCalls = false, continued = false, runToolCount }: {
  message: ThreadMessage; fallbackSlug?: string; focused: boolean;
  /** Set on a run's last message: show that run's token readout (with this many tool calls in its tooltip). */
  runToolCount?: number;
  onFork?: (message: ThreadMessage) => Promise<unknown>;
  hideToolCalls?: boolean;
  /** Same author as the previous message: skip the identity line. */
  continued?: boolean;
}) {
  const isAgent = message.authorType === "agent";
  const slug = useHelmStore((state) => isAgent ? state.roles.find((item) => item.id === message.authorId)?.slug ?? fallbackSlug : undefined);
  const run = useHelmStore((state) => runToolCount !== undefined && message.runId ? state.runs.find((item) => item.id === message.runId) : undefined);
  const usage = <RunUsage run={run} toolCount={runToolCount} />;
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
      pointContext: point.context ? { context: point.context, summary: point.summary, viewing: point.viewing } : undefined,
    };
  }, [owner, message.content]);
  const authorName = isAgent ? "Helm" : message.authorName || (message.authorType === "system" ? "Helm" : "Unknown");
  const fork = onFork ? () => void action.run(() => onFork(message)) : undefined;
  const attachments = message.attachments.length > 0 && <MessageAttachments attachments={message.attachments} align={owner ? "end" : "start"} />;
  const toolCalls = !hideToolCalls && <ToolCallsGroup calls={message.toolCalls} sources={message.toolCalls.map(() => message)} compact />;

  // T3 Code run notifications: a compact event row, never a full chat turn.
  if (isT3CodeEvent(message) || isHandoffResult(message)) return <T3CodeEventRow message={message} focused={focused} />;

  if (owner) {
    // Owner turns: a soft right-aligned bubble; context rides along as small pills.
    return <article id={message.id} data-message-role="owner" data-message-author={message.authorType === "team_member" ? authorName : undefined}
      className={cx("group/msg flex min-w-0 flex-col items-end", focused && "-mx-3 rounded-xl bg-info-soft px-3 py-2")}>
      <div className={cx("flex min-w-0 flex-col items-end gap-1.5", "max-w-[85%]")}>
        {message.authorType === "team_member" && <span className="px-1 text-2xs font-medium text-fg-3">{authorName}</span>}
        {tabRef && <TabRefChip tabRef={tabRef} className="" />}
        {body.trim() && <div data-owner-bubble
          className="min-w-0 max-w-full rounded-2xl rounded-br-[5px] border border-line bg-bubble px-3.5 py-2 text-fg">
          <Markdown content={body} className="markdown-chat" cached />
        </div>}
        {pointContext && <ContextChip kind="point" context={pointContext} />}
        {viewContext && <ContextChip kind="view" context={viewContext} />}
        {attachments}
      </div>
      {toolCalls}
      <MessageActions align="end" className="mt-1" copyText={body} createdAt={message.createdAt} onFork={fork} forking={action.busy} />
    </article>;
  }

  // Agent / system turns: editorial full-width prose, no bubble.
  return <article id={message.id} data-message-role={message.authorType} data-message-author={isAgent ? undefined : authorName}
    className={cx("group/msg flex min-w-0 flex-col", focused && "-mx-3 rounded-xl bg-info-soft px-3 py-2")}>
    {!continued && <AuthorLine slug={slug} name={authorName} system={message.authorType === "system"} />}
    {toolCalls}
    {(body.trim() || !attachments) && <Markdown content={body} className="markdown-chat" cached />}
    {attachments}
    <MessageActions className="mt-1" copyText={message.content} createdAt={message.createdAt} onFork={fork} forking={action.busy} trailing={usage} />
  </article>;
});

/** Shimmering "Thinking…" pill shown before the first token arrives. */
export function ThinkingIndicator() {
  return <span data-thinking className="inline-flex h-7 items-center gap-2 self-start rounded-full border border-line bg-field pr-3 pl-2.5">
    <Sparkles size={12} className="shrink-0 text-fg-3 animate-pulse-dot" />
    <span className="text-shimmer text-xs font-medium">Thinking…</span>
  </span>;
}

/**
 * Tool activity of a reply that is still streaming: capped auto-open live worklog on a crisp rail
 * with consecutive identical settled steps deduplicated (`×N`). Clicking a row opens its Input /
 * Output / Error inspector mid-run.
 */
export function LiveToolFeed({ calls }: { calls: readonly ToolCall[] }) {
  const [showAll, setShowAll] = useState(false);
  const collapsed = useMemo(() => collapseConsecutiveTools(calls), [calls]);
  useResized(showAll);
  if (!calls.length) return null;
  const hidden = Math.max(0, collapsed.length - LIVE_TOOL_STEP_WINDOW);
  const visible = hidden > 0 && !showAll ? collapsed.slice(-LIVE_TOOL_STEP_WINDOW) : collapsed;
  return <div data-live-tool-feed={calls.length} className="my-1.5 ml-1 flex min-w-0 max-w-full flex-col gap-0.5 border-l-2 border-line-2 pl-2.5 animate-fade-in first:mt-0 last:mb-0">
    {hidden > 0 && <button type="button" data-worklog-earlier aria-expanded={showAll}
      onClick={() => setShowAll((value) => !value)}
      className="inline-flex h-6 items-center gap-1.5 self-start rounded-md px-2 text-2xs font-medium text-fg-3 transition-colors hover:bg-hover hover:text-fg-2">
      {showAll ? "Show fewer steps" : `+${hidden} earlier ${hidden === 1 ? "step" : "steps"}`}
    </button>}
    {visible.map(({ call, calls: stepCalls, count }) => <ToolCallRow key={call.id} call={call} calls={stepCalls} count={count} live />)}
  </div>;
}

export type StreamBlock =
  | { kind: "text"; key: string; text: string }
  | { kind: "tools"; key: string; calls: ToolCall[] };

/** A tool call the run is still working on (or parked on an open decision), as opposed to a settled one. */
export function toolCallUnsettled(call: ToolCall): boolean {
  return call.status === "running" || call.status === "pending" || (call.status === "blocked" && !call.error && !call.finishedAt);
}

/** Streaming segments → render blocks: text runs, and consecutive tool calls merged into one live feed. */
export function streamBlocks(stream: Pick<StreamingMessage, "text"> & Partial<Pick<StreamingMessage, "segments" | "toolCalls">>): StreamBlock[] {
  const segments = stream.segments ?? (stream.text ? [{ kind: "text" as const, text: stream.text }] : []);
  const calls = stream.toolCalls ?? {};
  const out: StreamBlock[] = [];
  segments.forEach((segment, index) => {
    const prev = out.at(-1);
    if (segment.kind === "text") {
      if (!segment.text) return;
      if (prev?.kind === "text") prev.text += segment.text;
      else out.push({ kind: "text", key: `text:${index}`, text: segment.text });
      return;
    }
    const call = calls[segment.toolCallId];
    if (!call) return;
    if (prev?.kind === "tools") prev.calls.push(call);
    else out.push({ kind: "tools", key: `tools:${segment.toolCallId}`, calls: [call] });
  });
  return out;
}

const StreamingRow = memo(function StreamingRow({ id, slug, name, continued = false, last = true }: {
  id: string; slug?: string; name?: string; continued?: boolean;
  /** The newest live row: only it shows a trailing "Thinking…" once its tools have settled. */
  last?: boolean;
}) {
  const stream = useHelmStore((state) => state.streaming[id]);
  const blocks = useMemo(() => stream ? streamBlocks(stream) : [], [stream]);
  const busy = blocks.some((block) => block.kind === "tools" && block.calls.some(toolCallUnsettled));
  const tail = blocks.at(-1);
  return <article aria-live="polite" aria-busy="true" data-streaming className="flex min-w-0 flex-col">
    {!continued && <AuthorLine slug={slug} name={name ?? "Agent"} live />}
    {!blocks.length && <ThinkingIndicator />}
    {blocks.map((block) => block.kind === "text"
      ? <div key={block.key} className={cx("min-w-0", block === tail && !busy && "streaming-caret")}>
        <Markdown content={block.text} className="markdown-chat" /></div>
      : <LiveToolFeed key={block.key} calls={block.calls} />)}
    {last && tail?.kind === "tools" && !busy && <div className="mt-1.5 flex"><ThinkingIndicator /></div>}
  </article>;
});

export type StarterPrompt = { label: string; prompt?: string; icon?: LucideIcon };

/** Inviting empty conversation: agent emblem, a short greeting, and optional starter prompt chips. */
export function ChatWelcome({ slug, title, children, prompts, onPrompt, compact = false, footer }: {
  slug?: string; title: string; children?: ReactNode; prompts?: readonly StarterPrompt[]; onPrompt?: (prompt: string) => void;
  compact?: boolean; footer?: ReactNode;
}) {
  return <div data-chat-welcome className={cx("flex w-full flex-col items-center text-center animate-rise-in", compact ? "gap-3 px-5 py-8" : "gap-4 px-6 py-14")}>
    <span className="rounded-2xl border border-line bg-surface p-1.5 shadow-card"><RoleAvatar slug={slug} size="lg" /></span>
    <div className="flex max-w-[380px] flex-col gap-1">
      <p className={cx("font-semibold tracking-[-0.01em] text-fg", compact ? "text-[14px]" : "text-[16px]")}>{title}</p>
      {children && <div className="text-sm leading-[19px] text-fg-3">{children}</div>}
    </div>
    {!!prompts?.length && onPrompt && <div role="group" aria-label="Starter prompts"
      className={cx("mt-1 flex", compact ? "w-full max-w-[320px] flex-col gap-1.5" : "max-w-[560px] flex-wrap justify-center gap-2")}>
      {prompts.map(({ label, prompt, icon: Icon = Sparkles }) => <button key={label} type="button" data-starter-prompt
        onClick={() => onPrompt(prompt ?? label)}
        className={cx("inline-flex items-center gap-2 border border-line bg-surface text-xs text-fg-2 shadow-card transition-[background-color,border-color,color] duration-100 hover:border-line-2 hover:bg-hover hover:text-fg",
          compact ? "h-9 rounded-xl px-3 text-left" : "h-8 rounded-full px-3.5")}>
        <Icon size={12} className="shrink-0 text-fg-3" />
        <span className="min-w-0 truncate">{label}</span>
      </button>)}
    </div>}
    {footer}
  </div>;
}

/** Clean error banner + Retry when the thread's most recent run failed. */
export function FailedRunBanner({ run }: { run: AgentRun }) {
  const retry = useHelmStore((state) => state.retryThread);
  const action = useAction();
  return <div role="alert" className="flex items-start gap-3 rounded-xl border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft px-4 py-3 shadow-card">
    <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
    <div className="min-w-0 flex-1">
      <p className="text-sm font-semibold text-fg">Agent run failed</p>
      <p className="mt-0.5 line-clamp-4 text-sm whitespace-pre-wrap text-fg-2 selectable" title={run.error}>{run.error?.trim() || "The run stopped without an error message."}</p>
      {run.finishedAt && <p className="mt-1 text-2xs text-fg-3 tnum">{dateTime(run.finishedAt)}</p>}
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
      agentName: agent ? "Helm" : undefined,
      pendingIds: Object.keys(state.streaming).filter((id) => state.streaming[id]!.threadId === threadId).join("\n"),
      hasOlder: !!threadId && !!state.messageCursors[threadId],
      failedRun: run?.status === "failed" ? run : undefined,
      loadOlder: state.loadOlderMessages,
    };
  };
}

const toolStatusWeight: Record<ToolCall["status"], number> = { pending: 1, running: 2, blocked: 3, succeeded: 4, failed: 5 };

/**
 * A cheap, comparable signal for auto-scroll that changes whenever a thread's live replies grow:
 * bytes of text streamed, plus each live tool call's arrival, status changes and output / error size.
 */
export function selectStreamSignal(threadId?: ThreadId) {
  return (state: HelmState) => {
    let size = 0;
    for (const item of Object.values(state.streaming)) {
      if (item.threadId !== threadId) continue;
      size += item.text.length + 1;
      for (const call of Object.values(item.toolCalls ?? {})) {
        size += 7 * toolStatusWeight[call.status] + 1;
        if (call.output !== undefined) size += typeof call.output === "string" ? call.output.length : 1;
        if (call.error) size += call.error.length;
      }
    }
    return size;
  };
}

export interface TranscriptSelection { text: string; rect: DOMRect; author?: string; messageId?: string }

const ROLE_AUTHORS: Record<string, string> = { owner: "You", agent: "Helm" };

/** Whether any of the text in `range` is inside `node`. */
function rangeHasTextIn(range: Range, node: Element): boolean {
  if (!range.intersectsNode(node)) return false;
  const part = document.createRange();
  part.selectNodeContents(node);
  // `START_TO_START` (0) / `END_TO_END` (2): narrow the message down to the selected part.
  if (range.compareBoundaryPoints(0, part) > 0) part.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(2, part) < 0) part.setEnd(range.endContainer, range.endOffset);
  return !!part.toString().trim();
}

/** The message text selected inside the transcript `container`, with where it is on screen and who wrote it. */
export function extractTranscriptSelection(container: HTMLElement): TranscriptSelection | undefined {
  const selection = window.getSelection();
  const text = selection?.toString().trim();
  if (!selection || selection.isCollapsed || !selection.rangeCount || !text) return undefined;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return undefined;
  for (const node of [range.startContainer, range.endContainer]) {
    const element = node instanceof Element ? node : node.parentElement;
    if (element?.closest("input, textarea, [contenteditable], [data-composer]")) return undefined;
  }
  const messages = [...container.querySelectorAll<HTMLElement>("article[data-message-role]")].filter((article) => rangeHasTextIn(range, article));
  const first = messages[0];
  if (!first) return undefined;
  const authorOf = (article: HTMLElement) => article.dataset.messageAuthor ?? ROLE_AUTHORS[article.dataset.messageRole ?? ""];
  const author = authorOf(first);
  const bounds = range.getBoundingClientRect();
  return {
    text,
    rect: bounds.width || bounds.height ? bounds : range.getClientRects()[0] ?? bounds,
    // A selection across several authors belongs to none of them.
    ...(author && messages.every((article) => authorOf(article) === author) && { author }),
    ...(first.id && { messageId: first.id }),
  };
}

export type QuoteHandler = (quote: { text: string; author?: string; messageId?: string }) => void;

const QUOTE_BUTTON = { width: 78, wideWidth: 98, height: 30, gap: 8, margin: 6 };

/** Floats a "Quote" button over text selected in the transcript (`scroller`), positioned within its parent. */
function QuotePopover({ scroller, onQuote, stagedQuoteCount = 0 }: {
  scroller: RefObject<HTMLDivElement | null>; onQuote: QuoteHandler; stagedQuoteCount?: number;
}) {
  const [shown, setShown] = useState<TranscriptSelection & { left: number; top: number }>();
  const buttonWidth = stagedQuoteCount > 0 ? QUOTE_BUTTON.wideWidth : QUOTE_BUTTON.width;
  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    let selecting = false;
    const hide = () => setShown(undefined);
    const update = () => {
      const selection = extractTranscriptSelection(node);
      if (!selection) return hide();
      const { rect } = selection;
      const { height, gap, margin } = QUOTE_BUTTON;
      const area = node.getBoundingClientRect();
      const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
      const above = rect.top - area.top - height - gap;
      setShown({
        ...selection,
        left: clamp(rect.left + rect.width / 2 - area.left, buttonWidth / 2 + margin, area.width - buttonWidth / 2 - margin),
        top: clamp(above >= margin ? above : rect.bottom - area.top + gap, margin, area.height - height - margin),
      });
    };
    // While the mouse is still selecting, wait for it to be released.
    const mousedown = (event: MouseEvent) => { if (event.button === 0) { selecting = true; hide(); } };
    const mouseup = () => { selecting = false; update(); };
    const selectionchange = () => { if (!selecting) update(); };
    const keyup = (event: KeyboardEvent) => { if (event.key !== "Escape") update(); };
    node.addEventListener("mousedown", mousedown);
    node.addEventListener("keyup", keyup);
    node.addEventListener("scroll", hide, true);
    // The mouse is often released outside the transcript.
    document.addEventListener("mouseup", mouseup);
    document.addEventListener("selectionchange", selectionchange);
    window.addEventListener("resize", hide);
    return () => {
      node.removeEventListener("mousedown", mousedown);
      node.removeEventListener("keyup", keyup);
      node.removeEventListener("scroll", hide, true);
      document.removeEventListener("mouseup", mouseup);
      document.removeEventListener("selectionchange", selectionchange);
      window.removeEventListener("resize", hide);
    };
  }, [scroller, buttonWidth]);

  const quoteSelection = useCallback(() => {
    if (!shown) return;
    const picked = shown;
    setShown(undefined);
    // Before `onQuote` focuses the composer: clearing the selection afterwards would take its caret away.
    window.getSelection()?.removeAllRanges();
    onQuote({ text: picked.text, ...(picked.author && { author: picked.author }), ...(picked.messageId && { messageId: picked.messageId }) });
  }, [shown, onQuote]);

  useEffect(() => {
    if (!shown) return;
    // Escape closes only this, not the task sheet around it; ⌘⇧Q / Ctrl+Shift+Q quotes immediately.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setShown(undefined);
        return;
      }
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (mod && event.shiftKey && !event.altKey && (event.key.toLowerCase() === "q" || event.code === "KeyQ")) {
        event.preventDefault();
        event.stopPropagation();
        quoteSelection();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [shown, quoteSelection]);
  if (!shown) return null;
  const label = stagedQuoteCount > 0 ? `Quote [${stagedQuoteCount + 1}]` : "Quote";
  return <div data-quote-popover className="absolute z-20 -translate-x-1/2 animate-pop-in" style={{ left: shown.left, top: shown.top }}>
    <button type="button" aria-label={stagedQuoteCount > 0 ? "Quote" : undefined}
      title={isMac ? "Quote in your message (⌘⇧Q)" : "Quote in your message (Ctrl+Shift+Q)"}
      onMouseDown={(e) => e.preventDefault()}
      onClick={quoteSelection}
      className="flex h-[30px] items-center gap-1.5 rounded-full border border-line-2 bg-raised px-3 text-xs font-medium text-fg-2 shadow-pop transition-colors hover:bg-hover hover:text-fg">
      <Quote size={12} className="text-info" /> {label}</button>
  </div>;
}

function isRoutineEventMessage(message: ThreadMessage): boolean {
  if (isHandoffResult(message)) {
    const { tone } = parseHandoffResult(message.content);
    return tone === "ok" || tone === "quiet";
  }
  if (isT3CodeEvent(message)) {
    const { tone } = parseT3CodeEvent(message.content);
    return tone === "ok" || tone === "quiet";
  }
  return false;
}

/**
 * Thread transcript: Helm's one chat layout (modeled on the ⌘J drawer), used by every chat surface
 * through {@link ChatPane}. Owner bubbles on the right, agent prose full-width (never in bubbles),
 * compact tool groups, a tight centered column that reads the same at drawer and full-page widths.
 */
export function ThreadMessages({
  threadId, onFork, focusMessageId, emptyState, docked = false, onQuote,
  stagedQuoteCount = 0, hideRoutineTools = false, showMinimap = true,
}: {
  threadId?: ThreadId; focusMessageId?: ThreadMessage["id"]; onFork?: (message: ThreadMessage) => Promise<unknown>;
  /** Replaces the default welcome when the thread has no messages yet. */
  emptyState?: ReactNode;
  /** A pinned panel (a task header) sits right above: extra top room + a soft top fade. */
  docked?: boolean;
  /** Quote selected message text in a reply; without it, selecting text offers nothing. */
  onQuote?: QuoteHandler;
  /** Number of quotes currently staged in the composer (`Quote [N+1]` when > 0). */
  stagedQuoteCount?: number;
  /** Hide routine completed tool groups and settled routine T3/handoff rows. */
  hideRoutineTools?: boolean;
  /** Render the right-edge timeline minimap when the thread has at least 4 conversational turns. */
  showMinimap?: boolean;
}) {
  const view = useHelmStore(useShallow(selectThreadView(threadId)));
  const streamed = useHelmStore(selectStreamSignal(threadId));
  const { messages: messagesForThread, agentSlug, agentName, hasOlder, failedRun } = view;
  const pending = useMemo(() => view.pendingIds ? view.pendingIds.split("\n") : [], [view.pendingIds]);
  const timeline = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const older = useAction();
  const [atBottom, setAtBottom] = useState(true);
  useEffect(() => {
    if (nearBottom.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [threadId, messagesForThread, streamed, failedRun]);
  useEffect(() => {
    if (focusMessageId && messagesForThread?.some((message) => message.id === focusMessageId)) {
      document.getElementById(focusMessageId)?.scrollIntoView({ block: "center" });
    }
  }, [focusMessageId, messagesForThread]);
  const items = useMemo(() => [...(messagesForThread ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)), [messagesForThread]);
  const timelineItems = useMemo(() => groupTranscriptItems(items), [items]);
  const visibleTimelineItems = useMemo(() => {
    if (!hideRoutineTools) return timelineItems;
    return timelineItems.filter((entry) => {
      if (entry.kind === "tools") return !isRoutineToolGroup(entry.calls);
      if (isT3CodeEvent(entry.message) || isHandoffResult(entry.message)) return !isRoutineEventMessage(entry.message);
      return true;
    });
  }, [timelineItems, hideRoutineTools]);
  const minimapMessages = useMemo(
    () => items.filter((m) => !isT3CodeEvent(m) && !isHandoffResult(m) && (m.content.trim() || m.attachments.length > 0)),
    [items],
  );
  // Each run's token readout sits on its last message; the tooltip counts the run's tool calls.
  const runUsage = useMemo(() => {
    const byRun = new Map<string, { last?: string; tools: number }>();
    for (const message of items) {
      if (!message.runId) continue;
      const entry = byRun.get(message.runId) ?? { tools: 0 };
      entry.tools += message.toolCalls.length;
      // Anchor on the run's last rendered agent reply (tool-only turns fold into tool groups).
      if (message.authorType === "agent" && (message.content.trim() || message.attachments.length)) entry.last = message.id;
      byRun.set(message.runId, entry);
    }
    return new Map([...byRun.values()].flatMap((entry) => entry.last ? [[entry.last, entry.tools] as const] : []));
  }, [items]);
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

  /** Follow new content only from the bottom; `opened`: a disclosure that reaches past the bottom is being read, so stay there. */
  const measure = useCallback((opened: boolean) => {
    const node = timeline.current;
    if (!node) return;
    nearBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < (opened ? 2 : 80);
    setAtBottom(nearBottom.current);
  }, []);

  const jumpToLatest = () => {
    const node = timeline.current;
    nearBottom.current = true;
    setAtBottom(true);
    node?.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
  };

  // Show the agent's identity once per turn: at the turn's first tool group or message, not on every row.
  let lastAuthor: string | undefined;
  const authorKey = (message: ThreadMessage) => `${message.authorType}:${message.authorId}`;
  const AGENT_TURN = "agent:*";
  const rows = visibleTimelineItems.map((entry) => {
    if (entry.kind === "tools") {
      const opensTurn = !lastAuthor?.startsWith("agent:");
      if (opensTurn) lastAuthor = AGENT_TURN;
      const group = <ToolCallsGroup key={entry.key} calls={entry.calls} sources={entry.sources} between={!opensTurn} flush={opensTurn} compact anchorIds={entry.anchorIds} />;
      return opensTurn
        ? <div key={entry.key} className="flex min-w-0 flex-col"><AuthorLine slug={agentSlug} name={agentName ?? "Agent"} />{group}</div>
        : group;
    }
    const { message } = entry;
    const key = authorKey(message);
    const continued = message.authorType !== "owner" && (lastAuthor === key || (lastAuthor === AGENT_TURN && message.authorType === "agent"));
    lastAuthor = key;
    return <MessageRow key={message.id} message={message} fallbackSlug={agentSlug} focused={message.id === focusMessageId}
      onFork={onFork} hideToolCalls continued={continued} runToolCount={runUsage.get(message.id)} />;
  });
  const streamingContinues = !!lastAuthor?.startsWith("agent:");

  const list = <div data-transcript-list className={cx("@container mx-auto flex w-full max-w-[740px] flex-col gap-3 px-4 pb-4", docked ? "pt-6" : "pt-4")}>
    {hasOlder && <button type="button" onClick={loadOlder} disabled={older.busy}
      className="mx-auto flex h-7 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-xs text-fg-3 shadow-card transition-colors hover:border-line-2 hover:text-fg-2">
      {older.busy ? <Spinner size={11} /> : <History size={12} />} Load older messages</button>}
    {!items.length && !pending.length && !showFailure && (emptyState ?? <ChatWelcome compact slug={agentSlug} title={`Start a conversation${agentName ? ` with ${agentName}` : ""}`}>
      Ask a question, hand off work, or paste context. Replies stream in live.</ChatWelcome>)}
    {rows}
    {pending.map((id, index) => <StreamingRow key={id} id={id} slug={agentSlug} name={agentName} continued={index > 0 || streamingContinues} last={index === pending.length - 1} />)}
    {showFailure && <FailedRunBanner run={failedRun} />}
  </div>;

  return <div className="relative flex min-h-0 flex-1 flex-col" data-transcript="chat">
    <div ref={timeline} data-thread-transcript className={cx("min-h-0 flex-1 overflow-y-auto", docked && "fade-top")}
      onScroll={() => measure(false)}><TranscriptResized value={measure}>{list}</TranscriptResized></div>
    {showMinimap && minimapMessages.length >= MINIMAP_MIN_TURNS && <TimelineMinimap messages={minimapMessages} scroller={timeline} activeId={focusMessageId} />}
    {onQuote && <QuotePopover scroller={timeline} onQuote={onQuote} stagedQuoteCount={stagedQuoteCount} />}
    {!atBottom && <button type="button" onClick={jumpToLatest} aria-label="Jump to latest message"
      className="absolute bottom-3 left-1/2 z-10 flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full border border-line-2 bg-raised/80 pr-3.5 pl-3 text-xs font-medium text-fg-2 shadow-pop backdrop-blur-md transition-colors animate-rise-in hover:text-fg">
      <ArrowDown size={13} /> Jump to latest</button>}
  </div>;
}
