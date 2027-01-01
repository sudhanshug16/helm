import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { ChevronRight, FilePenLine, FileText, GitBranch, Globe, ListTodo, MessageSquare, RotateCcw, Search, Terminal, Wrench } from "lucide-react";
import {
  formatToolCall, lastOutputLine, nonZeroExit, runningCommands,
  type MessageBlock, type ThreadId, type ToolCall, type ToolFormatKind, type ToolGroupData,
} from "@helm/protocol";
import { dateTime, shortTime } from "../../lib/presentation";
import { errorText, toolDetailsKey, useHelmStore } from "../../store/useHelmStore";
import { cx, Pill, Spinner, type Tone } from "../ui";
import { useResized, type ToolCallSource } from "./shared";

/** Maximum visible collapsed steps in a live worklog before earlier steps fold behind a toggle. */
export const LIVE_TOOL_STEP_WINDOW = 6;

function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

/** The step itself failed (as opposed to a command that ran and returned a non-zero exit code). */
const isFailure = (call: ToolCall) => call.status === "failed" && !nonZeroExit(call);

const toolDotClass: Record<ToolCall["status"], string> = {
  pending: "bg-fg-3/60",
  running: "bg-info",
  succeeded: "bg-ok/80",
  blocked: "bg-warn",
  failed: "bg-bad",
  stopped: "bg-fg-3/60",
};

const toolStatusTone: Record<ToolCall["status"], Tone> = {
  pending: "quiet",
  running: "info",
  succeeded: "quiet",
  blocked: "warn",
  failed: "bad",
  stopped: "quiet",
};

const toolStatusLabel: Record<ToolCall["status"], string> = {
  pending: "pending",
  running: "working",
  succeeded: "done",
  blocked: "not allowed",
  failed: "failed",
  stopped: "stopped",
};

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

/** What a row says about how its step ended, beside the time it took. Empty when simply done. */
function toolOutcome(call: ToolCall): { label: string; tone: Tone; dot: string } {
  const exit = nonZeroExit(call);
  if (exit) return { label: `exit ${exit.code}`, tone: exit.harmless ? "quiet" : "warn", dot: exit.harmless ? "bg-fg-3/60" : "bg-warn" };
  return { label: call.status === "succeeded" ? "" : toolStatusLabel[call.status], tone: toolStatusTone[call.status], dot: toolDotClass[call.status] };
}

function ToolStatusMark({ call, quiet = false }: { call: ToolCall; quiet?: boolean }) {
  // Fixed-size slot so a spinner swapping to a dot never shifts the step label.
  return (
    <span className="grid size-[11px] shrink-0 place-items-center">
      {call.status === "running" && !quiet
        ? <Spinner size={11} className="shrink-0 text-info" />
        : <span aria-hidden className={cx("size-1.5 rounded-full", toolOutcome(call).dot, call.status === "running" && "animate-pulse-dot")} />}
    </span>
  );
}

function InspectorBlock({ label, children, tone }: { label: string; children: ReactNode; tone?: "bad" }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className={cx("font-sans text-[10px] font-semibold tracking-[0.06em] uppercase", tone === "bad" ? "text-bad" : "text-fg-3")}>{label}</span>
      {children}
    </div>
  );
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

/** `call` with every value once an open row has loaded any omitted fields; until then, loading/error state. */
function useWholeCall(call: ToolCall, source: ToolCallSource | undefined, open: boolean): { whole?: ToolCall; error?: string; retry: () => void } {
  const loaded = useHelmStore((state) => (source && call.omitted ? state.toolDetails[source.threadId]?.[toolDetailsKey(source.id, call)] : undefined));
  const online = useHelmStore((state) => state.streamOnline);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const missing = !!call.omitted && !loaded;
  const { id, status } = call;
  const { id: messageId, threadId } = source ?? {};
  useEffect(() => {
    if (!open || !missing || !messageId || !threadId) return;
    let current = true;
    setError(undefined);
    useHelmStore.getState().loadToolDetails(threadId, messageId, { id, status }).catch((reason: unknown) => {
      if (current) setError(errorText(reason));
    });
    return () => { current = false; };
  }, [open, missing, threadId, messageId, id, status, online, attempt]);
  return { whole: missing ? undefined : loaded ?? call, error, retry: () => setAttempt((value) => value + 1) };
}

