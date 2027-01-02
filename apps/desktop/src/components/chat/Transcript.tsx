import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import { AlertTriangle, ArrowDown, Check, ChevronDown, ChevronUp, CircleStop, Clock, Copy, GitBranch, History, Laptop, Pencil, Play, Quote, RotateCcw, Sparkles } from "lucide-react";
import {
  classifyAiFailure, groupMessageParts, isTerminalRunStatus, liveParts, messageParts, plainText, runMovedText, timeline as buildTimeline, toPlainError,
  type AgentRun, type Attachment, type ChatUi, type MessageBlock, type MessagePart, type PodId, type ProjectId, type ThreadId, type ThreadMessage, type TimelineRow, type ToolCall,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { captureTranscriptCitation, type CitationSourceAnchor } from "../../lib/citation-highlight";
import { CITATION_MAX_TEXT_LENGTH, type ComposerQuote, type MessageCitation } from "../../lib/composer-quotes";
import { useIsDeveloperMode } from "../../lib/dev-mode";
import { dateTime, formatScheduleTime, formatTokenCount, isMac, latestRun, runTokenUsage, shortTime } from "../../lib/presentation";
import type { PodMachineLabel } from "../../lib/pod-config";
import { freshMove } from "../../lib/run-place";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  SELECTION_MULTI_CLICK_INTERVAL_MS,
  selectionClipRects,
  type SelectionPoint,
} from "../../lib/selection-actions";
import { carrySelection, restoreSelection, selectedIn } from "../../lib/transcript-selection";
import { defaultRoleOf, toLiveMessage, useHelmStore, type HelmState } from "../../store/useHelmStore";
import { selectRunningCommands } from "../ActiveRunBar";
import { MessageAttachments } from "../Attachments";
import { ConnectAiCard } from "../ConnectAiCard";
import { MINIMAP_MIN_TURNS, TimelineMinimap } from "../TimelineMinimap";
import { cx, Markdown, Pill, RoleAvatar, Spinner, useAction, useCopy } from "../ui";
import { CitationResponseCard, ContextPartChip, EventRow, SettledHandoffRow, SettledT3Row, TabRefChip, type CitationPart, type ContextPart } from "./ContextParts";
import { TranscriptResized, usePodMachineLabel } from "./shared";
import { backgroundCommands, RunningCommands, ToolGroup, toolCallUnsettled } from "./ToolGroup";
import { UiPart } from "./UiPart";

const actionButton = "inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-md px-1.5 text-2xs font-medium text-fg-3 transition-colors duration-100 hover:bg-hover hover:text-fg disabled:opacity-40";

/** Small identity line above agent prose: avatar + name, no bold header noise. */
function AuthorLine({ slug, name, system = false, live = false }: { slug?: string; name: string; system?: boolean; live?: boolean }) {
  return (
    <header data-citation-exclude className="mb-1.5 flex h-5 min-w-0 items-center gap-2">
      <RoleAvatar slug={slug} size="sm" live={live} />
      <span className="truncate text-xs font-medium text-fg-2">{name}</span>
      {system && <Pill className="h-4 px-1">system</Pill>}
    </header>
  );
}

/** The one line that says a turn changed computers. */
function RunMovedRow({ from, to, back }: { from: string; to: string; back: boolean }) {
  const before = usePodMachineLabel(from);
  const after = usePodMachineLabel(to);
  return (
    <p data-run-moved title={`${before?.title} → ${after?.title}`} className="flex min-w-0 items-start gap-1.5 text-xs text-fg-3">
      <Laptop size={12} className="mt-0.5 shrink-0" />
      <span className="min-w-0">{runMovedText({ from: before?.label, to: after?.label, back })}</span>
    </p>
  );
}

/** Quiet per-message actions (Copy, Edit, Branch, time, machine label, optional trailing token usage). */
export function MessageActions({ copyText, createdAt, machine, onEdit, onFork, forking = false, align = "start", className, trailing }: {
  copyText: string; createdAt: string; machine?: PodMachineLabel; onEdit?: () => void; onFork?: () => void; forking?: boolean; align?: "start" | "end"; className?: string; trailing?: ReactNode;
}) {
  const { copied, copy } = useCopy();
  const meta = (
    <span className="inline-flex min-w-0 items-center gap-1 px-1 text-2xs text-fg-3">
      <time className="shrink-0 tnum" dateTime={createdAt} title={dateTime(createdAt)}>{shortTime(createdAt)}</time>
      {machine && <>
        <span aria-hidden className="text-fg-3/60">·</span>
        <span data-message-machine={machine.isLocal ? "local" : "remote"} className="max-w-[160px] truncate" title={machine.title}>{machine.label}</span>
      </>}
    </span>
  );
  return (
    <div
      data-message-actions
      className={cx(
        "flex h-7 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100",
        align === "end" ? "justify-end" : "-ml-1.5",
        copied && "opacity-100",
        className,
      )}
    >
      {align === "end" && meta}
      {onEdit && (
        <button
          type="button"
          data-edit-message
          className={actionButton}
          aria-label="Edit message"
          title="Edit and send again"
          onClick={onEdit}
        >
          <Pencil size={12} />
        </button>
      )}
      {copyText.trim() && (
        <button
          type="button"
          className={cx(actionButton, copied && "text-ok hover:text-ok")}
          aria-label={copied ? "Copied message" : "Copy message"}
          title="Copy message"
          onClick={() => copy(copyText)}
        >
          {copied ? <><Check size={12} strokeWidth={2.2} /><span>Copied</span></> : <Copy size={12} />}
        </button>
      )}
      {onFork && (
        <button
          type="button"
          className={actionButton}
          title="Branch a side chat from here"
          aria-label="Branch from this message"
          disabled={forking}
          onClick={onFork}
        >
          {forking ? <Spinner size={11} /> : <GitBranch size={12} />}
        </button>
      )}
      {align === "start" && meta}
      {trailing}
    </div>
  );
}

