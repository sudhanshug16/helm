import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import { AlertTriangle, AppWindow, ArrowDown, ArrowUpRight, Check, ChevronDown, ChevronRight, CircleStop, Clock, Copy, Crosshair, ExternalLink, Eye, FilePenLine, FileText, GitBranch, Globe, History, Laptop, ListTodo, MessageSquare, Play, Quote, RotateCcw, Search, Sparkles, Terminal, Wrench } from "lucide-react";
import {
  cutShortText, formatToolCall, isTerminalRunStatus, lastOutputLine, nonZeroExit, runningCommands, waitingMessages,
  type AgentRun, type T3CodeWatch, type Thread, type ThreadId, type ThreadMessage, type ToolCall, type ToolFormatKind,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isHandoffActive } from "../lib/attention";
import { selectRunningCommands } from "./ActiveRunBar";
import { parseMessageTabContext, urlHost, type MessageTabRef } from "../lib/browser";
import { captureTranscriptCitation, type CitationSourceAnchor } from "../lib/citation-highlight";
import {
  CITATION_MAX_TEXT_LENGTH,
  citationLabel,
  formatCitationsPlainText,
  parseMessageCitations,
  type ComposerQuote,
  type MessageCitation,
} from "../lib/composer-quotes";
import { dateTime, formatScheduleTime, formatTokenCount, isMac, latestRun, runTokenUsage, shortTime } from "../lib/presentation";
import { podMachineLabel, type PodMachineLabel } from "../lib/pod-config";
import { freshMove } from "../lib/run-place";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { parsePointContext } from "../lib/point-context";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  SELECTION_MULTI_CLICK_INTERVAL_MS,
  selectionClipRects,
  type SelectionPoint,
} from "../lib/selection-actions";
import { parseTalkToAgentContext, type ParsedTalkContext } from "../lib/talk-context";
import { t3WatchesForThread, t3WatchPhase, t3WatchShortLabel, type T3WatchPhase } from "../lib/t3-watches";

import { whenOnScreen } from "../lib/on-screen";
import { carrySelection, restoreSelection, selectedIn } from "../lib/transcript-selection";
import { errorText, markThreadRead, toolDetailsKey, useHelmStore, type HelmState, type StreamingMessage } from "../store/useHelmStore";
import { MessageAttachments } from "./Attachments";
import { openT3Link, t3WatchTitle } from "./T3Status";
import { MINIMAP_MIN_TURNS, TimelineMinimap } from "./TimelineMinimap";
import { cx, Dot, ExternalLink as LinkOut, Markdown, openInHelm, Pill, RoleAvatar, Spinner, useAction, useCopy, validWebUrl, type Tone } from "./ui";

export function useThreadRead(id?: ThreadId) {
  const unreadCount = useHelmStore((state) => id ? state.threads.find((item) => item.id === id)?.unreadCount ?? 0 : 0);
  const load = useHelmStore((state) => state.loadMessages);
  const notify = useHelmStore((state) => state.notify);
  useEffect(() => {
    if (id) void load(id).catch((error: Error) => notify(error.message));
  }, [id, load, notify]);
  useEffect(() => {
    if (!id || !unreadCount) return;
    const read = () => void markThreadRead(id).catch((error: Error) => notify(error.message));
    // A chat in a background browser tab stays loaded, so it is only read once its tab is on screen.
    return whenOnScreen(read);
  }, [id, unreadCount, notify]);
}