function ToolCallInspector({ call, source }: { call: ToolCall; source?: ToolCallSource }) {
  const { whole, error: loadError, retry } = useWholeCall(call, source, true);
  const online = useHelmStore((state) => state.streamOnline);
  useResized(true, !!whole, loadError);
  return (
    <div className="mt-1 mb-1.5 ml-2 flex min-w-0 flex-col gap-2.5 rounded-lg border border-line bg-code p-3 font-mono text-2xs leading-[1.55] animate-fade-in">
      <p className="font-sans text-2xs text-fg-3">
        {call.tool} · {toolOutcome(call).label || toolStatusLabel[call.status]}{call.startedAt ? ` · ${dateTime(call.startedAt)}` : ""}
      </p>
      {!whole && (!source
        ? <p data-tool-details="later" className="font-sans text-fg-3 select-none">The details come with the finished reply.</p>
        : loadError
          ? (
            <div role="alert" data-tool-details="failed" className="flex items-center gap-2 font-sans text-fg-2 select-none">
              <span className="min-w-0 flex-1">{online ? `Could not load the details. ${loadError}` : "Not connected. The details load when your computer is back."}</span>
              <button type="button" className="btn h-6 shrink-0 px-2 text-2xs" onClick={retry}><RotateCcw size={11} /> Retry</button>
            </div>
          )
          : <p role="status" data-tool-details="loading" className="flex items-center gap-2 font-sans text-fg-3 select-none"><Spinner size={11} /> Loading details…</p>)}
      {whole && whole.input !== undefined && (
        <InspectorBlock label="Input">
          <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap text-fg-2 selectable">{pretty(whole.input)}</pre>
        </InspectorBlock>
      )}
      {whole && whole.output !== undefined && (
        <InspectorBlock label="Output">
          <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap text-fg-2 selectable">{pretty(whole.output)}</pre>
        </InspectorBlock>
      )}
      {call.error && (
        <InspectorBlock label="Error" tone="bad">
          <p className="whitespace-pre-wrap text-bad selectable">{call.error}</p>
        </InspectorBlock>
      )}
    </div>
  );
}

function RepeatedCallSubRow({ call, source, index, total, defaultOpen = false }: {
  call: ToolCall; source?: ToolCallSource; index: number; total: number; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useResized(open);
  const isLatest = index === total - 1;
  return (
    <div className="flex min-w-0 max-w-full flex-col" data-tool-repeat-item={index + 1}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex h-6 min-w-0 max-w-full items-center gap-2 rounded-md px-2 text-left text-2xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
      >
        <ToolStatusMark call={call} />
        <span className="shrink-0 font-mono font-medium text-fg-2 tnum">#{index + 1}</span>
        {call.startedAt && <time className="min-w-0 truncate tnum" dateTime={call.startedAt} title={dateTime(call.startedAt)}>{shortTime(call.startedAt)}</time>}
        {isLatest && <span className="shrink-0 rounded bg-hover px-1 text-[10px] text-fg-3">latest</span>}
        <span className="flex-1" />
        <ToolElapsed call={call} />
        <ChevronRight size={10} className={cx("shrink-0 text-fg-3 transition-transform duration-150", open && "rotate-90")} />
      </button>
      {open && <ToolCallInspector call={call} source={source} />}
    </div>
  );
}

export function ToolCallRow({
  call,
  calls,
  source,
  sources,
  defaultOpen = false,
  live = false,
  count = 1,
  background = false,
}: {
  call: ToolCall;
  calls?: readonly ToolCall[];
  source?: ToolCallSource;
  sources?: readonly (ToolCallSource | undefined)[];
  defaultOpen?: boolean;
  live?: boolean;
  count?: number;
  /** Listed in {@link RunningCommands}: show its newest output line instead of the verb. */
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
  return (
    <div className="flex min-w-0 max-w-full flex-col" data-tool-call={call.status} {...(live && { "data-live-tool-call": call.id })}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        title={call.error ?? `${formatted.label && formatted.detail ? `${formatted.detail}\n` : ""}${call.tool} · ${outcome.label || toolStatusLabel[call.status]}${repeatCount > 1 ? ` · ${repeatCount} identical steps` : ""}`}
        className={cx(
          "group/tool flex h-7 min-w-0 max-w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors",
          activeRunning ? "border border-info/20 bg-info-soft/50 hover:bg-info-soft/70" : "hover:bg-hover",
        )}
      >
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
        ? (
          <div data-tool-repeat-list={items.length} className="mt-1 mb-1.5 ml-3 flex min-w-0 max-w-full flex-col gap-0.5 border-l border-line pl-2 animate-fade-in">
            {items.map((item, idx) => (
              <RepeatedCallSubRow
                key={item.id}
                call={item}
                source={sources?.[idx] ?? source}
                index={idx}
                total={items.length}
                defaultOpen={idx === items.length - 1}
              />
            ))}
          </div>
        )
        : <ToolCallInspector call={call} source={source} />)}
    </div>
  );
}

/** A step the turn is still working on. */
export function toolCallUnsettled(call: ToolCall): boolean {
  return call.status === "running" || call.status === "pending";
}

/**
 * Commands still running beside the rest of a live reply: more than one at once, or one the agent moved on from.
 * Listed once below what the agent wrote, and returned to their place when they finish.
 */