/** Quiet token readout for a finished turn (`14.2k tok`); tooltip breaks it down with plain words. */
export function RunUsage({ run, toolCount = 0, className }: {
  run?: Pick<AgentRun, "status" | "inputTokens" | "outputTokens" | "cachedTokens">; toolCount?: number; className?: string;
}) {
  if (!run || !isTerminalRunStatus(run.status)) return null;
  const usage = runTokenUsage(run);
  if (!usage.total) return null;
  const detail = [
    `Input ${formatTokenCount(usage.input)}`,
    `cached ${formatTokenCount(usage.cached)}`,
    `output ${formatTokenCount(usage.output)}`,
    ...(toolCount ? [`${toolCount} ${toolCount === 1 ? "step" : "steps"}`] : []),
  ].join(" · ");
  return (
    <span data-run-usage className={cx("px-1 text-2xs text-fg-3 tnum", className)} title={detail} aria-label={`${formatTokenCount(usage.total)} tokens: ${detail}`}>
      {formatTokenCount(usage.total)} tok
    </span>
  );
}

/**
 * Shared ordered block renderer used by BOTH settled `MessageRow` and streaming `LiveRow`,
 * guaranteeing identical order and DOM structure for text, grouped steps, inline UIs, and attachments.
 */
function MessageBlocks({
  blocks,
  threadId,
  compact = false,
  streaming = false,
  busy = false,
  cachedMarkdown = true,
  onJumpToCitation,
  onDraftMessage,
}: {
  blocks: readonly MessageBlock[];
  threadId?: ThreadId;
  compact?: boolean;
  streaming?: boolean;
  busy?: boolean;
  cachedMarkdown?: boolean;
  onJumpToCitation?: (citation: MessageCitation) => void;
  onDraftMessage?: (text: string) => void;
}) {
  const tail = blocks.at(-1);
  const nodes: ReactNode[] = [];
  let i = 0;
  while (i < blocks.length) {
    const block = blocks[i]!;
    if (block.kind === "tools") {
      nodes.push(
        <ToolGroup
          key={block.group.key}
          group={block.group}
          threadId={threadId}
          compact={compact}
          flush={i === 0}
        />,
      );
      i++;
      continue;
    }

    const { part } = block;
    if (part.kind === "attachment") {
      const batch: Attachment[] = [part.attachment];
      const start = i;
      while (i + 1 < blocks.length) {
        const next = blocks[i + 1]!;
        if (next.kind === "part" && next.part.kind === "attachment") {
          batch.push(next.part.attachment);
          i++;
        } else break;
      }
      nodes.push(<MessageAttachments key={`att:${start}`} attachments={batch} align="start" />);
      i++;
      continue;
    }

    if (part.kind === "text") {
      const showCaret = streaming && block === tail && !busy;
      nodes.push(
        <div key={`text:${i}`} data-chat-block="text" className={cx("min-w-0", showCaret && "streaming-caret")}>
          <Markdown content={part.markdown} className="markdown-chat" cached={cachedMarkdown && !streaming} />
        </div>,
      );
    } else if (part.kind === "ui") {
      nodes.push(<UiPart key={`ui:${part.ui.id}`} ui={part.ui} call={part.call} compact={compact} onDraftMessage={onDraftMessage} />);
    } else if (part.kind === "context") {
      nodes.push(<ContextPartChip key={`ctx:${i}`} part={part} align="start" />);
    } else if (part.kind === "citation") {
      nodes.push(
        <CitationResponseCard
          key={`cit:${part.id ?? i}`}
          part={part}
          onJump={onJumpToCitation}
          leading={i === 0}
          trailing={i === blocks.length - 1}
        />,
      );
    } else if (part.kind === "event") {
      nodes.push(<EventRow key={`ev:${i}`} event={part} createdAt="" />);
    }
    i++;
  }
  return <>{nodes}</>;
}

/**
 * One message row in Helm's single chat layout:
 * - Owner turns as right-aligned soft bubbles with tab/point/view/app context chips and citation cards.
 * - Agent / system turns as full-width editorial prose with interleaved blocks (text, steps, UIs, attachments).
 */
