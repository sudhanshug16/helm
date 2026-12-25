import { useEffect, useRef, useState } from "react";
import { MessageSquareText, X } from "lucide-react";
import type { ComposerQuote } from "../lib/composer-quotes";

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export interface ComposerQuotesProps {
  items: readonly ComposerQuote[];
  disabled?: boolean;
  onRemove: (id: string) => void;
  onUpdateComment: (id: string, comment: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  onInsertReference?: (index: number) => void;
  onClosePopover?: () => void;
}

function CitationCommentPopover({
  item,
  index,
  total,
  disabled,
  onSave,
  onRemove,
  onJumpToMessage,
  onInsertReference,
  onClose,
}: {
  item: ComposerQuote;
  index: number;
  total: number;
  disabled: boolean;
  onSave: (comment: string) => void;
  onRemove: () => void;
  onJumpToMessage?: (messageId: string) => void;
  onInsertReference?: (index: number) => void;
  onClose: () => void;
}) {
  const [note, setNote] = useState(item.comment ?? "");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setNote(item.comment ?? "");
  }, [item.id, item.comment]);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [item.id]);

  const save = () => {
    onSave(note);
    onClose();
  };

  return (
    <div
      data-quote-comment-popover={item.id}
      role="dialog"
      aria-label={`Quote ${index + 1} note`}
      className="absolute bottom-full left-3 z-30 mb-1.5 w-[min(360px,calc(100%-24px))] rounded-xl border border-line-2 bg-raised p-3 shadow-pop animate-pop-in"
    >
      <div className="flex items-center gap-2">
        <span className="grid size-[18px] shrink-0 place-items-center rounded bg-info-soft text-2xs font-semibold text-info tnum">
          {index + 1}
        </span>
        {item.author && <span className="truncate text-xs font-medium text-fg">{item.author}</span>}
        <span className="shrink-0 text-2xs text-fg-3 tnum">
          {index + 1} of {total} quotes
        </span>
        {item.messageId && onJumpToMessage && (
          <button
            type="button"
            data-quote-jump
            disabled={disabled}
            onClick={() => {
              onJumpToMessage(item.messageId!);
              onClose();
            }}
            className="ml-auto inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-info transition-colors hover:bg-info-soft disabled:opacity-45"
          >
            Jump to source ↑
          </button>
        )}
      </div>

      <blockquote className="mt-2 max-h-[88px] overflow-y-auto rounded-r-md border-l-2 border-info/70 bg-field py-1.5 pr-2.5 pl-2.5 text-xs whitespace-pre-line text-fg-2">
        {item.text.trim()}
      </blockquote>

      <input
        ref={inputRef}
        type="text"
        aria-label="Note for quote"
        placeholder="Add a note for this quote…"
        value={note}
        disabled={disabled}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            save();
          }
        }}
        className="field mt-2 h-8 text-xs"
      />

      <div className="mt-2.5 flex items-center gap-1.5">
        {onInsertReference && (
          <button
            type="button"
            data-quote-insert-ref
            disabled={disabled}
            onClick={() => {
              onInsertReference(index + 1);
              onClose();
            }}
            className="btn h-6 px-2 text-2xs"
          >
            Insert [{index + 1}]
          </button>
        )}
        <button
          type="button"
          data-quote-remove
          disabled={disabled}
          onClick={() => {
            onRemove();
            onClose();
          }}
          className="btn btn-ghost btn-danger h-6 px-2 text-2xs"
        >
          Remove
        </button>
        <button
          type="button"
          data-quote-save
          disabled={disabled}
          onClick={save}
          className="btn btn-primary ml-auto h-6 px-2.5 text-2xs"
        >
          Save
        </button>
      </div>
    </div>
  );
}

/**
 * Compact wrapping strip of numbered citation chips above the composer input.
 * Clicking a chip opens an anchored popover to annotate, insert `[i]`, jump to source, or remove.
 */