function pretty(value: unknown) {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

/** The call itself failed. A command that ran and ended with an error code did not: its row shows that code. */
const isFailure = (call: ToolCall) => call.status === "failed" && !nonZeroExit(call);

/** Quiet single-line label for a collapsed group of tool calls between messages. */
export function toolCallsSummary(calls: readonly ToolCall[]): string {
  const count = calls.length;
  const base = count === 1 ? "1 tool call" : `${count} tool calls`;
  const running = calls.filter((call) => call.status === "running").length;
  const blocked = calls.filter((call) => call.status === "blocked").length;
  const failed = calls.filter(isFailure).length;
  const errors = calls.filter((call) => nonZeroExit(call)?.harmless === false).length;
  const stopped = calls.filter((call) => call.status === "stopped").length;
  const notes: string[] = [];
  if (running) notes.push(count === 1 ? "running" : `${running} running`);
  if (blocked) notes.push(count === 1 ? "not allowed" : `${blocked} not allowed`);
  if (failed) notes.push(count === 1 ? "failed" : `${failed} failed`);
  if (errors) notes.push(count === 1 ? `exit ${nonZeroExit(calls[0]!)!.code}` : `${errors} exited with an error`);
  if (stopped) notes.push(count === 1 ? "stopped" : `${stopped} stopped`);
  return notes.length ? `${base} · ${notes.join(" · ")}` : base;
}

const toolDotClass: Record<ToolCall["status"], string> = {
  pending: "bg-fg-3/60",
  running: "bg-info",
  succeeded: "bg-ok/80",
  blocked: "bg-warn",
  failed: "bg-bad",
  stopped: "bg-fg-3/60",
};
const toolStatusTone: Record<ToolCall["status"], Tone> = { pending: "quiet", running: "info", succeeded: "quiet", blocked: "warn", failed: "bad", stopped: "quiet" };
const toolStatusLabel: Record<ToolCall["status"], string> = { pending: "pending", running: "running", succeeded: "done", blocked: "not allowed", failed: "failed", stopped: "stopped" };

/** What a row says about how its call ended, beside the time it took. Nothing when it was simply done. */
function toolOutcome(call: ToolCall): { label: string; tone: Tone; dot: string } {
  const exit = nonZeroExit(call);
  if (exit) return { label: `exit ${exit.code}`, tone: exit.harmless ? "quiet" : "warn", dot: exit.harmless ? "bg-fg-3/60" : "bg-warn" };
  return { label: call.status === "succeeded" ? "" : toolStatusLabel[call.status], tone: toolStatusTone[call.status], dot: toolDotClass[call.status] };
}

function ToolStatusMark({ call, quiet = false }: { call: ToolCall; quiet?: boolean }) {
  // Fixed-size slot so a spinner swapping to a dot never shifts the tool name.
  return <span className="grid size-[11px] shrink-0 place-items-center">
    {call.status === "running" && !quiet
      ? <Spinner size={11} className="shrink-0 text-info" />
      : <span aria-hidden className={cx("size-1.5 rounded-full", toolOutcome(call).dot, call.status === "running" && "animate-pulse-dot")} />}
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

/** The one line that says that a turn changed computers. */
function RunMovedRow({ from, to, back }: { from: string; to: string; back: boolean }) {
  const before = usePodMachineLabel(from), after = usePodMachineLabel(to);
  return <p data-run-moved title={`${before?.title} → ${after?.title}`} className="flex min-w-0 items-start gap-1.5 text-xs text-fg-3">
    <Laptop size={12} className="mt-0.5 shrink-0" /><span className="min-w-0">{back ? `Back on ${after?.label}`
      : `Went on on ${after?.label} after ${before?.label} went to sleep. Something may be left over on ${before?.label}.`}</span></p>;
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
export type ToolCallSource = Pick<ThreadMessage, "id" | "threadId"> & { createdAt?: string };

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
  return calls.length > 0 && calls.every((call) => call.status === "succeeded" && nonZeroExit(call)?.harmless !== false);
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
    <p className="font-sans text-2xs text-fg-3">{call.tool} · {toolOutcome(call).label || toolStatusLabel[call.status]}{call.startedAt ? ` · ${dateTime(call.startedAt)}` : ""}</p>
    {/* A live call has no message to load them from yet: its pod sends large values only with the finished reply. */}
    {!whole && (!source ? <p data-tool-details="later" className="font-sans text-fg-3 select-none">The details come with the finished reply.</p> : loadError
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
      <ToolStatusMark call={call} />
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

export function ToolCallRow({ call, calls, source, defaultOpen = false, live = false, count = 1, background = false }: {
  call: ToolCall; calls?: readonly ToolCall[]; source?: ToolCallSource; defaultOpen?: boolean; live?: boolean; count?: number;
  /** One of the commands listed in {@link RunningCommands}, which says that it runs: show its newest output instead. */
  background?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useResized(open);
  const formatted = useMemo(() => formatToolCall(call), [call]);
  const Icon = toolKindIcon[formatted.kind];
  const activeRunning = live && call.status === "running" && !background;
  const outcome = toolOutcome(call);
  const detail = (background && lastOutputLine(call)) || formatted.detail;
  const items = calls && calls.length > 1 ? calls : undefined;
  const repeatCount = items ? items.length : count;
  return <div className="flex min-w-0 max-w-full flex-col" data-tool-call={call.status} {...(live && { "data-live-tool-call": call.id })}>
    <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
      title={call.error ?? `${formatted.label && formatted.detail ? `${formatted.detail}\n` : ""}${call.tool} · ${outcome.label || toolStatusLabel[call.status]}${repeatCount > 1 ? ` · ${repeatCount} identical calls` : ""}`}
      className={cx(
        "group/tool flex h-7 min-w-0 max-w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors",
        activeRunning ? "border border-info/20 bg-info-soft/50 hover:bg-info-soft/70" : "hover:bg-hover",
      )}>
      <ToolStatusMark call={call} quiet={background} />
      {!background && <Icon size={12} strokeWidth={1.8} className="shrink-0 text-fg-3 group-hover/tool:text-fg-2" />}
      {formatted.label
        ? <span data-tool-label className="min-w-0 truncate text-xs font-medium text-fg-2 group-hover/tool:text-fg">{formatted.label}</span>
        : !(background && detail) && <span className="shrink-0 text-xs font-medium text-fg-2 group-hover/tool:text-fg">{formatted.verb}</span>}
      {repeatCount > 1 && <span data-tool-repeat={repeatCount} className="shrink-0 rounded bg-hover px-1 font-mono text-[10px] font-medium text-fg-3 tnum">×{repeatCount}</span>}
      <span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg-3">{detail}</span>
      <ToolElapsed call={call} />
      {outcome.label && !background && <Pill tone={outcome.tone} className="h-[18px] shrink-0 px-1.5">{outcome.label}</Pill>}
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
    const label = calls.length === 1 && formatToolCall(calls[0]!).label;
    if (label) return label;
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
  const failed = calls.some(isFailure);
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
  | { kind: "tools"; key: string; anchorIds: string[]; calls: ToolCall[]; sources: ToolCallSource[] }
  /** The turn went on on another computer here. */
  | { kind: "moved"; key: string; from: string; to: string; back: boolean; createdAt: string };

/**
 * Split a sorted message list into conversational messages and grouped tool-call rows placed
 * chronologically BEFORE the response they produced. Consecutive tool-only messages merge cleanly
 * with the following message's pre-response tools so tool traffic never breaks up the conversation.
 * What a turn did on one computer stays apart from what it did on the next one.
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
  /** The computers each run was on, the present one last. */
  const podsOfRun = new Map<string, string[]>();
  for (const message of messages) {
    if (message.authorType === "agent" && message.runId && message.podId) {
      const pods = podsOfRun.get(message.runId) ?? [], from = pods.at(-1), to: string = message.podId;
      if (from && from !== to) out.push({ kind: "moved", key: `moved:${message.id}`, from, to, back: pods.includes(to), createdAt: message.createdAt });
      if (from !== to) podsOfRun.set(message.runId, [...pods, to]);
    }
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

/** The `[Browser Tab #…]` reference an owner message was sent with, as a chip that opens the tab's address. */
export function TabRefChip({ tabRef, className = "mb-1.5" }: { tabRef: MessageTabRef; className?: string }) {
  const url = validWebUrl(tabRef.url);
  const chip = cx("inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface px-2 text-2xs text-fg-2", className);
  const label = <>
    <Globe size={11} className="shrink-0 text-fg-3" />
    <span className="min-w-0 truncate font-medium">{tabRef.label}</span>
    <span className="max-w-[140px] shrink-0 truncate text-fg-3">{urlHost(tabRef.url)}</span>
  </>;
  return <span className="contents" data-tab-ref={tabRef.tabId}>{url
    ? <LinkOut url={url} title={url} className={cx(chip, "transition-colors hover:border-line-2 hover:text-fg")}>{label}</LinkOut>
    : <span className={chip}>{label}</span>}</span>;
}

const actionButton = "inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-md px-1.5 text-2xs font-medium text-fg-3 transition-colors duration-100 hover:bg-hover hover:text-fg disabled:opacity-40";

/** A background chat's report, filed for Helm by the daemon's `returnHandoff`; Helm then writes the owner's version. */
export function isHandoffResult(message: Pick<ThreadMessage, "authorType" | "authorId">): boolean {
  return message.authorType === "system" && message.authorId === "helm-handoff";
}

/** `Background chat "<title>" (<id>) finished.` (or `answered.`: its commands go on) → the same one-line row a T3 Code run gets. */
export function parseHandoffResult(content: string): ParsedT3CodeEvent {
  const [, title, state] = /^Background chat "(.*)" \(thr_\w+\) (finished|answered|failed)\./.exec(content.trimStart()) ?? [];
  const failed = state === "failed";
  return { summary: `${title || "Background chat"} ${state ?? "finished"}`, tone: failed ? "bad" : "ok" };
}

/** Extract the child handoff thread id from a `helm-handoff` system message when present. */
export function parseHandoffThreadId(content: string): ThreadId | undefined {
  const match = /^Background chat ".*" \((thr_\w+)\) (?:finished|answered|failed)\./.exec(content.trimStart());
  return match?.[1] as ThreadId | undefined;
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
  const developerMode = useIsDeveloperMode();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const { copied, copy } = useCopy();
  const handoff = isHandoffResult(message);
  const event = useMemo(() => handoff ? parseHandoffResult(message.content) : parseT3CodeEvent(message.content), [handoff, message.content]);
  const handoffThreadId = useMemo(() => handoff ? parseHandoffThreadId(message.content) : undefined, [handoff, message.content]);
  const hasHandoffThread = useHelmStore((s) => Boolean(handoffThreadId && s.threads.some((t) => t.id === handoffThreadId)));
  if (!handoff && !developerMode) return null;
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
      {hasHandoffThread && handoffThreadId && <button type="button" data-handoff-open={handoffThreadId}
        title="Open background chat"
        className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-fg-3 hover:text-fg hover:underline"
        onClick={(e) => { e.stopPropagation(); useHelmStore.getState().openThread(handoffThreadId); }}
        onKeyDown={(e) => e.stopPropagation()}>
        Open <ArrowUpRight size={10} /></button>}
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

/** Chronological transcript row for a settled child handoff/subagent thread without a separate system message. */
function SettledHandoffRow({ thread, projectName, failed, timestamp }: {
  thread: Thread; projectName?: string; failed: boolean; timestamp: string;
}) {
  const [expanded, setExpanded] = useState(false);
  useThreadRead(expanded ? thread.id : undefined);
  const openThread = useHelmStore((s) => s.openThread);
  const label = `${projectName ? `${projectName} · ` : ""}${thread.title}`;
  return <div data-settled-handoff={thread.id} data-message-role="system" className="flex min-w-0 max-w-full flex-col">
    <div className="flex min-w-0 max-w-full items-center gap-1.5 self-start">
      <div role="button" tabIndex={0} aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setExpanded((v) => !v); } }}
        title={expanded ? "Hide subagent work" : "View subagent work"}
        className={cx("flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-lg border bg-field/40 px-2.5 py-1.5 text-left text-xs text-fg-2 transition-colors",
          "hover:border-line-2 hover:bg-hover hover:text-fg focus-visible:border-line-2", expanded ? "border-line-2" : "border-line")}>
        <Dot tone={failed ? "bad" : "ok"} />
        <span className="min-w-0 truncate font-medium">{label}</span>
        <span className={cx("shrink-0 text-2xs", failed ? "text-bad" : "text-fg-3")}>{failed ? "failed" : "done"}</span>
        <button type="button" data-handoff-open={thread.id} title="Open background chat" aria-label="Open background chat"
          className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-fg-3 hover:text-fg hover:underline"
          onClick={(e) => { e.stopPropagation(); openThread(thread.id); }}
          onKeyDown={(e) => e.stopPropagation()}>
          Open <ArrowUpRight size={10} />
        </button>
        <time className="shrink-0 text-2xs text-fg-3 tnum" dateTime={timestamp} title={dateTime(timestamp)}>{shortTime(timestamp)}</time>
        <ChevronRight size={12} className={cx("shrink-0 text-fg-3 transition-transform duration-150", expanded && "rotate-90")} />
      </div>
    </div>
    {expanded && <div className="mt-1.5 ml-3 flex h-[28vh] min-h-36 flex-col overflow-hidden rounded-lg border border-line bg-surface/80 animate-fade-in">
      <ThreadMessages threadId={thread.id} showMinimap={false} />
    </div>}
  </div>;
}

const settledT3Tone = (phase: T3WatchPhase): T3CodeEventTone =>
  phase === "completed" ? "ok" : phase === "failed" ? "bad" : phase === "timed_out" ? "warn" : "quiet";

/** Chronological transcript row for a settled T3 Code thread without a separate watcher message in the loaded slice. */
function SettledT3Row({ watch, timestamp }: { watch: T3CodeWatch; timestamp: string }) {
  const phase = t3WatchPhase(watch);
  const tone = settledT3Tone(phase);
  const status = t3WatchShortLabel(watch);
  return <div data-settled-t3-watch={watch.id} data-message-role="system" className="flex min-w-0 max-w-full flex-col">
    <div title={t3WatchTitle(watch)}
      className="flex h-7 min-w-0 max-w-full items-center gap-2 self-start rounded-lg border border-line bg-field/40 px-2.5 py-1.5 text-left text-xs text-fg-2">
      <Terminal size={11} strokeWidth={2} className={cx("shrink-0", t3ToneClass[tone])} />
      <span className="min-w-0 truncate font-medium">{watch.title ?? status}</span>
      {watch.title && <span className="shrink-0 text-2xs text-fg-3">{status}</span>}
      {watch.link && <button type="button" data-t3-code-link title="Open this thread in T3 Code"
        className="inline-flex shrink-0 items-center gap-1 text-2xs text-fg-3 hover:text-fg hover:underline"
        onClick={() => openT3Link(watch.link!)}>
        Open in T3 <ExternalLink size={10} />
      </button>}
      <time className="shrink-0 text-2xs text-fg-3 tnum" dateTime={timestamp} title={dateTime(timestamp)}>{shortTime(timestamp)}</time>
    </div>
  </div>;
}


/** Quiet per-message actions (Copy, Branch, time, machine label, optional trailing token usage). Always laid out so revealing them on hover never shifts the transcript. */
export function MessageActions({ copyText, createdAt, machine, onFork, forking = false, align = "start", className, trailing }: {
  copyText: string; createdAt: string; machine?: PodMachineLabel; onFork?: () => void; forking?: boolean; align?: "start" | "end"; className?: string; trailing?: ReactNode;
}) {
  const { copied, copy } = useCopy();
  const meta = <span className="inline-flex min-w-0 items-center gap-1 px-1 text-2xs text-fg-3">
    <time className="shrink-0 tnum" dateTime={createdAt} title={dateTime(createdAt)}>{shortTime(createdAt)}</time>
    {machine && <>
      <span aria-hidden className="text-fg-3/60">·</span>
      <span data-message-machine={machine.isLocal ? "local" : "remote"} className="max-w-[160px] truncate" title={machine.title}>{machine.label}</span>
    </>}
  </span>;
  return <div data-message-actions
    className={cx("flex h-6 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100",
      align === "end" ? "justify-end" : "-ml-1.5", copied && "opacity-100", className)}>
    {align === "end" && meta}
    {copyText.trim() && <button type="button" className={cx(actionButton, copied && "text-ok hover:text-ok")} aria-label={copied ? "Copied message" : "Copy message"}
      title="Copy message" onClick={() => copy(copyText)}>
      {copied ? <><Check size={12} strokeWidth={2.2} /><span>Copied</span></> : <Copy size={12} />}
    </button>}
    {onFork && <button type="button" className={actionButton} title="Branch a side chat from here" aria-label="Branch from this message"
      disabled={forking} onClick={onFork}>{forking ? <Spinner size={11} /> : <GitBranch size={12} />}</button>}
    {align === "start" && meta}
    {trailing}
  </div>;
}

function usePodMachineLabel(podId?: string): PodMachineLabel | undefined {
  return useHelmStore(useShallow((state) => podMachineLabel(podId, state)));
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
  return <header data-citation-exclude className="mb-1.5 flex h-5 min-w-0 items-center gap-2">
    <RoleAvatar slug={slug} size="sm" live={live} />
    <span className="truncate text-xs font-medium text-fg-2">{name}</span>
    {system && <Pill className="h-4 px-1">system</Pill>}
  </header>;
}

const flatCitationText = (text: string) => text.replace(/\s+/g, " ");

/**
 * Clickable quoted-passage card inside a sent owner message (modeled on T3 Code's `AssistantCitationEmbed`):
 * recessed context snippet with highlighted `<mark>` excerpt, optional user comment directly underneath,
 * and click-to-jump-and-pulse back to the exact cited substring in the transcript.
 */
function CitationResponseCard({
  citation,
  onJump,
  leading,
  trailing,
}: {
  citation: MessageCitation;
  onJump?: (citation: MessageCitation) => void;
  leading: boolean;
  trailing: boolean;
}) {
  const hasContext = Boolean(citation.prefix || citation.suffix);
  const label = citationLabel({ text: citation.text });
  const clickable = Boolean(citation.messageId && onJump);
  const preview = (
    <span className="line-clamp-2 break-words">
      {hasContext ? (
        <>
          {citation.prefix ? `…${flatCitationText(citation.prefix)}` : null}
          <mark className="rounded-sm bg-[var(--c-citation-mark)] px-0.5 text-fg">
            {flatCitationText(citation.text)}
          </mark>
          {citation.suffix ? `${flatCitationText(citation.suffix)}…` : null}
        </>
      ) : (
        flatCitationText(citation.text)
      )}
    </span>
  );
  const cardClass = cx(
    "block w-full min-w-0 rounded-lg bg-[var(--c-citation-card)] px-2.5 py-1.5 text-left text-xs leading-[1.45] text-fg-2 transition-colors",
    clickable && "cursor-pointer hover:bg-[var(--c-citation-card-hover)] focus-visible:outline-2 focus-visible:outline-line-2",
  );
  return (
    <span
      data-citation-card
      data-citation-exclude
      className={cx("block min-w-0", !leading && "mt-2.5", !trailing && "mb-2.5")}
    >
      {clickable ? (
        <button
          type="button"
          data-citation-jump
          aria-label={`Go to quoted message: ${label}`}
          title={citation.author ? `Jump to ${citation.author}'s message` : "Jump to quoted message"}
          onClick={() => onJump?.(citation)}
          className={cardClass}
        >
          {preview}
        </button>
      ) : (
        <span className={cardClass}>{preview}</span>
      )}
      {citation.comment && (
        <span data-citation-comment className="mt-1.5 block whitespace-pre-wrap text-[14px] leading-[1.55] text-fg">
          {citation.comment}
        </span>
      )}
    </span>
  );
}

/**
 * One transcript message in Helm's single chat layout (the same everywhere: Chat, Board task sheet,
 * background work): owner turns as right-aligned soft bubbles, agent / system turns as editorial prose.
 */
export const MessageRow = memo(function MessageRow({ message, fallbackSlug, focused, onFork, onJumpToCitation, hideToolCalls = false, continued = false, runToolCount }: {
  message: ThreadMessage; fallbackSlug?: string; focused: boolean;
  /** Set on a run's last message: show that run's token readout (with this many tool calls in its tooltip). */
  runToolCount?: number;
  onFork?: (message: ThreadMessage) => Promise<unknown>;
  onJumpToCitation?: (citation: MessageCitation) => void;
  hideToolCalls?: boolean;
  /** Same author as the previous message: skip the identity line. */
  continued?: boolean;
}) {
  const isAgent = message.authorType === "agent";
  const row = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (row.current) restoreSelection(message.id, row.current); }, [message.id]);
  const slug = useHelmStore((state) => isAgent ? state.roles.find((item) => item.id === message.authorId)?.slug ?? fallbackSlug : undefined);
  const run = useHelmStore((state) => message.runId ? state.runs.find((item) => item.id === message.runId) : undefined);
  const machine = usePodMachineLabel(message.podId ?? run?.podId);
  // A reply that stands before messages it does not answer was still written when its run ended.
  const usage = runToolCount !== undefined ? <RunUsage run={run} toolCount={runToolCount} /> : undefined;
  const owner = message.authorType === "owner" || message.authorType === "team_member";
  const action = useAction();
  const { tabRef, body, citations, viewContext, pointContext } = useMemo(() => {
    if (!owner) return { tabRef: undefined, body: message.content, citations: [] as MessageCitation[], viewContext: undefined, pointContext: undefined };
    const point = parsePointContext(message.content);
    const talk = parseTalkToAgentContext(point.body);
    const parsed = parseMessageTabContext(talk.body);
    const cited = parseMessageCitations(parsed.body);
    return {
      tabRef: parsed.tabRef,
      body: cited.body,
      citations: cited.citations,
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
    const copyText = citations.length ? formatCitationsPlainText(citations, body) : body;
    const hasBubble = citations.length > 0 || Boolean(body.trim());
    // Owner turns: a soft right-aligned bubble; context rides along as small pills.
    return <article id={message.id} tabIndex={-1} data-citation-source={message.id} data-message-role="owner" data-message-author={message.authorType === "team_member" ? authorName : undefined}
      className={cx("group/msg flex min-w-0 flex-col items-end outline-none", focused && "-mx-3 rounded-xl bg-info-soft px-3 py-2")}>
      <div className={cx("flex min-w-0 flex-col items-end gap-1.5", "max-w-[85%]")}>
        {message.authorType === "team_member" && <span data-citation-exclude className="px-1 text-2xs font-medium text-fg-3">{authorName}</span>}
        {tabRef && <TabRefChip tabRef={tabRef} className="" />}
        {hasBubble && <div data-owner-bubble
          className="min-w-0 max-w-full rounded-2xl rounded-br-[5px] border border-line bg-bubble px-3.5 py-2 text-fg">
          {citations.map((citation, idx) => (
            <CitationResponseCard
              key={citation.id ?? idx}
              citation={citation}
              onJump={onJumpToCitation}
              leading={idx === 0}
              trailing={idx === citations.length - 1 && !body.trim()}
            />
          ))}
          {body.trim() && <Markdown content={body} className="markdown-chat" cached />}
        </div>}
        {pointContext && <ContextChip kind="point" context={pointContext} />}
        {viewContext && <ContextChip kind="view" context={viewContext} />}
        {attachments}
      </div>
      {toolCalls}
      <MessageActions align="end" className="mt-1" copyText={copyText} createdAt={message.createdAt} machine={machine} onFork={fork} forking={action.busy} />
    </article>;
  }

  // Agent / system turns: editorial full-width prose, no bubble.
  return <article ref={row} id={message.id} tabIndex={-1} data-citation-source={message.id} data-message-role={message.authorType} data-message-author={isAgent ? undefined : authorName}
    className={cx("group/msg flex min-w-0 flex-col outline-none", focused && "-mx-3 rounded-xl bg-info-soft px-3 py-2")}>
    {!continued && <AuthorLine slug={slug} name={authorName} system={message.authorType === "system"} />}
    {toolCalls}
    {(body.trim() || !attachments) && <Markdown content={body} className="markdown-chat" cached />}
    {attachments}
    <MessageActions className="mt-1" copyText={message.content} createdAt={runToolCount === undefined ? message.createdAt : run?.finishedAt ?? message.createdAt} machine={machine} onFork={fork} forking={action.busy} trailing={usage} />
  </article>;
});

/** Says under a reply that it was cut short. */
function StoppedNote({ text }: { text: string }) {
  return <p data-stopped-note className="-mt-2 mb-4 flex min-w-0 items-start gap-2 text-xs leading-[1.5] text-fg-2">
    <CircleStop size={13} aria-hidden className="mt-[2.5px] shrink-0 text-warn" />
    <span className="min-w-0 break-words selectable">{text}</span>
  </p>;
}

/** Under messages that wait for a later run: what they wait for. */
function WaitingNote({ run }: { run: AgentRun }) {
  const commands = useHelmStore(selectRunningCommands(run.threadId));
  return <p data-waiting-note className="-mt-2 flex items-center gap-1.5 self-end text-2xs text-fg-3">
    <Clock size={11} aria-hidden /> {commands === 0 ? "Waits until Helm is done" : commands === 1 ? "Waits while a command runs" : `Waits while ${commands} commands run`}
  </p>;
}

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

/**
 * The commands that go on beside the rest of a live reply: more than one at a time, or one the agent has moved on from.
 * They are listed once, below what the agent wrote, and go back to their place when they end.
 */
export function backgroundCommands(blocks: readonly StreamBlock[]): ToolCall[] {
  const all = blocks.flatMap((block) => block.kind === "tools" ? block.calls : []);
  const running = runningCommands(all);
  const tail = blocks.at(-1);
  return running.length > 1 || (running.length === 1 && !(tail?.kind === "tools" && tail.calls.at(-1) === running[0])) ? running : [];
}

/** The commands still running under a live reply, as one quiet list. */
function RunningCommands({ calls }: { calls: readonly ToolCall[] }) {
  return <section data-running-commands={calls.length} aria-label="Running commands" className="mt-3 flex min-w-0 max-w-full flex-col rounded-lg border border-line bg-field/40 p-1 animate-fade-in">
    <p className="flex h-6 items-center gap-2 px-2 text-2xs font-medium text-fg-3">
      <Spinner size={11} className="shrink-0 text-info" /> {calls.length === 1 ? "1 command running" : `${calls.length} commands running`}
    </p>
    {calls.map((call) => <ToolCallRow key={call.id} call={call} live background />)}
  </section>;
}

export type StreamBlock =
  | { kind: "text"; key: string; text: string }
  | { kind: "tools"; key: string; calls: ToolCall[] };

/** A tool call the run is still working on as opposed to a settled one. */
export function toolCallUnsettled(call: ToolCall): boolean {
  return call.status === "running" || call.status === "pending";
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
  const row = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const article = row.current;
    return () => { if (article) carrySelection(id, article); };
  }, [id]);
  const all = useMemo(() => stream ? streamBlocks(stream) : [], [stream]);
  const background = useMemo(() => backgroundCommands(all), [all]);
  const blocks = useMemo(() => !background.length ? all : all.flatMap((block): StreamBlock[] => {
    if (block.kind === "text") return [block];
    const calls = block.calls.filter((call) => !background.includes(call));
    return calls.length ? [{ ...block, calls }] : [];
  }), [all, background]);
  const busy = all.some((block) => block.kind === "tools" && block.calls.some(toolCallUnsettled));
  const tail = blocks.at(-1);
  return <article ref={row} aria-live="polite" aria-busy="true" data-streaming className="flex min-w-0 flex-col">
    {!continued && <AuthorLine slug={slug} name={name ?? "Agent"} live />}
    {!all.length && <ThinkingIndicator />}
    {blocks.map((block) => block.kind === "text"
      ? <div key={block.key} className={cx("min-w-0", block === tail && !busy && "streaming-caret")}>
        <Markdown content={block.text} className="markdown-chat" /></div>
      : <LiveToolFeed key={block.key} calls={block.calls} />)}
    {last && tail?.kind === "tools" && !busy && <div className="mt-1.5 flex"><ThinkingIndicator /></div>}
    {background.length > 0 && <RunningCommands calls={background} />}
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
  const machine = usePodMachineLabel(run.podId);
  const action = useAction();
  return <div role="alert" className="flex items-start gap-3 rounded-xl border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft px-4 py-3 shadow-card">
    <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
    <div className="min-w-0 flex-1">
      <p className="text-sm font-semibold text-fg">Agent run failed</p>
      <p className="mt-0.5 line-clamp-4 text-sm whitespace-pre-wrap text-fg-2 selectable" title={run.error}>{run.error?.trim() || "The run stopped without an error message."}</p>
      {(run.finishedAt || machine) && <p className="mt-1 flex items-center gap-1.5 text-2xs text-fg-3 tnum">
        {run.finishedAt && <span>{dateTime(run.finishedAt)}</span>}
        {run.finishedAt && machine && <span aria-hidden className="text-fg-3/60">·</span>}
        {machine && <span data-run-machine={machine.isLocal ? "local" : "remote"} title={machine.title}>{machine.label}</span>}
      </p>}
    </div>
    <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" disabled={action.busy} onClick={() => void action.run(() => retry(run.threadId))}>
      {action.busy ? <Spinner size={11} /> : <RotateCcw size={12} />} Retry</button>
  </div>;
}

/** Quiet notice + Run now when the thread's most recent turn was missed (`skipped` with a reason). */
export function MissedRunBanner({ run }: { run: AgentRun }) {
  const { retryThread, callSystem, notify } = useHelmStore(useShallow((state) => ({
    retryThread: state.retryThread, callSystem: state.callSystem, notify: state.notify,
  })));
  const action = useAction();
  const when = run.dueAt ? formatScheduleTime(run.dueAt) : run.finishedAt ? dateTime(run.finishedAt) : undefined;
  const runNow = () => void action.run(async () => {
    if (run.triggerId) {
      await callSystem("triggers.runNow", { id: run.triggerId });
      notify("Started the schedule");
    } else {
      await retryThread(run.threadId);
    }
  });
  return <div role="status" data-missed-run={run.id} className="flex items-start gap-3 rounded-xl border border-[color-mix(in_srgb,var(--c-warn)_35%,transparent)] bg-warn-soft px-4 py-3 shadow-card">
    <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" />
    <div className="min-w-0 flex-1">
      <p className="text-sm font-semibold text-fg">Turn missed</p>
      <p className="mt-0.5 text-sm whitespace-pre-wrap text-fg-2 selectable">{run.error?.trim()}</p>
      {when && <p className="mt-1 text-2xs text-fg-3 tnum">{when}</p>}
    </div>
    <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" disabled={action.busy} onClick={runNow}>
      {action.busy ? <Spinner size={11} /> : <Play size={11} />} Run now</button>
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
      missedRun: run?.status === "skipped" && run.error?.trim() ? run : undefined,
      loadOlder: state.loadOlderMessages,
    };
  };
}

const toolStatusWeight: Record<ToolCall["status"], number> = { pending: 1, running: 2, blocked: 3, succeeded: 4, failed: 5, stopped: 6 };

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

/** The message text selected inside the transcript `container`, with where it is on screen and who wrote it. */
export function extractTranscriptSelection(container: HTMLElement): TranscriptSelection | undefined {
  const captured = captureTranscriptCitation(container, window.getSelection());
  if (!captured) return undefined;
  const bounds = captured.range.getBoundingClientRect();
  return {
    text: captured.selector.text,
    rect: bounds.width || bounds.height ? bounds : captured.range.getClientRects?.()[0] ?? bounds,
    ...(captured.author && { author: captured.author }),
    ...(captured.messageId && { messageId: captured.messageId }),
  };
}

export type QuoteHandler = (
  quote: Omit<ComposerQuote, "id">,
  sourceAnchor?: CitationSourceAnchor,
) => void;

/**
 * Cursor-anchored selection toolbar modeled directly on T3 Code's `AssistantSelectionToolbar`:
 * - Places `Cite` right under mouse drag release (`RELEASE_INSET`), or above/below the message edge
 *   for double/triple-click, keyboard, touch, or scroll-restore
 * - Portal-mounted `fixed z-50` so transcript overflow never clips it
 * - `restoreAfterScroll`, `Tab` focus, `⌘⇧Q` / `Ctrl+Shift+Q` cite shortcut, `Esc` dismiss
 * - Captures `clickedAt` relative to the source article so the floating comment editor opens right in place
 */
function SelectionCiteToolbar({ scroller, onQuote }: {
  scroller: RefObject<HTMLDivElement | null>;
  onQuote: QuoteHandler;
}) {
  const [selection, setSelection] = useState<{
    quote: Omit<ComposerQuote, "id">;
    sourceAnchor: CitationSourceAnchor;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft" | "release"
    >;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const onQuoteRef = useRef(onQuote);
  onQuoteRef.current = onQuote;

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: window.innerWidth || 1024, height: window.innerHeight || 768 };
    toolbar.style.left = "0px";
    const maxWidth = resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport });
    if (maxWidth > 0) toolbar.style.maxWidth = `${maxWidth}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth || 72, height: toolbar.offsetHeight || 34 },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  useEffect(() => {
    const viewport = scroller.current;
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = (release: SelectionPoint | null) => {
      const captured = captureTranscriptCitation(viewport, window.getSelection());
      if (!captured) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      const hasLayout = viewportRect.width > 0 && viewportRect.height > 0;
      if (hasLayout) {
        if (!isSelectionRectVisible(rect, [viewportRect])) {
          clear();
          return;
        }
        const common = captured.range.commonAncestorContainer;
        const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
        let node: Node | null = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
        let visible = false;
        for (; node && !visible; node = walker.nextNode()) {
          if (!captured.range.intersectsNode(node)) continue;
          if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none") continue;
          const fragment = document.createRange();
          fragment.selectNodeContents(node);
          if (node === captured.range.startContainer) fragment.setStart(node, captured.range.startOffset);
          if (node === captured.range.endContainer) fragment.setEnd(node, captured.range.endOffset);
          if (!fragment.toString().trim()) continue;
          const lines = Array.from(fragment.getClientRects());
          if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
          const clips = [viewportRect, ...selectionClipRects(node.parentElement, viewport)];
          visible = lines.some((line) => isSelectionRectVisible(line, clips));
        }
        if (!visible) {
          clear();
          return;
        }
      }
      setSelection({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        quote: {
          text: captured.selector.text,
          start: captured.selector.start,
          end: captured.selector.end,
          prefix: captured.selector.prefix,
          suffix: captured.selector.suffix,
          ...(captured.author && { author: captured.author }),
          ...(captured.messageId && { messageId: captured.messageId }),
        },
        placement: {
          bounds: viewportRect,
          selection: rect,
          anchorLeft: captured.source.getBoundingClientRect().left,
          release,
        },
      });
    };

    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [scroller]);

  useEffect(() => {
    if (!selection) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (!toolbar || event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        actionsRef.current?.cancel();
        setSelection(null);
        return;
      }
      const citeButton = citeButtonRef.current;
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (
        citeButton &&
        !citeButton.disabled &&
        mod &&
        event.shiftKey &&
        !event.altKey &&
        (event.key.toLowerCase() === "q" || event.code === "KeyQ")
      ) {
        event.preventDefault();
        event.stopPropagation();
        citeButton.click();
        return;
      }
      if (
        !toolbar.contains(event.target as Node) &&
        event.key === "Tab" &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        const action = [...toolbar.querySelectorAll<HTMLButtonElement>("button")].find((btn) => !btn.disabled);
        if (!action) return;
        event.preventDefault();
        event.stopPropagation();
        action.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [selection]);

  if (!selection || typeof document === "undefined") return null;

  const tooLong = selection.quote.text.length > CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (tooLong) return;
    let { sourceAnchor } = selection;
    if (
      event.detail > 0 &&
      !("pointerType" in event.nativeEvent && (event.nativeEvent as PointerEvent).pointerType === "touch")
    ) {
      const sourceRect = sourceAnchor.source.getBoundingClientRect();
      sourceAnchor = {
        ...sourceAnchor,
        clickedAt: { x: event.clientX - sourceRect.left, y: event.clientY - sourceRect.top },
      };
    }
    const picked = selection.quote;
    window.getSelection()?.removeAllRanges();
    actionsRef.current?.reset();
    setSelection(null);
    onQuoteRef.current(picked, sourceAnchor);
  };

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      tabIndex={-1}
      aria-label="Selection actions"
      data-quote-popover
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-line-2 bg-raised p-1 text-fg shadow-pop"
    >
      <button
        ref={citeButtonRef}
        type="button"
        disabled={tooLong}
        data-cite-action={tooLong ? "disabled" : "enabled"}
        aria-label={tooLong ? "Selection is too long to cite" : "Cite selection in composer"}
        title={tooLong ? "Selection is too long to cite" : isMac ? "Cite selection (⌘⇧Q)" : "Cite selection (Ctrl+Shift+Q)"}
        onMouseDown={(event) => event.preventDefault()}
        onPointerDown={(event) => event.preventDefault()}
        onClick={cite}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:pointer-events-none disabled:opacity-45"
      >
        <Quote size={12} aria-hidden className="text-info" />
        {tooLong ? "Shorten selection" : "Cite"}
      </button>
    </div>,
    document.body,
  );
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
 * Thread transcript: Helm's one chat layout, used by every chat surface
 * through {@link ChatPane}. Owner bubbles on the right, agent prose full-width (never in bubbles),
 * compact tool groups, a tight centered column that reads the same at drawer and full-page widths.
 */
export function ThreadMessages({
  threadId, onFork, focusMessageId, emptyState, docked = false, onQuote, onJumpToCitation,
  hideRoutineTools = false, showMinimap = true,
}: {
  threadId?: ThreadId; focusMessageId?: ThreadMessage["id"]; onFork?: (message: ThreadMessage) => Promise<unknown>;
  /** Replaces the default welcome when the thread has no messages yet. */
  emptyState?: ReactNode;
  /** A pinned panel (a task header) sits right above: extra top room + a soft top fade. */
  docked?: boolean;
  /** Cite selected message text in a reply; without it, selecting text offers nothing. */
  onQuote?: QuoteHandler;
  /** Jump to and pulse-highlight a cited message passage when clicking a citation card. */
  onJumpToCitation?: (citation: MessageCitation) => void;
  /** Hide routine completed tool groups and settled routine T3/handoff rows. */
  hideRoutineTools?: boolean;
  /** Render the right-edge timeline minimap when the thread has at least 4 conversational turns. */
  showMinimap?: boolean;
}) {
  const developerMode = useIsDeveloperMode();
  const view = useHelmStore(useShallow(selectThreadView(threadId)));
  const { threads: allThreads, projects: allProjects, runs: allRuns, secretRequests: allSecretRequests, t3Watches: allT3Watches } = useHelmStore(useShallow((s) => ({
    threads: s.threads,
    projects: s.projects,
    runs: s.runs,
    secretRequests: s.secretRequests,
    t3Watches: s.t3Watches,
  })));
  const streamed = useHelmStore(selectStreamSignal(threadId));
  const { messages: messagesForThread, agentSlug, agentName, hasOlder, failedRun, missedRun } = view;
  const pending = useMemo(() => view.pendingIds ? view.pendingIds.split("\n") : [], [view.pendingIds]);
  const timeline = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  /** When the button was let go, or Infinity while it is down: a second click may follow. */
  const pressed = useRef(0);
  const older = useAction();
  const [atBottom, setAtBottom] = useState(true);
  useEffect(() => {
    const node = timeline.current;
    if (!node || !nearBottom.current) return;
    // Never under a pointer that selects, or away from what is selected. It follows again with the next words after that.
    if (Date.now() < pressed.current + SELECTION_MULTI_CLICK_INTERVAL_MS || selectedIn(node)) setAtBottom(node.scrollHeight - node.scrollTop - node.clientHeight < 80);
    else { node.scrollTop = node.scrollHeight; setAtBottom(true); }
  }, [threadId, messagesForThread, streamed, failedRun, missedRun]);
  useEffect(() => {
    const node = timeline.current;
    if (!node) return;
    const down = (event: PointerEvent) => { if (event.button === 0) pressed.current = Infinity; }, up = () => { if (pressed.current === Infinity) pressed.current = Date.now(); };
    node.addEventListener("pointerdown", down);
    for (const name of ["pointerup", "pointercancel"]) window.addEventListener(name, up, true);
    return () => {
      node.removeEventListener("pointerdown", down);
      for (const name of ["pointerup", "pointercancel"]) window.removeEventListener(name, up, true);
    };
  }, []);
  useEffect(() => {
    if (focusMessageId && messagesForThread?.some((message) => message.id === focusMessageId)) {
      document.getElementById(focusMessageId)?.scrollIntoView({ block: "center" });
    }
  }, [focusMessageId, messagesForThread]);
  const items = useMemo(() => [...(messagesForThread ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)), [messagesForThread]);
  const timelineItems = useMemo(() => groupTranscriptItems(items), [items]);
  const visibleTimelineItems = useMemo(() => {
    return timelineItems.filter((entry) => {
      if (entry.kind === "moved") return true;
      if (entry.kind === "message" && !developerMode && isT3CodeEvent(entry.message) && !isHandoffResult(entry.message)) {
        return false;
      }
      if (!hideRoutineTools) return true;
      if (entry.kind === "tools") return !isRoutineToolGroup(entry.calls);
      if (isT3CodeEvent(entry.message) || isHandoffResult(entry.message)) return !isRoutineEventMessage(entry.message);
      return true;
    });
  }, [timelineItems, hideRoutineTools, developerMode]);

  // Done subagents & done T3 watches belong chronologically in chat history rather than pinned above the composer.
  type ChronologicalEntry =
    | { kind: "timeline"; entry: TranscriptItem; createdAt: string; order: number }
    | { kind: "settled_handoff"; thread: Thread; projectName?: string; failed: boolean; createdAt: string; order: number }
    | { kind: "settled_t3"; watch: T3CodeWatch; createdAt: string; order: number };

  const chronologicalEntries = useMemo<ChronologicalEntry[]>(() => {
    const out: ChronologicalEntry[] = visibleTimelineItems.map((entry, idx) => ({
      kind: "timeline",
      entry,
      createdAt: entry.kind === "message" ? entry.message.createdAt : entry.kind === "moved" ? entry.createdAt : (entry.sources[0]?.createdAt ?? ""),
      order: idx,
    }));
    if (!threadId) return out;
    const oldestLoaded = hasOlder && items.length > 0 ? items[0]!.createdAt : undefined;

    // 1. Settled child handoffs not already represented by a `helm-handoff` message in `items`.
    const mentionedHandoffIds = new Set<ThreadId>();
    for (const msg of items) {
      if (!isHandoffResult(msg)) continue;
      const parsedId = parseHandoffThreadId(msg.content);
      if (parsedId) mentionedHandoffIds.add(parsedId);
    }
    const settledChildren = allThreads.filter(
      (t) => t.parentThreadId === threadId && t.handoff && !mentionedHandoffIds.has(t.id) && !isHandoffActive(t, allRuns, allSecretRequests),
    );
    for (const child of settledChildren) {
      const last = latestRun(allRuns, child.id);
      const failed = last?.status === "failed";
      if (hideRoutineTools && !failed) continue;
      const ts = last?.finishedAt ?? child.updatedAt;
      if (oldestLoaded && ts < oldestLoaded) continue;
      const projectName = allProjects.find((p) => p.id === child.handoff?.projectId)?.name;
      out.push({ kind: "settled_handoff", thread: child, ...(projectName && { projectName }), failed, createdAt: ts, order: 1_000_000 });
    }

    // 2. Settled T3 Code watches (Developer Mode only) not already represented by a `t3-mcp-watcher` message in `items`.
    if (developerMode) {
      const t3EventMsgs = items.filter((msg) => isT3CodeEvent(msg) && !isHandoffResult(msg));
      const watches = t3WatchesForThread({ t3Watches: allT3Watches }, threadId);
      for (const watch of watches) {
        const phase = t3WatchPhase(watch);
        if (phase === "running" || phase === "waiting_input") continue;
        const alreadyReported = t3EventMsgs.some(
          (msg) => msg.content.includes(watch.t3ThreadId) || Boolean(watch.link && msg.content.includes(watch.link)),
        );
        if (alreadyReported) continue;
        if (hideRoutineTools && (phase === "completed" || phase === "cancelled")) continue;
        const ts = watch.updatedAt || watch.createdAt;
        if (oldestLoaded && ts < oldestLoaded) continue;
        out.push({ kind: "settled_t3", watch, createdAt: ts, order: 1_000_001 });
      }
    }

    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.order - b.order);
    return out;
  }, [visibleTimelineItems, threadId, hasOlder, items, allThreads, allRuns, allSecretRequests, allProjects, allT3Watches, developerMode, hideRoutineTools]);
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
  const movedRuns = useHelmStore((state) => state.movedRuns);
  const moved = useMemo(() => allRuns.flatMap((run) => run.threadId === threadId ? freshMove(run, items, movedRuns) ?? [] : [])[0],
    [allRuns, threadId, items, movedRuns]);
  /** What to say under turns that were cut short, by the id of their last message. */
  const cutShort = useMemo(() => {
    const byRun = new Map<string, { at: number; calls: ToolCall[] }>();
    items.forEach((message, at) => {
      if (!message.runId || message.authorType !== "agent") return;
      byRun.set(message.runId, { at, calls: [...byRun.get(message.runId)?.calls ?? [], ...message.toolCalls] });
    });
    return new Map([...byRun].flatMap(([runId, { at, calls }]) => {
      const text = cutShortText(calls, allRuns.find((run) => run.id === runId), items[at + 1]?.authorType === "owner");
      return text ? [[items[at]!.id as string, text] as const] : [];
    }));
  }, [items, allRuns]);
  const going = allRuns.find((run) => run.threadId === threadId && run.status !== "queued" && !isTerminalRunStatus(run.status));
  const waiting = useMemo(() => threadId && going ? waitingMessages(allRuns, threadId) : undefined, [allRuns, going, threadId]);
  // Hide the banner once a newer message (e.g. the owner's follow-up) landed after the failure or miss.
  const showFailure = failedRun && !items.some((message) => message.createdAt > (failedRun.finishedAt ?? failedRun.startedAt ?? ""));
  const showMissed = missedRun && !items.some((message) => message.createdAt > (missedRun.finishedAt ?? missedRun.dueAt ?? missedRun.startedAt ?? ""));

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
    if (node && selectedIn(node)) window.getSelection()?.removeAllRanges();
    nearBottom.current = true;
    setAtBottom(true);
    node?.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
  };

  // Show the agent's identity once per turn: at the turn's first tool group or message, not on every row.
  let lastAuthor: string | undefined;
  const authorKey = (message: ThreadMessage) => `${message.authorType}:${message.authorId}`;
  const AGENT_TURN = "agent:*";
  const toRow = (item: ChronologicalEntry) => {
    if (item.kind === "settled_handoff") {
      lastAuthor = "system:handoff";
      return <SettledHandoffRow key={`handoff:${item.thread.id}`} thread={item.thread} projectName={item.projectName} failed={item.failed} timestamp={item.createdAt} />;
    }
    if (item.kind === "settled_t3") {
      lastAuthor = "system:t3";
      return <SettledT3Row key={`t3:${item.watch.id}`} watch={item.watch} timestamp={item.createdAt} />;
    }
    const { entry } = item;
    if (entry.kind === "moved") return <RunMovedRow key={entry.key} from={entry.from} to={entry.to} back={entry.back} />;
    if (entry.kind === "tools") {
      const opensTurn = !lastAuthor?.startsWith("agent:");
      if (opensTurn) lastAuthor = AGENT_TURN;
      const group = <ToolCallsGroup key={entry.key} calls={entry.calls} sources={entry.sources} between={!opensTurn} flush={opensTurn} compact anchorIds={entry.anchorIds} />;
      const row = opensTurn
        ? <div key={entry.key} className="flex min-w-0 flex-col"><AuthorLine slug={agentSlug} name={agentName ?? "Agent"} />{group}</div>
        : group;
      return withNote(row, entry.anchorIds.at(-1));
    }
    const { message } = entry;
    const key = authorKey(message);
    const continued = message.authorType !== "owner" && (lastAuthor === key || (lastAuthor === AGENT_TURN && message.authorType === "agent"));
    lastAuthor = key;
    const row = <MessageRow key={message.id} message={message} fallbackSlug={agentSlug} focused={message.id === focusMessageId}
      onFork={onFork} onJumpToCitation={onJumpToCitation} hideToolCalls continued={continued} runToolCount={runUsage.get(message.id)} />;
    return withNote(row, message.id);
  };
  const withNote = (row: ReactElement, id?: string) => {
    const cut = id && cutShort.get(id);
    return cut ? <Fragment key={row.key}>{row}<StoppedNote text={cut} /></Fragment> : row;
  };
  const waits = (item: ChronologicalEntry) => !!waiting && item.kind === "timeline" && item.entry.kind === "message" && waiting.has(item.entry.message.id);
  const rows = chronologicalEntries.filter((item) => !waits(item)).map(toRow);
  const streamingContinues = !!lastAuthor?.startsWith("agent:");
  // What waits for a later run stands below the reply it waits for.
  const waitingRows = chronologicalEntries.filter(waits).map(toRow);

  const list = <div data-transcript-list className={cx("@container mx-auto flex w-full max-w-[740px] flex-col gap-3 px-4 pb-4", docked ? "pt-6" : "pt-4")}>
    {hasOlder && <button type="button" onClick={loadOlder} disabled={older.busy}
      className="mx-auto flex h-7 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-xs text-fg-3 shadow-card transition-colors hover:border-line-2 hover:text-fg-2">
      {older.busy ? <Spinner size={11} /> : <History size={12} />} Load older messages</button>}
    {!items.length && !chronologicalEntries.length && !pending.length && !showFailure && !showMissed && (emptyState ?? <ChatWelcome compact slug={agentSlug} title={`Start a conversation${agentName ? ` with ${agentName}` : ""}`}>
      Ask a question, hand off work, or paste context. Replies stream in live.</ChatWelcome>)}
    {rows}
    {moved && <RunMovedRow {...moved} />}
    {pending.map((id, index) => <StreamingRow key={id} id={id} slug={agentSlug} name={agentName} continued={index > 0 || streamingContinues} last={index === pending.length - 1} />)}
    {waitingRows.length > 0 && <div data-waiting-messages className="mt-3 flex min-w-0 flex-col gap-3">{waitingRows}</div>}
    {waitingRows.length > 0 && going && <WaitingNote run={going} />}
    {showFailure && <FailedRunBanner run={failedRun} />}
    {showMissed && <MissedRunBanner run={missedRun} />}
  </div>;

  return <div className="relative flex min-h-0 flex-1 flex-col" data-transcript="chat">
    <div ref={timeline} data-thread-transcript data-citation-viewport className={cx("min-h-0 flex-1 overflow-y-auto", docked && "fade-top")}
      onScroll={() => measure(false)}><TranscriptResized value={measure}>{list}</TranscriptResized></div>
    {showMinimap && minimapMessages.length >= MINIMAP_MIN_TURNS && <TimelineMinimap messages={minimapMessages} scroller={timeline} activeId={focusMessageId} />}
    {onQuote && <SelectionCiteToolbar scroller={timeline} onQuote={onQuote} />}
    {!atBottom && <button type="button" onClick={jumpToLatest} aria-label="Jump to latest message"
      className="absolute bottom-3 left-1/2 z-10 flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full border border-line-2 bg-raised/80 pr-3.5 pl-3 text-xs font-medium text-fg-2 shadow-pop backdrop-blur-md transition-colors animate-rise-in hover:text-fg">
      <ArrowDown size={13} /> Jump to latest</button>}
  </div>;
}
