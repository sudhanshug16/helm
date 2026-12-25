import { useCallback, useEffect, useState, type RefObject } from "react";
import type { ThreadMessage } from "@helm/protocol";
import { cx } from "./ui";

/** Minimum conversational turns required before showing the right-edge timeline minimap. */
export const MINIMAP_MIN_TURNS = 4;

/** Build a compact tooltip preview (`Turn N · first 60 chars`) for a minimap tick. */
export function minimapPreview(message: Pick<ThreadMessage, "content" | "attachments">, turnNumber: number): string {
  const cleaned = message.content.replace(/\s+/g, " ").trim();
  const snippet = cleaned
    ? (cleaned.length > 60 ? `${cleaned.slice(0, 60).trimEnd()}…` : cleaned)
    : `${message.attachments.length} attachment${message.attachments.length === 1 ? "" : "s"}`;
  return `Turn ${turnNumber} · ${snippet}`;
}

/**
 * Lightweight right-edge vertical scrub rail for long transcripts.
 * Each tick represents a conversational turn (owner vs agent width differentiation), highlights the
 * currently active/visible turn in `bg-info`, and smoothly scrolls `#${message.id}` into view on click.
 */
export function TimelineMinimap({ messages, scroller, activeId }: {
  messages: readonly ThreadMessage[];
  scroller: RefObject<HTMLDivElement | null>;
  activeId?: string;
}) {
  const fallbackId = activeId ?? messages.at(-1)?.id;
  const [visibleId, setVisibleId] = useState<string | undefined>(fallbackId);

  useEffect(() => {
    if (activeId && messages.some((m) => m.id === activeId)) {
      setVisibleId(activeId);
      return;
    }
    setVisibleId((current) => (current && messages.some((m) => m.id === current) ? current : messages.at(-1)?.id));
  }, [activeId, messages]);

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

  return <nav aria-label="Conversation timeline" data-timeline-minimap
    className="pointer-events-none absolute inset-y-4 right-1.5 z-10 hidden sm:flex flex-col items-end justify-center">
    <div className="pointer-events-auto flex max-h-full flex-col items-end gap-0.5 overflow-y-auto py-1">
      {messages.map((message, index) => {
        const isOwner = message.authorType === "owner" || message.authorType === "team_member";
        const isActive = message.id === currentId;
        const preview = minimapPreview(message, index + 1);
        return <button key={message.id} type="button"
          data-minimap-tick={message.id}
          data-minimap-role={isOwner ? "owner" : "agent"}
          data-minimap-active={isActive ? "true" : undefined}
          title={preview}
          aria-label={preview}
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
