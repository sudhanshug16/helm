import { useEffect, useRef, useState } from "react";
import { ArrowUp, Check, ChevronDown, ListPlus, LoaderCircle } from "lucide-react";

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export interface ComposerSendSplitProps {
  followup: boolean;
  onChangeFollowup: (followup: boolean) => void;
  ready: boolean;
  busy: boolean;
  uploading?: boolean;
  followupShortcut: string;
  /** What steering leaves alone, e.g. "the 3 running commands go on". */
  note?: string;
  onCloseMenu?: () => void;
}

/**
 * Split primary CTA shown while Helm has an active run: `[ Steer | ▾ ]` or `[ Queue | ▾ ]`.
 * Clicking the chevron switches between steering at the next step and queueing after the current run.
 */
export function ComposerSendSplit({
  followup,
  onChangeFollowup,
  ready,
  busy,
  uploading = false,
  followupShortcut,
  note,
  onCloseMenu,
}: ComposerSendSplitProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        onCloseMenu?.();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onCloseMenu]);

  const choose = (nextFollowup: boolean) => {
    onChangeFollowup(nextFollowup);
    setOpen(false);
    onCloseMenu?.();
  };

  return (
    <div ref={rootRef} data-send-split className="relative inline-flex shrink-0 items-center">
      <button
        type="submit"
        aria-label={followup ? "Queue follow-up" : "Steer"}
        title={
          uploading
            ? "Waiting for the upload to finish"
            : followup
              ? "Queue follow-up: runs after Helm finishes (Enter)"
              : `Steer: send to Helm's current run now (Enter)${note ? `; ${note}` : ""} · ${followupShortcut} queues a follow-up`
        }
        disabled={!ready}
        data-ready={ready || undefined}
        data-delivery={followup ? "followup" : "steer"}
        className="inline-flex h-8 items-center gap-1.5 rounded-l-full bg-primary pr-2.5 pl-3 text-xs font-medium text-primary-ink shadow-[0_1px_2px_rgb(0_0_0/0.25)] transition-[background-color,color,box-shadow,transform] duration-150 hover:bg-primary-hover active:scale-[0.98] disabled:bg-active disabled:text-fg-3 disabled:shadow-none"
      >
        {busy ? (
          <LoaderCircle size={13} className="animate-spin" />
        ) : followup ? (
          <ListPlus size={13} strokeWidth={2.2} />
        ) : (
          <ArrowUp size={13} strokeWidth={2.3} />
        )}
        <span>{followup ? "Queue" : "Steer"}</span>
      </button>
      <button
        type="button"
        aria-label="Send mode"
        aria-haspopup="menu"
        aria-expanded={open}
        data-send-split-toggle
        disabled={busy}
        title={`Send mode (${followupShortcut} always queues)`}
        onClick={() => setOpen((prev) => !prev)}
        className={cx(
          "inline-flex h-8 w-7 items-center justify-center rounded-r-full border-l transition-colors duration-150 disabled:opacity-45",
          ready
            ? "border-primary-ink/15 bg-primary text-primary-ink shadow-[0_1px_2px_rgb(0_0_0/0.25)] hover:bg-primary-hover"
            : "border-line bg-active text-fg-2 hover:bg-hover hover:text-fg",
        )}
      >
        <ChevronDown size={13} className={cx("transition-transform duration-150", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Send while running"
          data-send-split-menu
          className="absolute right-0 bottom-full z-30 mb-2 w-[244px] rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in"
        >
          <div className="px-2 pt-1 pb-1.5 text-[10px] font-semibold tracking-[0.06em] text-fg-3 uppercase">
            SEND WHILE RUNNING
          </div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!followup}
            data-send-mode="steer"
            onClick={() => choose(false)}
            className={cx(
              "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-hover",
              !followup ? "bg-active/70 font-medium text-fg" : "text-fg-2",
            )}
          >
            <span className="grid size-4 shrink-0 place-items-center text-info">
              {!followup && <Check size={13} strokeWidth={2.3} />}
            </span>
            <span className="min-w-0 flex-1">Steer at next step{note && <span className="block text-2xs font-normal text-fg-3">{note[0]!.toUpperCase() + note.slice(1)}</span>}</span>
            <kbd className="kbd shrink-0">↵</kbd>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={followup}
            data-send-mode="followup"
            onClick={() => choose(true)}
            className={cx(
              "mt-0.5 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-hover",
              followup ? "bg-active/70 font-medium text-fg" : "text-fg-2",
            )}
          >
            <span className="grid size-4 shrink-0 place-items-center text-info">
              {followup && <Check size={13} strokeWidth={2.3} />}
            </span>
            <span className="min-w-0 flex-1 truncate">Queue after current run</span>
            <kbd className="kbd shrink-0">{followupShortcut}</kbd>
          </button>
        </div>
      )}
    </div>
  );
}
