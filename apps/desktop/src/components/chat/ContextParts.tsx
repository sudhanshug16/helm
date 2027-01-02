import { useState, type ReactNode } from "react";
import { AppWindow, ArrowUpRight, Check, ChevronDown, ChevronRight, Copy, Crosshair, ExternalLink, Eye, Globe, Info, Terminal } from "lucide-react";
import { stripBidiControls, type EventTone, type MessagePart, type T3CodeWatch, type Thread, type ThreadId } from "@helm/protocol";
import { citationLabel, type MessageCitation } from "../../lib/composer-quotes";
import { urlHost } from "../../lib/browser";
import { useIsDeveloperMode } from "../../lib/dev-mode";
import { dateTime, shortTime } from "../../lib/presentation";
import { t3WatchPhase, t3WatchShortLabel, type T3WatchPhase } from "../../lib/t3-watches";
import { errorText, useHelmStore } from "../../store/useHelmStore";
import { openT3Link, t3WatchTitle } from "../T3Status";
import { cx, Dot, ExternalLink as LinkOut, Markdown, openInHelm, useCopy, validWebUrl } from "../ui";
import { useResized, useThreadRead } from "./shared";

export type ContextPart = Extract<MessagePart, { kind: "context" }>;
export type CitationPart = Extract<MessagePart, { kind: "citation" }>;
export type EventPart = Extract<MessagePart, { kind: "event" }>;

const actionButton = "inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-md px-1.5 text-2xs font-medium text-fg-3 transition-colors duration-100 hover:bg-hover hover:text-fg disabled:opacity-40";

/** Browser tab reference attached to an owner message, rendered as a compact pill that opens the page. */
export function TabRefChip({ part, className = "" }: { part: ContextPart; className?: string }) {
  const url = part.url ? validWebUrl(part.url) : undefined;
  const chip = cx("inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface px-2 text-2xs text-fg-2", className);
  const host = part.url ? urlHost(part.url) : "";
  const label = <>
    <Globe size={11} className="shrink-0 text-fg-3" />
    <span className="min-w-0 truncate font-medium">{part.label}</span>
    {host && <span className="max-w-[140px] shrink-0 truncate text-fg-3">{host}</span>}
  </>;
  return <span className="contents" data-tab-ref={part.tabId ?? ""}>{url
    ? <LinkOut url={url} title={url} className={cx(chip, "transition-colors hover:border-line-2 hover:text-fg")}>{label}</LinkOut>
    : <span className={chip}>{label}</span>}</span>;
}