export function ComposerQuotes({
  items,
  disabled = false,
  onRemove,
  onUpdateComment,
  onJumpToMessage,
  onInsertReference,
  onClosePopover,
}: ComposerQuotesProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());

  const activeIndex = openId ? items.findIndex((item) => item.id === openId) : -1;
  const activeItem = activeIndex >= 0 ? items[activeIndex] : undefined;

  useEffect(() => {
    if (openId && activeIndex === -1) setOpenId(null);
  }, [openId, activeIndex]);

  useEffect(() => {
    if (!openId) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpenId(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [openId]);

  if (!items.length) return null;

  const closeAndRestoreFocus = (id?: string) => {
    setOpenId(null);
    if (onClosePopover) {
      onClosePopover();
    } else if (id) {
      chipRefs.current.get(id)?.focus({ preventScroll: true });
    }
  };

  return (
    <div ref={rootRef} className="relative px-3 pt-2.5 pb-1">
      {activeItem && (
        <CitationCommentPopover
          item={activeItem}
          index={activeIndex}
          total={items.length}
          disabled={disabled}
          onSave={(comment) => onUpdateComment(activeItem.id, comment)}
          onRemove={() => onRemove(activeItem.id)}
          onJumpToMessage={onJumpToMessage}
          onInsertReference={onInsertReference}
          onClose={() => closeAndRestoreFocus(activeItem.id)}
        />
      )}
      <ul aria-label="Quotes" className="flex max-h-[120px] flex-wrap items-center gap-1.5 overflow-y-auto">
        {items.map((item, idx) => {
          const isOpen = openId === item.id;
          const hasComment = !!item.comment?.trim();
          const snippet = item.text.replace(/\s+/g, " ").trim();
          return (
            <li
              key={item.id}
              data-composer-quote={item.id}
              data-has-comment={hasComment ? "true" : undefined}
              data-active={isOpen || undefined}
              className={cx(
                "inline-flex max-w-full min-w-0 items-center gap-1 rounded-lg border bg-field/80 py-0.5 pr-1 pl-1.5 transition-colors animate-fade-in",
                isOpen
                  ? "border-info/60 bg-info-soft/40"
                  : hasComment
                    ? "border-info/35 hover:border-info/55 hover:bg-hover/70"
                    : "border-line hover:border-line-2 hover:bg-hover/70",
              )}
            >
              <button
                ref={(node) => {
                  if (node) chipRefs.current.set(item.id, node);
                  else chipRefs.current.delete(item.id);
                }}
                type="button"
                disabled={disabled}
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                title={hasComment ? `${item.text}\nNote: ${item.comment}` : item.text}
                onClick={() => setOpenId((prev) => (prev === item.id ? null : item.id))}
                className="flex min-w-0 items-center gap-1.5 text-left outline-none"
              >
                <span
                  data-quote-index
                  className="grid size-4 shrink-0 place-items-center rounded bg-info-soft text-[10px] font-semibold text-info tnum"
                >
                  {idx + 1}
                </span>
                {item.author && <span className="shrink-0 text-2xs font-medium text-fg-3">{item.author}</span>}
                <span className="min-w-0 max-w-[180px] truncate text-xs text-fg-2">{snippet}</span>
                {hasComment && (
                  <MessageSquareText
                    size={11}
                    aria-hidden
                    data-quote-note-indicator
                    className="shrink-0 text-info"
                  />
                )}
              </button>
              <button
                type="button"
                aria-label="Remove quote"
                title="Remove quote"
                disabled={disabled}
                onClick={(e) => {
                  e.stopPropagation();
                  if (openId === item.id) setOpenId(null);
                  onRemove(item.id);
                }}
                className="grid size-[18px] shrink-0 place-items-center rounded-full text-fg-3 transition-colors hover:bg-hover hover:text-fg disabled:opacity-35"
              >
                <X size={11} />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