export const MessageRow = memo(function MessageRow({
  message,
  parts: providedParts,
  blocks: providedBlocks,
  uis,
  fallbackSlug,
  focused,
  canEdit = false,
  onEdit,
  onFork,
  onJumpToCitation,
  onDraftMessage,
  hideToolCalls = false,
  continued = false,
  usage,
  compact = false,
}: {
  message: ThreadMessage;
  parts?: readonly MessagePart[];
  blocks?: readonly MessageBlock[];
  uis?: readonly ChatUi[];
  fallbackSlug?: string;
  focused: boolean;
  canEdit?: boolean;
  onEdit?: (message: ThreadMessage, content: string) => Promise<unknown>;
  usage?: { run: AgentRun; toolCount: number };
  onFork?: (message: ThreadMessage) => Promise<unknown>;
  onJumpToCitation?: (citation: MessageCitation) => void;
  onDraftMessage?: (text: string) => void;
  hideToolCalls?: boolean;
  continued?: boolean;
  compact?: boolean;
}) {
  const slug = useHelmStore((state) => (message.authorType === "agent" ? state.roles.find((role) => role.id === message.authorId)?.slug : undefined)) ?? fallbackSlug;
  const fallbackPodId = useHelmStore((state) => (
    !message.podId && message.runId ? state.runs.find((r) => r.id === message.runId)?.podId : undefined
  ));
  const machine = usePodMachineLabel(message.podId ?? fallbackPodId);
  const action = useAction();
  const editAction = useAction();
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [showPrevious, setShowPrevious] = useState(false);
  const row = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (row.current) restoreSelection(message.id, row.current);
  }, [message.id]);
  useEffect(() => { if (!canEdit && editing) setEditing(false); }, [canEdit, editing]);

  const parts = useMemo(
    () => providedParts ?? messageParts(message, { uis }),
    [providedParts, message, uis],
  );
  const blocks = useMemo(() => {
    if (providedBlocks) return hideToolCalls ? providedBlocks.filter((b) => b.kind !== "tools") : providedBlocks;
    const filtered = hideToolCalls ? parts.filter((p) => p.kind !== "tool") : parts;
    return groupMessageParts(message.id, filtered, { messageId: message.id, live: false });
  }, [providedBlocks, parts, hideToolCalls, message.id]);

  const owner = message.authorType === "owner" || message.authorType === "team_member";
  const isAgent = message.authorType === "agent";
  const authorName = isAgent ? "Helm" : message.authorName || (message.authorType === "system" ? "Helm" : "Unknown");
  const fork = onFork ? () => void action.run(() => onFork(message)) : undefined;
  const copyText = useMemo(
    () => (parts.some((p) => p.kind === "text" || p.kind === "citation" || p.kind === "ui" || p.kind === "event")
      ? plainText(parts, { mode: "copy" })
      : ""),
    [parts],
  );

  // Standalone system event (handoff report, T3 Code update, continuity notice)
  if (parts.length === 1 && parts[0]!.kind === "event") {
    return <EventRow id={message.id} event={parts[0]!} createdAt={message.createdAt} focused={focused} />;
  }

  if (owner) {
    const tabParts = parts.filter((p): p is ContextPart => p.kind === "context" && p.source === "tab");
    const trailingContexts = parts.filter((p): p is ContextPart => p.kind === "context" && p.source !== "tab");
    const citationParts = parts.filter((p): p is CitationPart => p.kind === "citation");
    const textBody = parts
      .filter((p): p is Extract<MessagePart, { kind: "text" }> => p.kind === "text")
      .map((p) => p.markdown)
      .join("\n\n");
    const attachmentList = parts
      .filter((p): p is Extract<MessagePart, { kind: "attachment" }> => p.kind === "attachment")
      .map((p) => p.attachment);
    const toolBlocks = blocks.filter((b): b is Extract<MessageBlock, { kind: "tools" }> => b.kind === "tools");
    const uiParts = parts.filter((p): p is Extract<MessagePart, { kind: "ui" }> => p.kind === "ui");
    const hasBubble = citationParts.length > 0 || Boolean(textBody.trim());
    const versions = message.previousVersions ?? [];
    const startEditing = () => {
      setEditDraft(message.content);
      setEditing(true);
    };
    const saveEdit = () => {
      const next = editDraft.trim();
      if (!next || !onEdit) return;
      if (next === message.content.trim()) { setEditing(false); return; }
      void editAction.run(async () => {
        await onEdit(message, next);
        setEditing(false);
      });
    };

    return (
      <article
        id={message.id}
        tabIndex={-1}
        data-citation-source={message.id}
        data-message-role="owner"
        data-message-author={message.authorType === "team_member" ? authorName : undefined}
        className={cx("group/msg flex min-w-0 flex-col items-end outline-none", focused && "-mx-3 rounded-xl bg-info-soft px-3 py-2")}
      >
        <div className="flex min-w-0 max-w-[85%] flex-col items-end gap-1.5">
          {message.authorType === "team_member" && <span data-citation-exclude className="px-1 text-2xs font-medium text-fg-3">{authorName}</span>}
          {tabParts.map((part, idx) => <TabRefChip key={idx} part={part} />)}
          {editing ? (
            <div data-message-editor className="flex w-[min(520px,82vw)] max-w-full flex-col gap-2 rounded-2xl border border-info/50 bg-surface p-3 shadow-card">
              <textarea
                data-edit-message-input
                aria-label="Edit message"
                autoFocus
                rows={3}
                value={editDraft}
                disabled={editAction.busy}
                onChange={(e) => setEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(false); }
                  else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveEdit(); }
                }}
                className="field min-h-[72px] w-full text-sm"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" disabled={editAction.busy} onClick={() => setEditing(false)}>Cancel</button>
                <button type="button" data-save-edit-message className="btn btn-primary h-7 px-2.5 text-xs" disabled={editAction.busy || !editDraft.trim()} onClick={saveEdit}>
                  {editAction.busy && <Spinner size={11} className="text-primary-ink" />} Save & send
                </button>
              </div>
            </div>
          ) : hasBubble && (
            <div data-owner-bubble className="min-w-0 max-w-full rounded-2xl rounded-br-[5px] border border-line bg-bubble px-3.5 py-2 text-fg">
              {citationParts.map((part, idx) => (
                <CitationResponseCard
                  key={part.id ?? idx}
                  part={part}
                  onJump={onJumpToCitation}
                  leading={idx === 0}
                  trailing={idx === citationParts.length - 1 && !textBody.trim()}
                />
              ))}
              {textBody.trim() && <Markdown content={textBody} className="markdown-chat" cached />}
            </div>
          )}
          {versions.length > 0 && !editing && (
            <div className="flex max-w-full flex-col items-end gap-1">
              <button
                type="button"
                data-message-versions-toggle
                aria-expanded={showPrevious}
                onClick={() => setShowPrevious((open) => !open)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
              >
                <span>Edited</span>
                <span>·</span>
                <span>{showPrevious ? "Hide previous" : versions.length === 1 ? "Previous version" : `${versions.length} previous versions`}</span>
                {showPrevious ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              </button>
              {showPrevious && (
                <div data-message-versions className="flex max-w-full flex-col gap-1.5 rounded-xl border border-line bg-field px-3 py-2 text-left text-xs text-fg-2 selectable">
                  {versions.map((ver, idx) => (
                    <div key={`${ver.editedAt}-${idx}`} className="border-b border-line pb-1.5 last:border-0 last:pb-0">
                      <p className="text-2xs text-fg-3">Original{versions.length > 1 ? ` #${idx + 1}` : ""} · edited {shortTime(ver.editedAt)}</p>
                      <p className="mt-0.5 whitespace-pre-wrap text-fg-2">{ver.content}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          {trailingContexts.map((part, idx) => <ContextPartChip key={idx} part={part} align="end" />)}
          {attachmentList.length > 0 && <MessageAttachments attachments={attachmentList} align="end" />}
        </div>
        {uiParts.map((part) => <UiPart key={part.ui.id} ui={part.ui} call={part.call} compact={compact} onDraftMessage={onDraftMessage} />)}
        {toolBlocks.map((b) => <ToolGroup key={b.group.key} group={b.group} threadId={message.threadId} compact />)}
        {!editing && (
          <MessageActions
            align="end"
            className="mt-1"
            copyText={copyText}
            createdAt={message.createdAt}
            machine={machine}
            onEdit={canEdit && onEdit && message.authorType === "owner" ? startEditing : undefined}
            onFork={fork}
            forking={action.busy}
          />
        )}
      </article>
    );
  }

  // Agent / system turns: editorial full-width prose, no bubble.
  const usageEl = usage ? <RunUsage run={usage.run} toolCount={usage.toolCount} /> : undefined;
  return (
    <article
      ref={row}
      id={message.id}
      tabIndex={-1}
      data-citation-source={message.id}
      data-message-role={message.authorType}
      data-message-author={isAgent ? undefined : authorName}
      className={cx("group/msg flex min-w-0 flex-col outline-none", focused && "-mx-3 rounded-xl bg-info-soft px-3 py-2")}
    >
      {!continued && <AuthorLine slug={slug} name={authorName} system={message.authorType === "system"} />}
      <MessageBlocks blocks={blocks} threadId={message.threadId} compact={compact} onJumpToCitation={onJumpToCitation} onDraftMessage={onDraftMessage} />
      <MessageActions
        className="mt-1"
        copyText={copyText}
        createdAt={usage ? usage.run.finishedAt ?? message.createdAt : message.createdAt}
        machine={machine}
        onFork={fork}
        forking={action.busy}
        trailing={usageEl}
      />
    </article>
  );
});

/** Says under a reply that it was cut short. */
function StoppedNote({ text }: { text: string }) {
  return (
    <p data-stopped-note className="-mt-2 mb-4 flex min-w-0 items-start gap-2 text-xs leading-[1.5] text-fg-2">
      <CircleStop size={13} aria-hidden className="mt-[2.5px] shrink-0 text-warn" />
      <span className="min-w-0 break-words selectable">{text}</span>
    </p>
  );
}

/** Under messages waiting for a later turn: what they wait for. */
function WaitingNote({ run }: { run: AgentRun }) {
  const commands = useHelmStore(selectRunningCommands(run.threadId));
  return (
    <p data-waiting-note className="-mt-2 flex items-center gap-1.5 self-end text-2xs text-fg-3">
      <Clock size={11} aria-hidden />{" "}
      {commands === 0 ? "Waits until Helm is done" : commands === 1 ? "Waits while a command runs" : `Waits while ${commands} commands run`}
    </p>
  );
}

/** Shimmering "Thinking…" pill shown before the first token arrives. */
export function ThinkingIndicator() {
  return (
    <span data-thinking className="inline-flex h-7 items-center gap-2 self-start rounded-full border border-line bg-field pr-3 pl-2.5">
      <Sparkles size={12} className="shrink-0 text-fg-3 animate-pulse-dot" />
      <span className="text-shimmer text-xs font-medium">Thinking…</span>
    </span>
  );
}

const LiveRow = memo(function LiveRow({
  id,
  threadId,
  slug,
  name,
  continued = false,
  last = true,
  compact = false,
  onGrow,
  onDraftMessage,
}: {
  id: string;
  threadId?: ThreadId;
  slug?: string;
  name?: string;
  continued?: boolean;
  last?: boolean;
  compact?: boolean;
  onGrow?: () => void;
  onDraftMessage?: (text: string) => void;
}) {
  const stream = useHelmStore((state) => state.streaming[id]);
  const uis = useHelmStore((state) => (threadId ? state.chatUis[threadId] : undefined));
  const row = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const article = row.current;
    return () => { if (article) carrySelection(id, article); };
  }, [id]);

  const allBlocks = useMemo(() => {
    if (!stream) return [];
    const live = toLiveMessage(id as ThreadMessage["id"], stream, uis);
    const parts = liveParts(live, { uis });
    return groupMessageParts(id, parts, { live: true });
  }, [id, stream, uis]);

  const background = useMemo(() => backgroundCommands(allBlocks), [allBlocks]);
  const blocks = useMemo(() => {
    if (!background.length) return allBlocks;
    const bgSet = new Set(background);
    const out: MessageBlock[] = [];
    for (const block of allBlocks) {
      if (block.kind !== "tools") {
        out.push(block);
        continue;
      }
      const calls = block.group.calls.filter((call) => !bgSet.has(call));
      if (!calls.length) continue;
      // Rebuild steps cleanly when background commands are lifted into the footer list.
      const subParts: MessagePart[] = calls.map((call) => ({ kind: "tool", call }));
      out.push(...groupMessageParts(block.group.key, subParts, { live: true }));
    }
    return out;
  }, [allBlocks, background]);

  useEffect(() => { onGrow?.(); }, [stream, onGrow]);

  const busy = allBlocks.some((block) => block.kind === "tools" && block.group.calls.some(toolCallUnsettled));
  const tail = blocks.at(-1);

  return (
    <article ref={row} aria-live="polite" aria-busy="true" data-streaming className="flex min-w-0 flex-col">
      {!continued && <AuthorLine slug={slug} name={name ?? "Helm"} live />}
      {!allBlocks.length && <ThinkingIndicator />}
      <MessageBlocks blocks={blocks} threadId={threadId} compact={compact} streaming busy={busy} cachedMarkdown={false} onDraftMessage={onDraftMessage} />
      {last && tail?.kind === "tools" && !busy && <div className="mt-1.5 flex"><ThinkingIndicator /></div>}
      {background.length > 0 && <RunningCommands calls={background} />}
    </article>
  );
});

export type StarterPrompt = { label: string; prompt?: string; icon?: LucideIcon };

/** Inviting empty conversation: emblem, short greeting, and optional starter prompt chips. */
export function ChatWelcome({ slug, title, children, prompts, onPrompt, compact = false, footer }: {
  slug?: string; title: string; children?: ReactNode; prompts?: readonly StarterPrompt[]; onPrompt?: (prompt: string) => void;
  compact?: boolean; footer?: ReactNode;
}) {
  return (
    <div data-chat-welcome className={cx("flex w-full flex-col items-center text-center animate-rise-in", compact ? "gap-3 px-5 py-8" : "gap-4 px-6 py-14")}>
      <span className="rounded-2xl border border-line bg-surface p-1.5 shadow-card"><RoleAvatar slug={slug} size="lg" /></span>
      <div className="flex max-w-[380px] flex-col gap-1">
        <p className={cx("font-semibold tracking-[-0.01em] text-fg", compact ? "text-[14px]" : "text-[16px]")}>{title}</p>
        {children && <div className="text-sm leading-[19px] text-fg-3">{children}</div>}
      </div>
      {!!prompts?.length && onPrompt && (
        <div
          role="group"
          aria-label="Starter prompts"
          className={cx("mt-1 flex", compact ? "w-full max-w-[320px] flex-col gap-1.5" : "max-w-[560px] flex-wrap justify-center gap-2")}
        >
          {prompts.map(({ label, prompt, icon: Icon = Sparkles }) => (
            <button
              key={label}
              type="button"
              data-starter-prompt
              onClick={() => onPrompt(prompt ?? label)}
              className={cx(
                "inline-flex items-center gap-2 border border-line bg-surface text-xs text-fg-2 shadow-card transition-[background-color,border-color,color] duration-100 hover:border-line-2 hover:bg-hover hover:text-fg",
                compact ? "h-9 rounded-xl px-3 text-left" : "h-8 rounded-full px-3.5",
              )}
            >
              <Icon size={12} className="shrink-0 text-fg-3" />
              <span className="min-w-0 truncate">{label}</span>
            </button>
          ))}
        </div>
      )}
      {footer}
    </div>
  );
}

/** Clean error banner + recovery actions when the chat's most recent turn failed. */
export function FailedRunBanner({ run }: { run: AgentRun }) {
  const { retry, role } = useHelmStore(useShallow((state) => ({
    retry: state.retryThread,
    role: state.roles.find((r) => r.id === run.agentId) ?? defaultRoleOf(state),
  })));
  const machine = usePodMachineLabel(run.podId);
  const action = useAction();
  const [showDetails, setShowDetails] = useState(false);

  const aiFailure = classifyAiFailure(run.error);
  if (aiFailure) {
    return (
      <ConnectAiCard
        mode="failed_turn"
        role={role}
        failedRun={run}
        failure={aiFailure}
        onReady={() => retry(run.threadId)}
        onRetry={() => retry(run.threadId)}
      />
    );
  }

  const raw = run.error?.trim();
  const plain = raw ? toPlainError(raw) : undefined;
  const shown = plain?.message || raw || "The turn stopped without an error message.";
  const details = plain?.details && plain.details !== shown ? plain.details : undefined;

  return (
    <div role="alert" data-failed-run={run.id} className="flex items-start gap-3 rounded-xl border border-[color-mix(in_srgb,var(--c-bad)_30%,transparent)] bg-bad-soft px-4 py-3 shadow-card">
      <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-fg">Turn failed</p>
        <p className="mt-0.5 line-clamp-4 text-sm whitespace-pre-wrap text-fg-2 selectable" title={raw}>
          {shown}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-fg-3 tnum">
          {run.finishedAt && <span>{dateTime(run.finishedAt)}</span>}
          {run.finishedAt && machine && <span aria-hidden className="text-fg-3/60">·</span>}
          {machine && <span data-run-machine={machine.isLocal ? "local" : "remote"} title={machine.title}>{machine.label}</span>}
          {details && (
            <>
              {(run.finishedAt || machine) && <span aria-hidden className="text-fg-3/60">·</span>}
              <button type="button" onClick={() => setShowDetails((v) => !v)} aria-expanded={showDetails} className="hover:text-fg">
                {showDetails ? "Hide details" : "Details"}
              </button>
            </>
          )}
        </div>
        {showDetails && details && (
          <pre className="mt-2 max-h-32 overflow-auto rounded-lg border border-line bg-field px-2.5 py-2 font-mono text-2xs whitespace-pre-wrap break-all text-fg-2 selectable">
            {details}
          </pre>
        )}
      </div>
      <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" disabled={action.busy} onClick={() => void action.run(() => retry(run.threadId))}>
        {action.busy ? <Spinner size={11} /> : <RotateCcw size={12} />} Try again
      </button>
    </div>
  );
}

/** Quiet notice + Run now when the chat's most recent turn was missed (`skipped` with a reason). */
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
  return (
    <div role="status" data-missed-run={run.id} className="flex items-start gap-3 rounded-xl border border-[color-mix(in_srgb,var(--c-warn)_35%,transparent)] bg-warn-soft px-4 py-3 shadow-card">
      <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-fg">Turn missed</p>
        <p className="mt-0.5 text-sm whitespace-pre-wrap text-fg-2 selectable">{run.error?.trim()}</p>
        {when && <p className="mt-1 text-2xs text-fg-3 tnum">{when}</p>}
      </div>
      <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" disabled={action.busy} onClick={runNow}>
        {action.busy ? <Spinner size={11} /> : <Play size={11} />} Run now
      </button>
    </div>
  );
}

/** Everything the transcript needs, selected so unrelated frames (other chats' deltas, sync progress) don't re-render it. */
export function selectThreadView(threadId?: ThreadId) {
  return (state: HelmState) => {
    const thread = threadId ? state.threads.find((item) => item.id === threadId) : undefined;
    const agent = thread ? state.roles.find((item) => item.id === thread.roleId) : undefined;
    const run = latestRun(state.runs, threadId);
    return {
      messages: threadId ? state.messages[threadId] : undefined,
      chatUis: threadId ? state.chatUis[threadId] : undefined,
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
 * Cheap, comparable signal for auto-scroll that changes whenever a chat's live replies grow:
 * bytes of text streamed, plus each live step's arrival, status changes, and output / error size.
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

/** Cursor-anchored selection toolbar (`Cite` + `⌘⇧Q` / `Ctrl+Shift+Q`). */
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

/** Memoized list of settled TimelineRows: never re-renders while words stream into the live reply. */
const TimelineRowsList = memo(function TimelineRowsList({
  rows,
  threadId,
  agentSlug,
  agentName,
  focusMessageId,
  lastOwnerMessageId,
  compact,
  onEditMessage,
  onFork,
  onJumpToCitation,
  onDraftMessage,
}: {
  rows: readonly TimelineRow[];
  threadId?: ThreadId;
  agentSlug?: string;
  agentName?: string;
  focusMessageId?: ThreadMessage["id"];
  lastOwnerMessageId?: ThreadMessage["id"];
  compact: boolean;
  onEditMessage?: (message: ThreadMessage, content: string) => Promise<unknown>;
  onFork?: (message: ThreadMessage) => Promise<unknown>;
  onJumpToCitation?: (citation: MessageCitation) => void;
  onDraftMessage?: (text: string) => void;
}) {
  const renderEmbedded = useCallback(
    (childId: ThreadId) => <Transcript threadId={childId} size="side" showMinimap={false} />,
    [],
  );

  return (
    <>
      {rows.map((row) => {
        switch (row.kind) {
          case "moved":
            return <RunMovedRow key={row.key} from={row.from} to={row.to} back={row.back} />;
          case "event":
            return (
              <EventRow
                key={row.key}
                id={row.messageId}
                event={row.event}
                createdAt={row.createdAt}
                focused={row.messageId === focusMessageId}
              />
            );
          case "settled_handoff":
            return (
              <SettledHandoffRow
                key={row.key}
                thread={row.thread}
                projectName={row.projectName}
                failed={row.failed}
                timestamp={row.createdAt}
                renderTranscript={renderEmbedded}
              />
            );
          case "settled_t3":
            return <SettledT3Row key={row.key} watch={row.watch} timestamp={row.createdAt} />;
          case "tools": {
            const groupEl = (
              <ToolGroup
                key={row.key}
                group={row.group}
                threadId={threadId}
                between={row.between}
                flush={row.opensTurn}
                compact
              />
            );
            const content = row.opensTurn
              ? <div key={row.key} className="flex min-w-0 flex-col"><AuthorLine slug={agentSlug} name={agentName ?? "Helm"} />{groupEl}</div>
              : groupEl;
            return row.cutShort ? <Fragment key={row.key}>{content}<StoppedNote text={row.cutShort} /></Fragment> : content;
          }
          case "message": {
            const msgEl = (
              <MessageRow
                key={row.key}
                message={row.message}
                parts={row.parts}
                blocks={row.blocks}
                fallbackSlug={agentSlug}
                focused={row.message.id === focusMessageId}
                canEdit={Boolean(onEditMessage && row.message.id === lastOwnerMessageId)}
                onEdit={onEditMessage}
                onFork={onFork}
                onJumpToCitation={onJumpToCitation}
                onDraftMessage={onDraftMessage}
                continued={row.continued}
                usage={row.usage}
                compact={compact}
              />
            );
            return row.cutShort ? <Fragment key={row.key}>{msgEl}<StoppedNote text={row.cutShort} /></Fragment> : msgEl;
          }
          case "ui": {
            const uiEl = (
              <article key={row.key} data-ui-row={row.ui.id} className="flex min-w-0 flex-col">
                {!row.continued && <AuthorLine slug={agentSlug} name={agentName ?? "Helm"} />}
                <UiPart ui={row.ui} compact={compact} onDraftMessage={onDraftMessage} />
              </article>
            );
            return row.cutShort ? <Fragment key={row.key}>{uiEl}<StoppedNote text={row.cutShort} /></Fragment> : uiEl;
          }
          case "waiting_note":
            return <WaitingNote key={row.key} run={row.run} />;
          case "failed_run":
            return <FailedRunBanner key={row.key} run={row.run} />;
          case "missed_run":
            return <MissedRunBanner key={row.key} run={row.run} />;
          case "live":
            return null;
        }
      })}
    </>
  );
});

const EMPTY_MESSAGES: readonly ThreadMessage[] = [];

/**
 * Helm's single transcript renderer for every web page (main chat, side chat, task chat,
 * expanded background chats). Powered by `@helm/protocol`'s `timeline()`, `liveParts()`,
 * and `messageParts()` so live and settled turns agree by construction, and historical rows
 * stay memoized while a new reply streams.
 */
export function Transcript({
  threadId,
  size = "full",
  onEditMessage,
  onFork,
  focusMessageId,
  emptyState,
  docked = false,
  onQuote,
  onJumpToCitation,
  onDraftMessage,
  hideRoutineTools = false,
  showMinimap = size === "full",
}: {
  threadId?: ThreadId;
  size?: "full" | "side";
  focusMessageId?: ThreadMessage["id"];
  onEditMessage?: (message: ThreadMessage, content: string) => Promise<unknown>;
  onFork?: (message: ThreadMessage) => Promise<unknown>;
  emptyState?: ReactNode;
  docked?: boolean;
  onQuote?: QuoteHandler;
  onJumpToCitation?: (citation: MessageCitation) => void;
  onDraftMessage?: (text: string) => void;
  hideRoutineTools?: boolean;
  showMinimap?: boolean;
}) {
  const compact = size === "side";
  const developerMode = useIsDeveloperMode();
  const view = useHelmStore(useShallow(selectThreadView(threadId)));
  const { threads: allThreads, projects: allProjects, runs: allRuns, secretRequests: allSecretRequests, t3Watches: allT3Watches, movedRuns } = useHelmStore(useShallow((s) => ({
    threads: s.threads,
    projects: s.projects,
    runs: s.runs,
    secretRequests: s.secretRequests,
    t3Watches: s.t3Watches,
    movedRuns: s.movedRuns,
  })));
  const { messages: messagesForThread, chatUis, agentSlug, agentName, hasOlder, failedRun, missedRun } = view;
  const pending = useMemo(() => (view.pendingIds ? view.pendingIds.split("\n") : []), [view.pendingIds]);
  // Track UI ids currently rendered inside live streams so standalone rows never duplicate them while streaming,
  // without changing reference on every streamed text delta.
  const liveUiIdsKey = useHelmStore((state) => {
    if (!threadId) return "";
    const threadUis = state.chatUis[threadId];
    if (!threadUis?.length) return "";
    const ids: string[] = [];
    for (const [id, stream] of Object.entries(state.streaming)) {
      if (stream.threadId !== threadId) continue;
      for (const part of liveParts(toLiveMessage(id as ThreadMessage["id"], stream, threadUis), { uis: threadUis })) {
        if (part.kind === "ui") ids.push(part.ui.id);
      }
    }
    return ids.sort().join("\n");
  });
  const liveUiIds = useMemo(() => (liveUiIdsKey ? new Set(liveUiIdsKey.split("\n")) : undefined), [liveUiIdsKey]);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const pressed = useRef(0);
  const older = useAction();
  const [atBottom, setAtBottom] = useState(true);

  const followBottom = useCallback(() => {
    const node = scrollerRef.current;
    if (!node || !nearBottom.current) return;
    if (Date.now() < pressed.current + SELECTION_MULTI_CLICK_INTERVAL_MS || selectedIn(node)) {
      setAtBottom(node.scrollHeight - node.scrollTop - node.clientHeight < 80);
    } else {
      node.scrollTop = node.scrollHeight;
      setAtBottom(true);
    }
  }, []);

  useEffect(() => {
    followBottom();
  }, [threadId, messagesForThread, pending.length, failedRun, missedRun, followBottom]);

  useEffect(() => {
    const node = scrollerRef.current;
    if (!node) return;
    const down = (event: PointerEvent) => { if (event.button === 0) pressed.current = Infinity; };
    const up = () => { if (pressed.current === Infinity) pressed.current = Date.now(); };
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

  const projectNames = useMemo(() => {
    const map = new Map<ProjectId, string>();
    for (const p of allProjects) map.set(p.id, p.name);
    return map;
  }, [allProjects]);

  const rawMessages = messagesForThread ?? EMPTY_MESSAGES;
  const lastOwnerMessageId = useMemo(() => {
    let last: ThreadMessage | undefined;
    for (const m of rawMessages) {
      if (m.authorType !== "owner") continue;
      if (!last || m.createdAt > last.createdAt || (m.createdAt === last.createdAt && m.id > last.id)) last = m;
    }
    return last?.id;
  }, [rawMessages]);
  const moved = useMemo(() => {
    const found = allRuns.flatMap((run) => (run.threadId === threadId ? freshMove(run, rawMessages, movedRuns) ?? [] : []))[0];
    return found ? { from: found.from as PodId, to: found.to as PodId, back: found.back } : undefined;
  }, [allRuns, threadId, rawMessages, movedRuns]);

  // History rows computed once via WeakMap-cached `timeline()` from `@helm/protocol`.
  // Omitting `live` keeps `historyRows` referentially stable while words stream in!
  const historyRows = useMemo(
    () =>
      buildTimeline({
        threadId,
        messages: rawMessages,
        runs: allRuns,
        uis: chatUis,
        handoffs: allThreads,
        secretRequests: allSecretRequests,
        projectNames,
        t3Watches: allT3Watches,
        moved,
        hideRoutineTools,
        developerMode,
        hasOlder,
      }),
    [threadId, rawMessages, allRuns, chatUis, allThreads, allSecretRequests, projectNames, allT3Watches, moved, hideRoutineTools, developerMode, hasOlder],
  );

  // Split settled rows (before live) from waiting messages & tail banners (after live).
  const { beforeLive, waitingRows, tailRows, streamingContinues } = useMemo(() => {
    const visibleHistory = liveUiIds
      ? historyRows.filter((row) => !(row.kind === "ui" && liveUiIds.has(row.ui.id)))
      : historyRows;
    const splitAt = visibleHistory.findIndex(
      (row) => (row.kind === "message" && row.waiting) || row.kind === "waiting_note" || row.kind === "failed_run" || row.kind === "missed_run",
    );
    const before = splitAt === -1 ? visibleHistory : visibleHistory.slice(0, splitAt);
    const rest = splitAt === -1 ? [] : visibleHistory.slice(splitAt);
    const waiting = rest.filter((row) => row.kind === "message" && row.waiting);
    const tail = rest.filter((row) => !(row.kind === "message" && row.waiting));
    let continues = false;
    for (let i = before.length - 1; i >= 0; i--) {
      const r = before[i]!;
      if (r.kind === "moved") continue;
      if (r.kind === "tools" || r.kind === "ui") continues = true;
      else if (r.kind === "message") continues = r.message.authorType === "agent";
      break;
    }
    return { beforeLive: before, waitingRows: waiting, tailRows: tail, streamingContinues: continues };
  }, [historyRows, liveUiIds]);

  const minimapMessages = useMemo(
    () =>
      historyRows
        .filter((row): row is Extract<TimelineRow, { kind: "message" }> => row.kind === "message")
        .map((row) => row.message),
    [historyRows],
  );

  const loadOlder = () => {
    if (!threadId) return;
    const node = scrollerRef.current;
    const before = node ? node.scrollHeight - node.scrollTop : 0;
    void older.run(async () => {
      await view.loadOlder(threadId);
      requestAnimationFrame(() => { if (node) node.scrollTop = node.scrollHeight - before; });
    });
  };

  const measure = useCallback((opened: boolean) => {
    const node = scrollerRef.current;
    if (!node) return;
    nearBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < (opened ? 2 : 80);
    setAtBottom(nearBottom.current);
  }, []);

  const jumpToLatest = () => {
    const node = scrollerRef.current;
    if (node && selectedIn(node)) window.getSelection()?.removeAllRanges();
    nearBottom.current = true;
    setAtBottom(true);
    node?.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
  };

  const empty = !beforeLive.length && !pending.length && !waitingRows.length && !tailRows.length;

  const list = (
    <div
      data-transcript-list
      className={cx(
        "@container mx-auto flex w-full flex-col",
        compact ? "gap-2.5 px-3 pb-12" : "max-w-[740px] gap-3 px-4 pb-12",
        docked ? "pt-6" : compact ? "pt-3" : "pt-4",
      )}
    >
      {hasOlder && (
        <button
          type="button"
          onClick={loadOlder}
          disabled={older.busy}
          className="mx-auto flex h-7 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-xs text-fg-3 shadow-card transition-colors hover:border-line-2 hover:text-fg-2"
        >
          {older.busy ? <Spinner size={11} /> : <History size={12} />} Load older messages
        </button>
      )}
      {empty && (emptyState ?? (
        <ChatWelcome compact slug={agentSlug} title={`Start a conversation${agentName ? ` with ${agentName}` : ""}`}>
          Ask a question, hand off work, or paste context. Replies stream in live.
        </ChatWelcome>
      ))}
      <TimelineRowsList
        rows={beforeLive}
        threadId={threadId}
        agentSlug={agentSlug}
        agentName={agentName}
        focusMessageId={focusMessageId}
        lastOwnerMessageId={lastOwnerMessageId}
        compact={compact}
        onEditMessage={onEditMessage}
        onFork={onFork}
        onJumpToCitation={onJumpToCitation}
        onDraftMessage={onDraftMessage}
      />
      {pending.map((id, index) => (
        <LiveRow
          key={id}
          id={id}
          threadId={threadId}
          slug={agentSlug}
          name={agentName}
          continued={index > 0 || streamingContinues}
          last={index === pending.length - 1}
          compact={compact}
          onGrow={followBottom}
          onDraftMessage={onDraftMessage}
        />
      ))}
      {waitingRows.length > 0 && (
        <div data-waiting-messages className="mt-3 flex min-w-0 flex-col gap-3">
          <TimelineRowsList
            rows={waitingRows}
            threadId={threadId}
            agentSlug={agentSlug}
            agentName={agentName}
            focusMessageId={focusMessageId}
            lastOwnerMessageId={lastOwnerMessageId}
            compact={compact}
            onEditMessage={onEditMessage}
            onFork={onFork}
            onJumpToCitation={onJumpToCitation}
            onDraftMessage={onDraftMessage}
          />
        </div>
      )}
      {tailRows.length > 0 && (
        <TimelineRowsList
          rows={tailRows}
          threadId={threadId}
          agentSlug={agentSlug}
          agentName={agentName}
          focusMessageId={focusMessageId}
          compact={compact}
          onFork={onFork}
          onJumpToCitation={onJumpToCitation}
          onDraftMessage={onDraftMessage}
        />
      )}
    </div>
  );

  const minimapVisible = showMinimap && minimapMessages.length >= MINIMAP_MIN_TURNS;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-transcript="chat">
      <div
        ref={scrollerRef}
        data-thread-transcript
        data-citation-viewport
        data-chat-size={size}
        onScroll={() => measure(false)}
        className={cx("selectable min-h-0 flex-1 overflow-y-auto", docked && "fade-top", minimapVisible && "sm:pr-6")}
      >
        <TranscriptResized.Provider value={measure}>{list}</TranscriptResized.Provider>
      </div>
      {minimapVisible && <TimelineMinimap messages={minimapMessages} scroller={scrollerRef} activeId={focusMessageId} />}
      {onQuote && <SelectionCiteToolbar scroller={scrollerRef} onQuote={onQuote} />}
      {!atBottom && (
        <button
          type="button"
          onClick={jumpToLatest}
          aria-label="Jump to latest message"
          className="absolute bottom-2 left-1/2 z-10 flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full border border-line-2 bg-raised pr-3.5 pl-3 text-xs font-medium text-fg shadow-pop transition-colors animate-rise-in hover:bg-hover"
        >
          <ArrowDown size={13} /> Jump to latest
        </button>
      )}
    </div>
  );
}
