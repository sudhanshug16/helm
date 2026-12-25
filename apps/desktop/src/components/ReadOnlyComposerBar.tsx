import { useEffect, useState } from "react";
import { Archive, ArchiveRestore, ArrowUpRight, CheckCircle2, GitBranch } from "lucide-react";
import { runDuration } from "../lib/presentation";
import { cx, Dot, Spinner, useAction } from "./ui";

export type ReadOnlyComposerBarProps =
  | {
    kind: "archived";
    onFork: () => Promise<unknown> | void;
    onUnarchive: () => Promise<unknown> | void;
    busy?: boolean;
    /** Label for the primary fork button (defaults to `"Fork to new chat"`). */
    forkLabel?: string;
    className?: string;
  }
  | {
    kind: "handoff";
    /** True while the delegated background handoff still has a live run. */
    running?: boolean;
    /** Live run summary or status line shown while running. */
    summary?: string;
    /** ISO start timestamp for a live ticking duration while running. */
    startedAt?: string;
    /** ISO finish timestamp (optional) when settled. */
    finishedAt?: string;
    /** Model or skill label shown alongside the status. */
    model?: string;
    /** Project name shown alongside the status. */
    project?: string;
    /** Jump back to the parent conversation that spawned this handoff. */
    onOpenParent?: () => void;
    className?: string;
  };

/**
 * Replaces the interactive composer when a chat is read-only (archived thread, or a delegated
 * background handoff status bar). Matches Helm's Obsidian & Titanium composer footprint.
 */
export function ReadOnlyComposerBar(props: ReadOnlyComposerBarProps) {
  const action = useAction();
  const running = props.kind === "handoff" && Boolean(props.running);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || !props.startedAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, props.kind === "handoff" ? props.startedAt : undefined]);

  if (props.kind === "archived") {
    const busy = Boolean(props.busy) || action.busy;
    const forkLabel = props.forkLabel ?? "Fork to new chat";
    return <div data-readonly-composer-bar="archived" role="region" aria-label="Archived thread"
      className={cx("flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3 shadow-card", props.className)}>
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-3">
          <Archive size={14} />
        </span>
        <span className="min-w-0 truncate text-sm text-fg-2">This thread is archived — read only</span>
      </div>
      {/* DOM order keeps Fork adjacent to Unarchive for existing tests; row-reverse places the primary CTA on the right. */}
      <div className="ml-auto flex shrink-0 flex-row-reverse items-center gap-1.5">
        <button type="button" disabled={busy}
          title="Continue in a new side chat branched from this one"
          onClick={() => void action.run(async () => { await props.onFork(); })}
          className="btn btn-primary h-7 bg-primary px-2.5 text-xs text-primary-ink">
          {action.busy ? <Spinner size={12} /> : <GitBranch size={12} />} {forkLabel}
        </button>
        <button type="button" data-unarchive-thread disabled={busy}
          title="Restore this chat to your recent chats"
          onClick={() => void action.run(async () => { await props.onUnarchive(); })}
          className="btn h-7 px-2.5 text-xs">
          <ArchiveRestore size={12} /> Unarchive
        </button>
      </div>
    </div>;
  }

  const meta = [props.project, props.model].filter(Boolean).join(" · ");
  const duration = props.startedAt ? runDuration({ startedAt: props.startedAt, finishedAt: running ? undefined : props.finishedAt }, now) : undefined;
  return <div data-readonly-composer-bar="handoff" role="status" aria-live="polite"
    className={cx("flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3 shadow-card", props.className)}>
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      {running
        ? <span className="grid size-5 shrink-0 place-items-center"><Dot tone="info" pulse /></span>
        : <CheckCircle2 size={15} aria-hidden className="shrink-0 text-ok" />}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cx("shrink-0 text-sm font-medium", running ? "text-fg" : "text-fg-2")}>
            {running ? "Runs on its own" : "Background handoff finished"}
          </span>
          {running && props.summary?.trim() && (
            <span className="min-w-0 truncate text-xs text-fg-2" title={props.summary}>{props.summary.trim()}</span>
          )}
          {duration && duration !== "—" && (
            <span data-handoff-duration className="shrink-0 text-2xs text-fg-3 tnum">{duration}</span>
          )}
        </div>
        {meta && <span className="truncate text-2xs text-fg-3">{meta}</span>}
      </div>
    </div>
    {props.onOpenParent && (
      <button type="button" data-open-parent onClick={props.onOpenParent}
        title="Open the parent conversation"
        className="btn ml-auto h-7 shrink-0 px-2.5 text-xs">
        Open parent <ArrowUpRight size={12} aria-hidden />
      </button>
    )}
  </div>;
}