export function backgroundCommands(blocks: readonly MessageBlock[]): ToolCall[] {
  const all = blocks.flatMap((block) => (block.kind === "tools" ? block.group.calls : []));
  const running = runningCommands(all);
  const tail = blocks.at(-1);
  return running.length > 1 || (running.length === 1 && !(tail?.kind === "tools" && tail.group.calls.at(-1) === running[0])) ? running : [];
}

/** Commands still running under a live reply, as one quiet list. */
export function RunningCommands({ calls }: { calls: readonly ToolCall[] }) {
  return (
    <section data-running-commands={calls.length} aria-label="Running commands" className="mt-3 flex min-w-0 max-w-full flex-col rounded-lg border border-line bg-field/40 p-1 animate-fade-in">
      <p className="flex h-6 items-center gap-2 px-2 text-2xs font-medium text-fg-3">
        <Spinner size={11} className="shrink-0 text-info" /> {calls.length === 1 ? "1 command running" : `${calls.length} commands running`}
      </p>
      {calls.map((call) => <ToolCallRow key={call.id} call={call} live background />)}
    </section>
  );
}

/**
 * One unified renderer for grouped steps from `chat-view.ts` (`ToolGroupData`):
 * - `live`: capped auto-open worklog on a crisp rail with consecutive identical settled steps folded (`×N`).
 * - settled: quiet collapsed-by-default disclosure row (`N steps · Read, Search`), expanding to the exact same folded steps (`×N`).
 */
export function ToolGroup({
  group,
  threadId,
  between = false,
  flush = false,
  compact = false,
  defaultExpanded = false,
}: {
  group: ToolGroupData;
  threadId?: ThreadId;
  between?: boolean;
  flush?: boolean;
  compact?: boolean;
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showAll, setShowAll] = useState(false);
  useResized(group.live ? showAll : expanded);

  if (!group.calls.length) return null;

  const sourceFor = (messageId: string | undefined): ToolCallSource | undefined =>
    threadId && messageId ? { id: messageId as ToolCallSource["id"], threadId } : undefined;

  if (group.live) {
    const hidden = Math.max(0, group.steps.length - LIVE_TOOL_STEP_WINDOW);
    const visible = hidden > 0 && !showAll ? group.steps.slice(-LIVE_TOOL_STEP_WINDOW) : group.steps;
    return (
      <div
        data-live-tool-feed={group.calls.length}
        data-citation-exclude
        className="my-1.5 ml-1 flex min-w-0 max-w-full flex-col gap-0.5 border-l-2 border-line-2 pl-2.5 animate-fade-in first:mt-0 last:mb-0"
      >
        {hidden > 0 && (
          <button
            type="button"
            data-worklog-earlier
            aria-expanded={showAll}
            onClick={() => setShowAll((value) => !value)}
            className="inline-flex h-6 items-center gap-1.5 self-start rounded-md px-2 text-2xs font-medium text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
          >
            {showAll ? "Show fewer steps" : `+${hidden} earlier ${hidden === 1 ? "step" : "steps"}`}
          </button>
        )}
        {visible.map((step) => (
          <ToolCallRow key={step.call.id} call={step.call} calls={step.calls} count={step.count} live />
        ))}
      </div>
    );
  }

  const running = group.calls.some((call) => call.status === "running");
  const failed = group.calls.some(isFailure);
  const blocked = group.calls.some((call) => call.status === "blocked");

  return (
    <div
      data-tool-calls-group={group.calls.length}
      data-citation-exclude
      className={cx("flex min-w-0 max-w-full flex-col", between ? (compact ? "-mt-1" : "-mt-1.5") : !flush && "mt-2")}
    >
      {group.anchorIds.map((id) => <span key={id} id={id} aria-hidden className="sr-only" />)}
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        aria-label={group.summary}
        className="inline-flex h-6 max-w-full items-center gap-1.5 self-start px-0 text-left text-xs text-fg-3 transition-colors hover:text-fg-2 focus-visible:text-fg"
      >
        <ChevronRight size={11} className={cx("shrink-0 text-fg-3 transition-transform duration-150", expanded && "rotate-90")} />
        {running ? <Spinner size={11} className="shrink-0 text-info" />
          : failed ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-bad" />
          : blocked ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warn" />
          : null}
        <span className={cx("shrink-0", failed ? "text-bad" : blocked ? "text-warn" : undefined)}>{group.summary}</span>
        {!expanded && group.verbSummary && <span className="min-w-0 truncate text-fg-3/70">· {group.verbSummary}</span>}
      </button>
      {expanded && (
        <div className="mt-1 ml-1.5 flex min-w-0 max-w-full flex-col gap-px border-l border-line pl-2.5 animate-fade-in">
          {group.steps.map((step) => {
            const sources = step.messageIds.map(sourceFor);
            const singleSource = sources[step.calls.length - 1];
            return (
              <ToolCallRow
                key={step.call.id}
                call={step.call}
                calls={step.calls}
                count={step.count}
                source={singleSource}
                sources={sources}
                defaultOpen={group.steps.length === 1 && step.count === 1}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
