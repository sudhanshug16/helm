import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { ThreadMessage } from "@helm/protocol";
import { parseMessageTabContext } from "../lib/browser";
import { citationSummaryText, parseMessageCitations } from "../lib/composer-quotes";
import { parsePointContext } from "../lib/point-context";
import { shortTime } from "../lib/presentation";
import { parseTalkToAgentContext } from "../lib/talk-context";
import { cx } from "./ui";

/** Minimum conversational turns required before showing the right-edge timeline minimap. */
export const MINIMAP_MIN_TURNS = 4;

/** Strip Helm context blocks, citations JSON, browser tab prefixes, and Markdown formatting noise for a clean excerpt. */
export function minimapExcerpt(message: Pick<ThreadMessage, "content" | "attachments">): string {
  const withoutPoint = parsePointContext(message.content).body;
  const withoutView = parseTalkToAgentContext(withoutPoint).body;
  const withoutTab = parseMessageTabContext(withoutView).body;
  const parsedCitations = parseMessageCitations(withoutTab);
  const rawBody = parsedCitations.body.trim()
    ? parsedCitations.body
    : citationSummaryText(parsedCitations.citations);
  const stripped = rawBody
    .replace(/<helm_(?:point|view)_context>[\s\S]*?<\/helm_(?:point|view)_context>/gi, " ")
    .replace(/<helm_citations>[\s\S]*?(?:<\/helm_citations>|$)/gi, " ")
    .replace(/\[Browser Tab #\d+[^\]]*\]/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/```[^\n]*/g, " ")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/[*`#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped) return stripped;
  if (message.attachments.length > 0) {
    return `${message.attachments.length} attachment${message.attachments.length === 1 ? "" : "s"}`;
  }
  return "";
}

/** Build a compact tooltip preview (`Turn N · first 60 chars`) for a minimap tick. */
export function minimapPreview(message: Pick<ThreadMessage, "content" | "attachments">, turnNumber: number): string {
  const cleaned = minimapExcerpt(message);
  const snippet = cleaned.length > 60 ? `${cleaned.slice(0, 60).trimEnd()}…` : cleaned;
  return `Turn ${turnNumber} · ${snippet}`;
}

function minimapAuthor(message: Pick<ThreadMessage, "authorType" | "authorName">): string {
  if (message.authorType === "owner") return "You";
  if (message.authorType === "team_member") return message.authorName?.trim() || "Teammate";
  if (message.authorType === "agent") return "Helm";
  return message.authorName?.trim() || "Helm";
}

interface HoveredTick {
  message: ThreadMessage;
  turnNumber: number;
  top: number;
}

const PREVIEW_CARD_ESTIMATED_HEIGHT = 72;

/**
 * Lightweight right-edge vertical scrub rail for long transcripts.
 * Each tick represents a conversational turn (owner vs agent width differentiation), highlights the
 * currently active/visible turn in `bg-info`, shows an instant floating preview card on hover/focus,
 * and smoothly scrolls `#${message.id}` into view on click.
 */
export function TimelineMinimap({ messages, scroller, activeId }: {
  messages: readonly ThreadMessage[];
  scroller: RefObject<HTMLDivElement | null>;
  activeId?: string;
}) {
  const fallbackId = activeId ?? messages.at(-1)?.id;
  const [visibleId, setVisibleId] = useState<string | undefined>(fallbackId);
  const [hovered, setHovered] = useState<HoveredTick | null>(null);
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (activeId && messages.some((m) => m.id === activeId)) {
      setVisibleId(activeId);
      return;
    }
    setVisibleId((current) => (current && messages.some((m) => m.id === current) ? current : messages.at(-1)?.id));
  }, [activeId, messages]);

  useEffect(() => {
    setHovered((current) => (current && messages.some((m) => m.id === current.message.id) ? current : null));
  }, [messages]);

  const computeVisible = useCallback(() => {
    const node = scroller.current;
    if (!node || !messages.length) return;
    const area = node.getBoundingClientRect();
    if (area.height <= 0) return;
    // Near the bottom of the transcript, always highlight the latest turn.
    if (node.scrollHeight - node.scrollTop - node.clientHeight < 24) {
      setVisibleId(messages.at(-1)?.id);
      return;
    }
    const threshold = area.top + area.height * 0.65;
    let found: string | undefined;
    for (const message of messages) {
      const el = document.getElementById(message.id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top <= threshold) found = message.id;
      else break;
    }
    if (found) setVisibleId(found);
  }, [messages, scroller]);

  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        computeVisible();
      });
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      node.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scroller, computeVisible]);

  if (messages.length < MINIMAP_MIN_TURNS) return null;

  const currentId = visibleId ?? messages.at(-1)?.id;

  const jump = (id: string) => {
    setVisibleId(id);
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const showHover = (message: ThreadMessage, turnNumber: number, target: HTMLButtonElement) => {
    const navRect = navRef.current?.getBoundingClientRect();
    const tickRect = target.getBoundingClientRect();
    let top = 0;
    if (navRect && navRect.height > 0) {
      const center = tickRect.top + tickRect.height / 2 - navRect.top;
      const maxTop = Math.max(0, navRect.height - PREVIEW_CARD_ESTIMATED_HEIGHT);
      top = Math.max(0, Math.min(center - PREVIEW_CARD_ESTIMATED_HEIGHT / 2, maxTop));
    }
    setHovered({ message, turnNumber, top });
  };

  const clearHover = () => setHovered(null);

  return <nav ref={navRef} aria-label="Conversation timeline" data-timeline-minimap
    onMouseLeave={clearHover}
    className="pointer-events-none absolute inset-y-4 right-1.5 z-10 hidden sm:flex flex-col items-end justify-center">
    {hovered && <div data-minimap-preview
      style={{ top: hovered.top }}
      className="pointer-events-none absolute right-7 z-20 w-[236px] rounded-xl border border-line-2 bg-raised px-3 py-2 shadow-pop animate-fade-in">
      <div className="mb-1 flex items-center justify-between gap-2 text-2xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-fg">{minimapAuthor(hovered.message)}</span>
          <span className="shrink-0 text-fg-3 tnum">Turn {hovered.turnNumber}</span>
        </div>
        <time className="shrink-0 text-fg-3 tnum" dateTime={hovered.message.createdAt}>{shortTime(hovered.message.createdAt)}</time>
      </div>
      <p className="line-clamp-2 text-xs leading-snug text-fg-2">
        {minimapExcerpt(hovered.message)}
      </p>
    </div>}
    <div onMouseLeave={clearHover} className="pointer-events-auto flex max-h-full flex-col items-end gap-0.5 overflow-y-auto py-1">
      {messages.map((message, index) => {
        const isOwner = message.authorType === "owner" || message.authorType === "team_member";
        const isActive = message.id === currentId;
        const turnNumber = index + 1;
        const preview = minimapPreview(message, turnNumber);
        return <button key={message.id} type="button"
          data-minimap-tick={message.id}
          data-minimap-role={isOwner ? "owner" : "agent"}
          data-minimap-active={isActive ? "true" : undefined}
          aria-label={preview}
          // Not under a drag that selects up to the edge.
          onMouseEnter={(e) => { if (!e.buttons) showHover(message, turnNumber, e.currentTarget); }}
          onFocus={(e) => showHover(message, turnNumber, e.currentTarget)}
          onBlur={clearHover}
          onClick={() => jump(message.id)}
          className="group/tick flex h-2.5 w-6 shrink-0 items-center justify-end pr-0.5">
          <span aria-hidden className={cx(
            "h-[2.5px] rounded-full transition-all duration-150",
            isOwner
              ? (isActive ? "w-3" : "w-2 group-hover/tick:w-3")
              : (isActive ? "w-4" : "w-3.5 group-hover/tick:w-4"),
            isActive ? "bg-info" : isOwner ? "bg-fg-3/50 group-hover/tick:bg-fg-2" : "bg-fg-3/30 group-hover/tick:bg-fg-2",
          )} />
        </button>;
      })}
    </div>
  </nav>;
}