/** Expandable chip for point, view, or app context attached to an owner message. */
export function ContextPartChip({ part, align = "end" }: { part: ContextPart; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  useResized(open);
  if (part.source === "tab") return <TabRefChip part={part} />;

  const isPoint = part.source === "point";
  const isApp = part.source === "app";
  const viewing = !isPoint || Boolean(part.viewing);
  const prefix = isApp ? "App" : viewing ? "Viewing" : "Pointed at";
  const tooltip = isApp
    ? "App element shared with Helm"
    : isPoint
      ? (part.viewing ? "What was on your screen (shared with Helm)" : "What you pointed at on screen (shared with Helm)")
      : "What you were looking at (shared with Helm)";

  const dataAttr = isPoint
    ? { "data-point-context": true }
    : isApp
      ? { "data-app-context": true }
      : { "data-view-context": true };

  return (
    <div
      className={cx("flex min-w-0 max-w-full flex-col", align === "end" ? "items-end" : "items-start")}
      data-citation-exclude
      {...dataAttr}
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        title={tooltip}
        className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface px-2 text-2xs text-fg-2 transition-colors hover:border-line-2 hover:text-fg"
      >
        {isPoint
          ? (part.viewing ? <AppWindow size={11} className="shrink-0 text-info" /> : <Crosshair size={11} className="shrink-0 text-info" />)
          : isApp
            ? <AppWindow size={11} className="shrink-0 text-info" />
            : <Eye size={11} className="shrink-0 text-fg-3" />}
        <span className="shrink-0 text-fg-3">{prefix}</span>
        <span className="min-w-0 truncate font-medium">{part.label || "your screen"}</span>
        {open ? <ChevronDown size={11} className="shrink-0 text-fg-3" /> : <ChevronRight size={11} className="shrink-0 text-fg-3" />}
      </button>
      {open && (
        <pre className={cx(
          "selectable mt-1.5 max-w-full rounded-md border border-line bg-field/40 px-2.5 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-fg-2",
          isPoint || isApp ? "max-h-[320px] overflow-auto" : "overflow-x-auto",
        )}>
          {part.detail}
        </pre>
      )}
    </div>
  );
}

const flatCitationText = (text: string) => text.replace(/\s+/g, " ");

export function citationPartToMessageCitation(part: CitationPart): MessageCitation {
  return {
    ...(part.id && { id: part.id }),
    text: part.quote,
    ...(part.author && { author: part.author }),
    ...(part.messageId && { messageId: part.messageId }),
    ...(part.comment && { comment: part.comment }),
    ...(part.anchor?.start !== undefined && { start: part.anchor.start }),
    ...(part.anchor?.end !== undefined && { end: part.anchor.end }),
    ...(part.anchor?.prefix !== undefined && { prefix: part.anchor.prefix }),
    ...(part.anchor?.suffix !== undefined && { suffix: part.anchor.suffix }),
  };
}

/**
 * Clickable quoted-passage card inside a sent owner message:
 * recessed context snippet with highlighted `<mark>` excerpt, optional comment underneath,
 * and click-to-jump-and-pulse back to the exact cited substring in the transcript.
 */
export function CitationResponseCard({
  part,
  onJump,
  leading,
  trailing,
}: {
  part: CitationPart;
  onJump?: (citation: MessageCitation) => void;
  leading: boolean;
  trailing: boolean;
}) {
  const citation = citationPartToMessageCitation(part);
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

const eventToneClass: Record<EventTone, string> = {
  ok: "text-ok",
  warn: "text-warn",
  bad: "text-bad",
  quiet: "text-fg-3",
};

/**
 * Quiet, collapsed-by-default event row (background chat report, T3 Code update, continuity notice).
 */
export function EventRow({
  id,
  event,
  createdAt,
  focused = false,
  defaultExpanded = false,
}: {
  id?: string;
  event: EventPart;
  createdAt: string;
  focused?: boolean;
  defaultExpanded?: boolean;
}) {
  const developerMode = useIsDeveloperMode();
  const [expanded, setExpanded] = useState(defaultExpanded);
  useResized(expanded);
  const { copied, copy } = useCopy();
  const isT3 = event.source === "t3";
  const isHandoff = event.source === "handoff";
  const handoffThreadId = isHandoff ? event.threadId : undefined;
  const hasHandoffThread = useHelmStore((s) => Boolean(handoffThreadId && s.threads.some((t) => t.id === handoffThreadId)));
  if (isT3 && !developerMode) return null;

  const hasDetail = Boolean(event.detail?.trim());
  const what = isHandoff ? "report" : isT3 ? "T3 Code details" : "details";
  const openLink = (url: string) => void openInHelm(url).catch((error) => useHelmStore.getState().notify(errorText(error)));
  const Icon = event.source === "continuity" || event.source === "system" ? Info : Terminal;

  return (
    <div
      id={id}
      data-message-role="system"
      data-chat-event={event.source}
      data-t3-code-event={expanded ? "expanded" : "collapsed"}
      className={cx("flex min-w-0 max-w-full flex-col", focused && "-mx-3 rounded-lg bg-info-soft px-3 py-2")}
    >
      <div
        role={hasDetail ? "button" : undefined}
        tabIndex={hasDetail ? 0 : undefined}
        aria-expanded={hasDetail ? expanded : undefined}
        onClick={hasDetail ? () => setExpanded((value) => !value) : undefined}
        onKeyDown={hasDetail ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setExpanded((value) => !value); } } : undefined}
        title={hasDetail ? (expanded ? `Hide ${what}` : `Show ${what}`) : event.summary}
        className={cx(
          "flex h-7 min-w-0 max-w-full items-center gap-2 self-start rounded-lg border bg-field/40 px-2.5 py-1.5 text-left text-xs text-fg-2 transition-colors",
          hasDetail && "cursor-pointer hover:border-line-2 hover:bg-hover hover:text-fg focus-visible:border-line-2",
          expanded ? "border-line-2" : "border-line",
        )}
      >
        <Icon size={11} strokeWidth={2} className={cx("shrink-0", eventToneClass[event.tone])} />
        <span className="min-w-0 truncate font-medium">{stripBidiControls(event.summary)}</span>
        {hasHandoffThread && handoffThreadId && (
          <button
            type="button"
            data-handoff-open={handoffThreadId}
            title="Open background chat"
            className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-fg-3 hover:text-fg hover:underline"
            onClick={(e) => { e.stopPropagation(); useHelmStore.getState().openThread(handoffThreadId); }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            Open <ArrowUpRight size={10} />
          </button>
        )}
        {event.url && (
          <a
            href={event.url}
            target="_blank"
            rel="noreferrer"
            data-t3-code-link
            title={event.url}
            className="inline-flex shrink-0 items-center gap-1 text-2xs text-fg-3 hover:text-fg hover:underline"
            onClick={(e) => { e.stopPropagation(); e.preventDefault(); openLink(event.url!); }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            Open in T3 <ExternalLink size={10} />
          </a>
        )}
        <time className="shrink-0 text-2xs text-fg-3 tnum" dateTime={createdAt} title={dateTime(createdAt)}>{shortTime(createdAt)}</time>
        {hasDetail && <ChevronRight size={12} className={cx("shrink-0 text-fg-3 transition-transform duration-150", expanded && "rotate-90")} />}
      </div>
      {expanded && event.detail && (
        <div data-t3-code-details className="relative mt-1.5 ml-3 max-h-96 min-w-0 max-w-full overflow-y-auto rounded-lg border border-line bg-field/40 px-3 py-2 text-xs animate-fade-in">
          <button
            type="button"
            className={cx(actionButton, "float-right -mt-0.5 -mr-1.5 ml-2", copied && "text-ok hover:text-ok")}
            aria-label={copied ? "Copied details" : "Copy details"}
            title="Copy details"
            onClick={() => copy(event.detail!)}
          >
            {copied ? <><Check size={12} strokeWidth={2.2} /><span>Copied</span></> : <Copy size={12} />}
          </button>
          <Markdown content={event.detail} className="markdown-chat" />
        </div>
      )}
    </div>
  );
}

/** Chronological transcript row for a settled child handoff chat without a separate report message. */
export function SettledHandoffRow({
  thread,
  projectName,
  failed,
  timestamp,
  renderTranscript,
}: {
  thread: Thread;
  projectName?: string;
  failed: boolean;
  timestamp: string;
  renderTranscript: (threadId: ThreadId) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  useResized(expanded);
  useThreadRead(expanded ? thread.id : undefined);
  const openThread = useHelmStore((s) => s.openThread);
  const label = `${projectName ? `${projectName} · ` : ""}${thread.title}`;
  return (
    <div data-settled-handoff={thread.id} data-message-role="system" className="flex min-w-0 max-w-full flex-col">
      <div className="flex min-w-0 max-w-full items-center gap-1.5 self-start">
        <div
          role="button"
          tabIndex={0}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setExpanded((v) => !v); } }}
          title={expanded ? "Hide background chat" : "View background chat"}
          className={cx(
            "flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-lg border bg-field/40 px-2.5 py-1.5 text-left text-xs text-fg-2 transition-colors",
            "hover:border-line-2 hover:bg-hover hover:text-fg focus-visible:border-line-2",
            expanded ? "border-line-2" : "border-line",
          )}
        >
          <Dot tone={failed ? "bad" : "ok"} />
          <span className="min-w-0 truncate font-medium">{label}</span>
          <span className={cx("shrink-0 text-2xs", failed ? "text-bad" : "text-fg-3")}>{failed ? "failed" : "done"}</span>
          <button
            type="button"
            data-handoff-open={thread.id}
            title="Open background chat"
            aria-label="Open background chat"
            className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-fg-3 hover:text-fg hover:underline"
            onClick={(e) => { e.stopPropagation(); openThread(thread.id); }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            Open <ArrowUpRight size={10} />
          </button>
          <time className="shrink-0 text-2xs text-fg-3 tnum" dateTime={timestamp} title={dateTime(timestamp)}>{shortTime(timestamp)}</time>
          <ChevronRight size={12} className={cx("shrink-0 text-fg-3 transition-transform duration-150", expanded && "rotate-90")} />
        </div>
      </div>
      {expanded && (
        <div className="mt-1.5 ml-3 flex h-[28vh] min-h-36 flex-col overflow-hidden rounded-lg border border-line bg-surface/80 animate-fade-in">
          {renderTranscript(thread.id)}
        </div>
      )}
    </div>
  );
}

const settledT3Tone = (phase: T3WatchPhase): EventTone =>
  phase === "completed" ? "ok" : phase === "failed" ? "bad" : phase === "timed_out" ? "warn" : "quiet";

/** Chronological transcript row for a settled T3 Code thread without a separate watcher message in the loaded slice. */
export function SettledT3Row({ watch, timestamp }: { watch: T3CodeWatch; timestamp: string }) {
  const phase = t3WatchPhase(watch);
  const tone = settledT3Tone(phase);
  const status = t3WatchShortLabel(watch);
  return (
    <div data-settled-t3-watch={watch.id} data-message-role="system" className="flex min-w-0 max-w-full flex-col">
      <div
        title={t3WatchTitle(watch)}
        className="flex h-7 min-w-0 max-w-full items-center gap-2 self-start rounded-lg border border-line bg-field/40 px-2.5 py-1.5 text-left text-xs text-fg-2"
      >
        <Terminal size={11} strokeWidth={2} className={cx("shrink-0", eventToneClass[tone])} />
        <span className="min-w-0 truncate font-medium">{watch.title ?? status}</span>
        {watch.title && <span className="shrink-0 text-2xs text-fg-3">{status}</span>}
        {watch.link && (
          <button
            type="button"
            data-t3-code-link
            title="Open in T3 Code"
            className="inline-flex shrink-0 items-center gap-1 text-2xs text-fg-3 hover:text-fg hover:underline"
            onClick={() => openT3Link(watch.link!)}
          >
            Open in T3 <ExternalLink size={10} />
          </button>
        )}
        <time className="shrink-0 text-2xs text-fg-3 tnum" dateTime={timestamp} title={dateTime(timestamp)}>{shortTime(timestamp)}</time>
      </div>
    </div>
  );
}
