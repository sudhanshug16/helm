import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import { LoaderCircle, Mic, Pencil, Quote, Square, X } from "lucide-react";
import {
  CITATION_MAX_COMMENT_LENGTH,
  citationCommentChanged,
  citationLabel,
  resolveCitationCommentDismissal,
  type ComposerQuote,
  type MessageCitation,
} from "../lib/composer-quotes";
import {
  findCitationSourceAnchor,
  observeCitationCommentHighlight,
  resolveCommentAnchorRect,
  type CitationSourceAnchor,
} from "../lib/citation-highlight";
import { getDictationState, subscribeDictationState, toggleDictation } from "../lib/dictation-recorder";
import { isMac } from "../lib/presentation";

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export interface ActiveCitationEdit {
  quoteId: string;
  /** True when opened straight from clicking `Cite`: cancelling removes the brand-new citation. */
  isNew: boolean;
  /** Source passage anchor captured at `Cite` time (keeps the editor right beside the cited text). */
  sourceAnchor?: CitationSourceAnchor;
}

export interface ComposerQuotesProps {
  items: readonly ComposerQuote[];
  disabled?: boolean;
  /** Controlled active floating comment editor (e.g. opened immediately when clicking `Cite`). */
  activeEdit?: ActiveCitationEdit | null;
  onActiveEditChange?: (next: ActiveCitationEdit | null) => void;
  onRemove: (id: string) => void;
  onUpdateComment: (id: string, comment: string) => void;
  /** Commit the edited comment and immediately send the composer message (`Send ⌘↵`). */
  onSaveAndSend?: (id: string, comment: string) => void;
  onJumpToCitation?: (citation: MessageCitation) => void;
  onRestoreFocus?: () => void;
}

interface CitationCommentEditorHandle {
  confirmDiscard: () => boolean;
  getDraft: () => string;
}

const POPOVER_MARGIN = 8;
const POPOVER_GAP = 6;

/** Measure Save button's center relative to popup's bottom-right corner (T3 Code click-alignment). */
function saveOffset(popup: HTMLElement | null): { x: number; y: number } | null {
  const save = popup?.querySelector<HTMLElement>("[data-citation-save]");
  if (!popup || !save) return null;
  const button = save.getBoundingClientRect();
  const bounds = popup.getBoundingClientRect();
  if (!bounds.width && !bounds.height) return null;
  return {
    x: bounds.right - button.left - button.width / 2,
    y: bounds.bottom - button.top - button.height / 2,
  };
}

