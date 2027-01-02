import { ArrowUpRight, FolderOpen, GitBranch, ListTodo, MessageSquare } from "lucide-react";
import {
  chatPreview, isTerminalRunStatus, NOBODY, runStatusLabel, runWaitingForComputer,
  type AgentRun, type ChatPreview as ChatPreviewModel, type ModelConfig, type Project, type SecretRequest, type Task, type Thread, type ThreadMessage,
} from "@helm/protocol";
import { dateTime, shortTime } from "../../lib/presentation";
import { cx, Dot, Pill, Spinner, type Tone } from "../ui";

/** Canonical visual tone for a turn/schedule status (pairs with `@helm/protocol`'s `runStatusLabel`). */
export function runStatusTone(run: Pick<AgentRun, "status" | "podId" | "error" | "summary">): Tone {
  if (!isTerminalRunStatus(run.status) && run.podId === NOBODY) return "warn";
  switch (run.status) {
    case "completed": return "ok";
    case "failed": return "bad";
    case "skipped": return run.error?.trim() ? "warn" : "quiet";
    case "waiting_input": return "warn";
    case "running": return "info";
    case "cancelled":
    case "queued":
      return "quiet";
  }
}

/**
 * Canonical plain-English status badge (`label`, `tone`, `detail`) for a turn in Schedules, Live rail, and lists.
 * Uses `runStatusLabel` from `@helm/protocol` so desktop, mobile, and lists never diverge.
 */
export function describeRunStatus(
  run: Pick<AgentRun, "status" | "podId" | "error" | "summary">,
  modelConfig?: Pick<ModelConfig, "provider" | "acpPreset" | "acpCommand" | "acpCwd">,
): {
  label: string;
  tone: Tone;
  detail?: string;
} {
  if (!isTerminalRunStatus(run.status) && run.podId === NOBODY) {
    return { label: "Waiting", tone: "warn", detail: runWaitingForComputer(modelConfig).text };
  }
  const label = runStatusLabel(run);
  const tone = runStatusTone(run);
  if (run.status === "failed") {
    return { label, tone, detail: run.error?.trim() || "Stopped without an error message" };
  }
  if (run.status === "skipped") {
    if (run.error?.trim()) return { label, tone, detail: run.error.trim() };
    const summary = run.summary?.trim();
    return { label, tone, detail: summary && summary.toLowerCase() !== "called off" ? summary : undefined };
  }
  return { label, tone, detail: run.summary?.trim() || undefined };
}

/** Compact preview row for any chat list (Task side chats, All chats, search). */
export function ChatPreview({
  thread,
  task,
  project,
  messages,
  runs,
  secretRequests,
  subtitle,
  compact = false,
  onOpen,
}: {
  thread: Thread;
  task?: Pick<Task, "id" | "key" | "title" | "threadId">;
  project?: Pick<Project, "id" | "name" | "color">;
  messages?: readonly ThreadMessage[];
  runs?: readonly AgentRun[];
  secretRequests?: readonly SecretRequest[];
  /** Override/append secondary metadata line (e.g. search snippet or project/task tags). */
  subtitle?: string;
  compact?: boolean;
  onOpen?: () => void;
}) {
  const preview: ChatPreviewModel = chatPreview({ thread, task, messages, runs, secretRequests });
  const Icon = project ? FolderOpen : thread.parentThreadId ? GitBranch : thread.kind === "task_thread" ? ListTodo : MessageSquare;
  const secondary = subtitle ?? preview.line;
  const isWaiting = preview.status === "waiting";
  const isRunning = preview.status === "running";
  const isFailed = preview.status === "failed";
  const isMissed = preview.status === "missed";

  const content = (
    <>
      {isRunning
        ? <span data-chat-preview-live className="mt-0.5 grid size-[14px] shrink-0 place-items-center"><Spinner size={13} /></span>
        : <Icon size={compact ? 13 : 14} style={project ? { color: project.color } : undefined} className={cx("mt-0.5 shrink-0", !project && "text-fg-3")} />}
      <span className="min-w-0 flex-1">
        <span className={cx("block truncate leading-[18px]", compact ? "text-sm" : "text-[13px]", preview.unreadCount > 0 ? "font-semibold text-fg" : "text-fg-2")}>
          {preview.title}
        </span>
        {(isWaiting || isFailed || isMissed || secondary) && (
          <span className="mt-0.5 flex items-center gap-1.5 text-2xs text-fg-3">
            {isWaiting && <Pill tone="warn" className="h-4 shrink-0 px-1.5 text-2xs">{preview.statusLabel}</Pill>}
            {isFailed && <Pill tone="bad" className="h-4 shrink-0 px-1.5 text-2xs">{preview.statusLabel}</Pill>}
            {isMissed && <Pill tone="warn" className="h-4 shrink-0 px-1.5 text-2xs">{preview.statusLabel}</Pill>}
            {secondary && <span className="truncate">{secondary}</span>}
          </span>
        )}
      </span>
      <span className="flex h-[18px] shrink-0 items-center gap-1.5">
        {preview.unreadCount > 0 && <Dot tone="info" />}
        <time className="text-2xs text-fg-3 tnum" title={dateTime(thread.updatedAt)} dateTime={thread.updatedAt}>{shortTime(thread.updatedAt)}</time>
        {compact && onOpen && <ArrowUpRight size={12} className="shrink-0 text-fg-3 opacity-0 group-hover:opacity-100" />}
      </span>
    </>
  );

  const rowClass = cx(
    "group flex w-full items-start gap-2 rounded-lg text-left transition-colors",
    compact ? "px-2 py-1.5" : "px-2.5 py-2",
    isWaiting ? "bg-warn/5 hover:bg-hover" : "hover:bg-hover",
  );

  if (!onOpen) {
    return <div data-chat-preview={thread.id} data-chat-status={preview.status} className={rowClass}>{content}</div>;
  }
  return (
    <button type="button" data-chat-preview={thread.id} data-chat-status={preview.status} title={preview.title} onClick={onOpen} className={rowClass}>
      {content}
    </button>
  );
}