function CitationCommentEditor({
  citation,
  inputRef,
  editorRef,
  disabled,
  canSend,
  onDraftChange,
  onSubmit,
  onSubmitAndSend,
  onCancel,
}: {
  citation: ComposerQuote;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  editorRef: Ref<CitationCommentEditorHandle>;
  disabled: boolean;
  canSend: boolean;
  onDraftChange: (comment: string) => void;
  onSubmit: (comment: string) => void;
  onSubmitAndSend?: (comment: string) => void;
  onCancel: () => void;
}) {
  const [comment, setComment] = useState(citation.comment ?? "");
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [dictatingHere, setDictatingHere] = useState(false);
  const [dictationPhase, setDictationPhase] = useState(() => getDictationState().phase);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const commentRef = useRef(comment);
  commentRef.current = comment;

  useEffect(() => subscribeDictationState((next) => {
    setDictationPhase(next.phase);
    if (next.phase === "idle" || next.phase === "done" || next.phase === "error") setDictatingHere(false);
  }), []);

  // Auto-grow the textarea up to 160px.
  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.style.height = "auto";
    if (node.scrollHeight > 0) {
      node.style.height = `${Math.min(Math.max(node.scrollHeight, 56), 160)}px`;
    }
  }, [comment, inputRef]);

  const updateComment = (next: string) => {
    commentRef.current = next;
    setComment(next);
    onDraftChange(next);
  };

  const confirmDiscard = useCallback(() => {
    if (!citationCommentChanged(commentRef.current, citation.comment)) return false;
    setConfirmingDiscard(true);
    requestAnimationFrame(() => keepEditingRef.current?.focus({ preventScroll: true }));
    return true;
  }, [citation.comment]);

  const discard = () => {
    setConfirmingDiscard(false);
    onCancel();
  };

  const cancel = () => {
    if (!confirmDiscard()) discard();
  };

  const keepEditing = () => {
    setConfirmingDiscard(false);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  useImperativeHandle(editorRef, () => ({
    confirmDiscard,
    getDraft: () => commentRef.current,
  }), [confirmDiscard]);

  const commentTooLong = comment.length > CITATION_MAX_COMMENT_LENGTH;
  const listeningHere = dictatingHere && dictationPhase === "listening";
  const transcribingHere = dictatingHere && (dictationPhase === "transcribing" || dictationPhase === "polishing");
  const submitDisabled = disabled || commentTooLong || transcribingHere;
  const showSend = canSend && Boolean(onSubmitAndSend) && !commentTooLong;
  const saveShortcut = "↵";
  const sendShortcut = isMac ? "⌘↵" : "Ctrl+↵";

  const submit = () => {
    if (submitDisabled) return;
    onSubmit(commentRef.current);
  };

  const submitAndSend = () => {
    if (submitDisabled) return;
    (onSubmitAndSend ?? onSubmit)(commentRef.current);
  };

  const onMicClick = () => {
    if (disabled || transcribingHere) return;
    const starting = dictationPhase !== "listening";
    if (starting) setDictatingHere(true);
    void toggleDictation({
      appName: "Helm",
      onText: (text) => {
        const current = commentRef.current;
        const merged = current.trim() ? `${current.trimEnd()} ${text}` : text;
        updateComment(merged);
        requestAnimationFrame(() => {
          const node = inputRef.current;
          if (!node) return;
          node.focus({ preventScroll: true });
          node.setSelectionRange(node.value.length, node.value.length);
        });
      },
    });
  };

  return (
    <div
      data-citation-comment-editor="true"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (confirmingDiscard) keepEditing();
          else if (listeningHere) onMicClick();
          else cancel();
        }
      }}
    >
      <textarea
        ref={inputRef}
        aria-label="Comment on selected text"
        aria-description="Enter to save the citation comment; Command/Ctrl+Enter to save and send; Shift+Enter for a new line."
        aria-invalid={commentTooLong || undefined}
        placeholder="Add an optional comment..."
        rows={2}
        disabled={disabled}
        value={comment}
        onChange={(event) => {
          if (confirmingDiscard) setConfirmingDiscard(false);
          updateComment(event.currentTarget.value);
        }}
        onPointerDown={() => {
          if (confirmingDiscard) setConfirmingDiscard(false);
        }}
        onFocus={() => {
          if (confirmingDiscard) keepEditingRef.current?.focus({ preventScroll: true });
        }}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.altKey &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            if (event.metaKey || event.ctrlKey) {
              submitAndSend();
            } else {
              submit();
            }
          }
        }}
        className="block max-h-40 min-h-[56px] w-full resize-none bg-transparent px-1 py-1 text-sm leading-5 text-fg outline-none placeholder:text-fg-3"
      />
      {commentTooLong && (
        <p role="status" className="px-1 pt-1 text-2xs text-bad">
          Comments can contain up to {CITATION_MAX_COMMENT_LENGTH.toLocaleString()} characters.
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {confirmingDiscard ? (
          <>
            <p role="status" className="mr-auto pl-1 text-xs text-fg-3">
              Discard your comment?
            </p>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-citation-discard
                onClick={discard}
                className="btn btn-danger h-6 px-2 text-2xs"
              >
                Discard
              </button>
              <button
                ref={keepEditingRef}
                type="button"
                data-citation-keep-editing
                onClick={keepEditing}
                className="btn btn-primary h-6 px-2 text-2xs"
              >
                Keep editing
              </button>
            </div>
          </>
        ) : (
          <>
            <button
              type="button"
              aria-label={listeningHere ? "Stop dictation" : "Dictate comment"}
              aria-pressed={listeningHere}
              title={listeningHere ? "Stop dictating" : "Dictate comment"}
              disabled={disabled || transcribingHere}
              tabIndex={-1}
              onPointerDown={(event) => event.preventDefault()}
              onClick={onMicClick}
              className={cx(
                "icon-btn mr-auto size-6 rounded-md",
                listeningHere && "bg-bad-soft text-bad hover:bg-bad-soft hover:text-bad",
              )}
            >
              {transcribingHere ? (
                <LoaderCircle size={12} className="animate-spin" />
              ) : listeningHere ? (
                <Square size={9} className="fill-current" />
              ) : (
                <Mic size={13} />
              )}
            </button>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-citation-cancel
                tabIndex={-1}
                onPointerDown={(event) => event.preventDefault()}
                onClick={cancel}
                className="btn btn-ghost h-6 px-2 text-2xs text-fg-3 hover:text-fg"
              >
                Cancel
              </button>
              <button
                type="button"
                data-citation-save=""
                disabled={submitDisabled}
                title={commentTooLong ? "Shorten comment" : `Save to composer (${saveShortcut})`}
                onPointerDown={(event) => event.preventDefault()}
                onClick={submit}
                className="btn btn-primary h-6 gap-1 px-2.5 text-2xs"
              >
                {commentTooLong ? (
                  "Shorten comment"
                ) : (
                  <>
                    <span>Save</span>
                    <span aria-hidden="true" className="opacity-70">{saveShortcut}</span>
                  </>
                )}
              </button>
              {showSend && (
                <button
                  type="button"
                  data-citation-send
                  disabled={submitDisabled}
                  title={`Save and send (${sendShortcut})`}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={submitAndSend}
                  className="btn h-6 gap-1 px-2 text-2xs"
                >
                  <span>Send</span>
                  <span aria-hidden="true" className="text-fg-3">{sendShortcut}</span>
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function FloatingCitationCommentPopover({
  item,
  isNew,
  sourceAnchor,
  chipElement,
  disabled,
  canSend,
  onSave,
  onSaveAndSend,
  onCancel,
  onClose,
}: {
  item: ComposerQuote;
  isNew: boolean;
  sourceAnchor?: CitationSourceAnchor;
  chipElement?: HTMLElement | null;
  disabled: boolean;
  canSend: boolean;
  onSave: (comment: string) => void;
  onSaveAndSend?: (comment: string) => void;
  onCancel: () => void;
  onClose: (restoreFocus: boolean) => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<CitationCommentEditorHandle>(null);
  const draftRef = useRef<string | null>(null);
  const [unavailableAnchor, setUnavailableAnchor] = useState<CitationSourceAnchor | null>(null);
  const activeSourceAnchor = sourceAnchor === unavailableAnchor ? undefined : sourceAnchor;

  // Focus textarea on mount with caret at the end, without scrolling the transcript.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
    input.scrollTop = input.scrollHeight;
  }, [item.id]);

  // Keep the cited passage highlighted in the transcript while commenting, and fall back to chip if source disappears or scrolls out of view.
  useEffect(() => {
    if (sourceAnchor && sourceAnchor === unavailableAnchor) return;
    const scope = chipElement?.closest("[data-chat-pane]") ?? document;
    const anchor = sourceAnchor ?? findCitationSourceAnchor(scope, item);
    if (!anchor) return;
    const stopHighlight = observeCitationCommentHighlight({
      anchor,
      citation: item,
      onUnavailable: () => {
        if (sourceAnchor) setUnavailableAnchor(sourceAnchor);
      },
    });
    if (!sourceAnchor) return stopHighlight;
    const { viewport } = sourceAnchor;
    const checkInView = () => {
      const bounds = viewport.getBoundingClientRect();
      if (bounds.width === 0 && bounds.height === 0) return; // Headless test DOM without layout.
      const rect = resolveCommentAnchorRect(sourceAnchor);
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) {
        setUnavailableAnchor(sourceAnchor);
      }
    };
    checkInView();
    viewport.addEventListener("scroll", checkInView, { capture: true, passive: true });
    return () => {
      viewport.removeEventListener("scroll", checkInView, { capture: true });
      stopHighlight();
    };
  }, [item, sourceAnchor, unavailableAnchor, chipElement]);

  // Position the portal popover: aligned so Save lands near the Cite click point when source-anchored, else above the chip.
  const position = useCallback(() => {
    const popup = popupRef.current;
    if (!popup) return;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const width = popup.offsetWidth || 340;
    const height = popup.offsetHeight || 112;
    const clampX = (x: number) => Math.max(POPOVER_MARGIN, Math.min(x, vw - POPOVER_MARGIN - width));
    const clampY = (y: number) => Math.max(POPOVER_MARGIN, Math.min(y, vh - POPOVER_MARGIN - height));

    if (activeSourceAnchor) {
      const anchor = resolveCommentAnchorRect(activeSourceAnchor);
      if (activeSourceAnchor.clickedAt) {
        const offset = saveOffset(popup);
        if (offset) {
          const desiredRight = anchor.right + offset.x;
          const desiredLeft = desiredRight - width;
          const fitsHorizontally = desiredRight <= vw - POPOVER_MARGIN && desiredLeft >= POPOVER_MARGIN;
          const desiredTop = fitsHorizontally ? anchor.top + offset.y - height : anchor.top - 4 - height;
          if (desiredTop >= POPOVER_MARGIN && desiredTop + height <= vh - POPOVER_MARGIN) {
            popup.style.left = `${clampX(desiredLeft)}px`;
            popup.style.top = `${desiredTop}px`;
            return;
          }
        }
        const above = anchor.top - 4 - height;
        const below = anchor.bottom + 4;
        popup.style.left = `${clampX(anchor.right - width)}px`;
        popup.style.top = `${clampY(above >= POPOVER_MARGIN ? above : below)}px`;
        return;
      }
      // Keyboard / non-click source anchor: sit neatly below the cited line (or above if near bottom).
      const below = anchor.bottom + POPOVER_GAP;
      const above = anchor.top - POPOVER_GAP - height;
      popup.style.left = `${clampX(anchor.right - width)}px`;
      popup.style.top = `${clampY(below + height <= vh - POPOVER_MARGIN ? below : above)}px`;
      return;
    }

    if (chipElement) {
      const rect = chipElement.getBoundingClientRect();
      const above = rect.top - POPOVER_GAP - height;
      const below = rect.bottom + POPOVER_GAP;
      popup.style.left = `${clampX(rect.left)}px`;
      popup.style.top = `${clampY(above >= POPOVER_MARGIN ? above : below)}px`;
      return;
    }

    popup.style.left = `${clampX((vw - width) / 2)}px`;
    popup.style.top = `${clampY(vh - height - 96)}px`;
  }, [activeSourceAnchor, chipElement]);

  useLayoutEffect(() => {
    position();
  });

  useEffect(() => {
    const viewport = activeSourceAnchor?.viewport;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        position();
      });
    };
    viewport?.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      viewport?.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [activeSourceAnchor, position]);

  // Outside click auto-commits dirty comment (T3 Code dismissal semantics), never silently losing notes.
  useEffect(() => {
    let settled = false;
    const settleOutside = (target: EventTarget | null) => {
      if (settled) return;
      if (target instanceof Node && popupRef.current?.contains(target)) return;
      const dismissal = resolveCitationCommentDismissal({
        reason: "outside-press",
        draft: draftRef.current,
        savedComment: item.comment,
      });
      if (dismissal.kind === "keep-open") return;
      if (target instanceof Element && target.closest(`[data-composer-quote="${item.id}"] [data-citation-comment-trigger]`)) {
        if (dismissal.kind === "commit") onSave(dismissal.comment);
        return;
      }
      settled = true;
      if (dismissal.kind === "commit") onSave(dismissal.comment);
      onClose(false);
    };
    const onPointerDown = (event: PointerEvent) => settleOutside(event.target);
    const onMouseDown = (event: MouseEvent) => settleOutside(event.target);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      // If focus is inside the editor, the editor's own keydown handler handles Escape.
      if (event.target instanceof Node && popupRef.current?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      if (editorRef.current?.confirmDiscard()) return;
      onCancel();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [item.id, item.comment, onSave, onCancel, onClose]);

  const popover = (
    <div
      ref={popupRef}
      role="dialog"
      aria-label="Edit citation comment"
      data-quote-comment-popover={item.id}
      data-citation-comment-popover={item.id}
      data-citation-anchor={activeSourceAnchor ? "source" : "chip"}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      className="fixed z-50 w-[min(350px,calc(100vw-16px))] rounded-xl border border-line-2 bg-raised p-2.5 text-fg shadow-pop animate-pop-in"
    >
      <CitationCommentEditor
        key={item.id}
        citation={item}
        inputRef={inputRef}
        editorRef={editorRef}
        disabled={disabled}
        canSend={canSend}
        onDraftChange={(next) => { draftRef.current = next; }}
        onSubmit={(comment) => {
          onSave(comment);
          onClose(!isNew && !activeSourceAnchor);
        }}
        onSubmitAndSend={onSaveAndSend ? (comment) => {
          onSaveAndSend(comment);
          onClose(false);
        } : undefined}
        onCancel={onCancel}
      />
    </div>
  );

  return typeof document === "undefined" ? null : createPortal(popover, document.body);
}

/**
 * T3 Code-style composer citation chips:
 * - Compact `[ ❝ label  ✎  × ]` chip strip above the composer input
 * - Clicking the label jumps to the cited message and pulses the exact quoted substring
 * - Clicking the pencil opens the floating comment editor (anchored to the source if visible, else above the chip)
 * - Clicking `Cite` in the transcript immediately opens the floating comment editor right beside the cited passage
 */
export function ComposerQuotes({
  items,
  disabled = false,
  activeEdit,
  onActiveEditChange,
  onRemove,
  onUpdateComment,
  onSaveAndSend,
  onJumpToCitation,
  onRestoreFocus,
}: ComposerQuotesProps) {
  const [localEdit, setLocalEdit] = useState<ActiveCitationEdit | null>(null);
  const controlled = onActiveEditChange !== undefined;
  const edit = controlled ? (activeEdit ?? null) : localEdit;
  const setEdit = controlled ? onActiveEditChange : setLocalEdit;
  const chipRefs = useRef(new Map<string, HTMLLIElement>());

  const activeItem = edit ? items.find((item) => item.id === edit.quoteId) : undefined;

  useEffect(() => {
    if (edit && !activeItem) setEdit(null);
  }, [edit, activeItem, setEdit]);

  const closeEditor = useCallback((restoreFocus: boolean) => {
    setEdit(null);
    if (restoreFocus) onRestoreFocus?.();
  }, [setEdit, onRestoreFocus]);

  const cancelEditor = useCallback(() => {
    if (edit?.isNew && activeItem) {
      onRemove(activeItem.id);
    }
    setEdit(null);
    if (!edit?.sourceAnchor) onRestoreFocus?.();
  }, [edit, activeItem, onRemove, setEdit, onRestoreFocus]);

  const openEditorForChip = (item: ComposerQuote) => {
    if (edit?.quoteId === item.id) {
      setEdit(null);
      return;
    }
    // If the cited message is currently visible on screen, anchor the editor beside it; else above the chip.
    const chipEl = chipRefs.current.get(item.id);
    const scope = chipEl?.closest("[data-chat-pane]") ?? document;
    const found = findCitationSourceAnchor(scope, item);
    let sourceAnchor: CitationSourceAnchor | undefined;
    if (found) {
      const vpBounds = found.viewport.getBoundingClientRect();
      if (vpBounds.width > 0 && vpBounds.height > 0) {
        const rect = resolveCommentAnchorRect(found);
        if (rect.bottom > vpBounds.top && rect.top < vpBounds.bottom) {
          sourceAnchor = found;
        }
      }
    }
    setEdit({ quoteId: item.id, isNew: false, sourceAnchor });
  };

  if (!items.length) return null;

  return (
    <div className="relative px-3 pt-2.5 pb-1">
      {activeItem && edit && (
        <FloatingCitationCommentPopover
          key={activeItem.id}
          item={activeItem}
          isNew={edit.isNew}
          sourceAnchor={edit.sourceAnchor}
          chipElement={chipRefs.current.get(activeItem.id)}
          disabled={disabled}
          canSend={Boolean(onSaveAndSend)}
          onSave={(comment) => onUpdateComment(activeItem.id, comment)}
          onSaveAndSend={onSaveAndSend ? (comment) => onSaveAndSend(activeItem.id, comment) : undefined}
          onCancel={cancelEditor}
          onClose={closeEditor}
        />
      )}
      <ul aria-label="Quotes" className="flex max-h-[120px] flex-wrap items-center gap-1.5 overflow-y-auto">
        {items.map((item) => {
          const isOpen = edit?.quoteId === item.id;
          const hasComment = !!item.comment?.trim();
          const label = citationLabel(item);
          const tooltip = hasComment ? `${item.text}\nComment: ${item.comment}` : item.text;
          const canJump = Boolean(item.messageId && onJumpToCitation);
          return (
            <li
              key={item.id}
              ref={(node) => {
                if (node) chipRefs.current.set(item.id, node);
                else chipRefs.current.delete(item.id);
              }}
              data-composer-quote={item.id}
              data-citation-chip="true"
              data-has-comment={hasComment ? "true" : undefined}
              data-active={isOpen || undefined}
              className={cx(
                "inline-flex max-w-full min-w-0 items-center gap-0.5 rounded-lg border bg-field/80 py-0.5 pr-1 pl-2 text-xs transition-colors animate-fade-in",
                isOpen
                  ? "border-info/60 bg-info-soft/40 text-fg"
                  : hasComment
                    ? "border-info/35 text-fg-2 hover:border-info/55 hover:bg-hover/70"
                    : "border-line text-fg-2 hover:border-line-2 hover:bg-hover/70",
              )}
            >
              <button
                type="button"
                data-citation-chip-jump
                disabled={disabled}
                aria-label={`View cited text: ${label}`}
                title={canJump ? `${tooltip}\n\nClick to jump to source` : tooltip}
                onClick={() => {
                  if (canJump) onJumpToCitation?.(item);
                  else openEditorForChip(item);
                }}
                className="inline-flex min-w-0 items-center gap-1.5 py-0.5 pr-0.5 text-left outline-none hover:text-fg"
              >
                <Quote size={11} aria-hidden className={cx("shrink-0", hasComment ? "text-info" : "text-fg-3")} />
                <span className="min-w-0 max-w-[200px] truncate">{label}</span>
              </button>
              <button
                type="button"
                data-citation-comment-trigger="true"
                disabled={disabled}
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                aria-label={hasComment ? "Edit citation comment" : "Add comment to citation"}
                title={hasComment ? "Edit comment" : "Add comment"}
                onClick={(event) => {
                  event.stopPropagation();
                  openEditorForChip(item);
                }}
                className={cx(
                  "grid size-[18px] shrink-0 place-items-center rounded text-fg-3 transition-colors hover:bg-hover hover:text-fg disabled:opacity-35",
                  (isOpen || hasComment) && "text-info",
                )}
              >
                <Pencil size={10} aria-hidden />
              </button>
              <button
                type="button"
                aria-label="Remove quote"
                title="Remove quote"
                disabled={disabled}
                onClick={(event) => {
                  event.stopPropagation();
                  if (edit?.quoteId === item.id) setEdit(null);
                  onRemove(item.id);
                }}
                className="grid size-[18px] shrink-0 place-items-center rounded-full text-fg-3 transition-colors hover:bg-hover hover:text-fg disabled:opacity-35"
              >
                <X size={11} aria-hidden />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
