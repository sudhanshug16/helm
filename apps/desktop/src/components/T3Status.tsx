import { useEffect, useState } from "react";
import { ExternalLink, Terminal } from "lucide-react";
import type { T3CodeWatch } from "@helm/protocol";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { runDuration } from "../lib/presentation";
import {
  isT3WatchLive, t3WatchName, t3WatchPhase, t3WatchShortLabel, t3WatchSummary, t3WatchTone, type T3WatchPhase,
} from "../lib/t3-watches";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { cx, Dot, openInHelm, type Tone } from "./ui";

/** Open a T3 Code thread link inside Helm (same path as the transcript's T3 event rows). */
export function openT3Link(url: string): void {
  void openInHelm(url).catch((error) => useHelmStore.getState().notify(errorText(error)));
}

const pillTone: Record<Tone, string> = {
  info: "bg-info-soft text-info",
  warn: "bg-warn-soft text-warn",
  bad: "bg-bad-soft text-bad",
  ok: "bg-hover text-fg-2",
  quiet: "bg-hover text-fg-3",
};
const dotTone: Record<Tone, string> = { info: "bg-info", warn: "bg-warn", bad: "bg-bad", ok: "bg-ok", quiet: "bg-fg-3" };

/** Tooltip for a linked T3 thread: name, status, and where it opens. */
export function t3WatchTitle(watch: T3CodeWatch): string {
  return [`T3 Code · ${t3WatchName(watch)}`, t3WatchSummary(watch), watch.t3Status && `Status: ${watch.t3Status}`, watch.link && "Click to open in T3 Code"]
    .filter(Boolean).join("\n");
}

/**
 * Compact T3 Code status chip (`● T3 running`, `T3 needs input`, `T3 done`…). A button that opens the
 * T3 thread when it has a link; plain text otherwise. `label` overrides the default short label.
 */
export function T3StatusPill({ watch, label, attrs }: {
  watch: T3CodeWatch; label?: string; attrs?: Record<string, string | undefined>;
}) {
  const developerMode = useIsDeveloperMode();
  if (!developerMode) return null;
  const phase = t3WatchPhase(watch);
  const tone = t3WatchTone(phase);
  const body = <>
    {(phase === "running" || phase === "waiting_input" || phase === "failed") &&
      <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", dotTone[tone], phase === "running" && "animate-pulse")} />}
    {phase !== "running" && phase !== "waiting_input" && phase !== "failed" && <Terminal size={10} strokeWidth={2} aria-hidden className="shrink-0" />}
    <span className="truncate">{label ?? t3WatchShortLabel(watch)}</span>
    {watch.link && <ExternalLink size={10} aria-hidden className="shrink-0 opacity-60" />}
  </>;
  const classes = cx("inline-flex h-5 min-w-0 shrink-0 items-center gap-1 rounded-full px-2 text-2xs font-medium whitespace-nowrap", pillTone[tone]);
  return watch.link
    ? <button type="button" {...attrs} title={t3WatchTitle(watch)} className={cx(classes, "transition-opacity hover:opacity-80")}
      onClick={(event) => { event.stopPropagation(); openT3Link(watch.link!); }}>{body}</button>
    : <span {...attrs} title={t3WatchTitle(watch)} className={classes}>{body}</span>;
}

const showsBar = (phase: T3WatchPhase) => phase === "running" || phase === "waiting_input";

/** Live T3 Code strip shown above a composer (stacks under Helm's own run bar). */
export function T3RunBar({ watch }: { watch: T3CodeWatch }) {
  const developerMode = useIsDeveloperMode();
  const phase = t3WatchPhase(watch);
  const live = developerMode && isT3WatchLive(watch);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  if (!developerMode || !showsBar(phase)) return null;
  return <div role="status" aria-live="polite" data-t3-run-bar={phase} title={t3WatchTitle(watch)}
    className="mx-2 flex h-9 min-w-0 items-center gap-2.5 rounded-full border border-line bg-raised/90 pr-1 pl-3.5 shadow-card backdrop-blur-md animate-rise-in">
    <Dot tone={phase === "running" ? "info" : "warn"} pulse />
    <Terminal size={12} strokeWidth={2} aria-hidden className={cx("shrink-0", phase === "running" ? "text-info" : "text-warn")} />
    <span className="shrink-0 text-xs font-medium text-fg-2">T3 Code</span>
    <span className="min-w-0 flex-1 truncate text-xs text-fg-2">{watch.title ?? t3WatchSummary(watch)}</span>
    {live && <span className="shrink-0 text-2xs text-fg-3 tnum">{runDuration({ startedAt: watch.createdAt }, now)}</span>}
    {watch.link
      ? <button type="button" data-t3-open title="Open this thread in T3 Code"
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-xs font-medium text-fg-2 transition-colors hover:bg-hover hover:text-fg"
        onClick={() => openT3Link(watch.link!)}><ExternalLink size={11} /> Open in T3</button>
      : <span className="w-2 shrink-0" />}
  </div>;
}

/** Settled T3 threads the compact list shows before `Show N more`. */
const COMPACT_SETTLED_LIMIT = 2;

/**
 * Linked T3 Code threads (task drawer sidebar / task panel strip). `compact` sits above a chat, so it always
 * shows what is running or needs input but only the latest few settled threads until expanded.
 */
export function T3ThreadList({ watches, compact = false }: { watches: readonly T3CodeWatch[]; compact?: boolean }) {
  const developerMode = useIsDeveloperMode();
  const [expanded, setExpanded] = useState(false);
  if (!developerMode || !watches.length) return null;
  const isSettled = (watch: T3CodeWatch) => !showsBar(t3WatchPhase(watch));
  const extra = compact ? watches.filter(isSettled).slice(COMPACT_SETTLED_LIMIT) : [];
  const shown = expanded ? watches : watches.filter((watch) => !extra.includes(watch));
  return <ul data-task-t3-threads className={cx("flex min-w-0 flex-col", compact ? "gap-1" : "gap-1.5")}>
    {shown.map((watch) => {
      const phase = t3WatchPhase(watch);
      const tone = t3WatchTone(phase);
      return <li key={watch.id} data-task-t3-thread={phase} title={t3WatchTitle(watch)}
        className={cx("flex min-w-0 items-center gap-2 rounded-md text-xs", compact ? "h-6" : "min-h-8 border border-line bg-field/40 px-2 py-1")}>
        <Dot tone={tone} pulse={phase === "running"} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium text-fg-2">{t3WatchName(watch)}</span>
          {!compact && <span className="truncate text-2xs text-fg-3">{watch.serverName} · {t3WatchShortLabel(watch)}</span>}
        </span>
        {compact && <span className={cx("shrink-0 text-2xs", tone === "info" ? "text-info" : tone === "warn" ? "text-warn" : tone === "bad" ? "text-bad" : "text-fg-3")}>{t3WatchShortLabel(watch)}</span>}
        {watch.link && <button type="button" data-t3-open className="btn btn-ghost h-6 shrink-0 gap-1 px-1.5 text-2xs text-fg-2"
          title="Open in T3 Code" onClick={() => openT3Link(watch.link!)}>Open <ExternalLink size={10} /></button>}
      </li>;
    })}
    {extra.length > 0 && <li><button type="button" data-t3-threads-toggle aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="h-6 text-2xs text-fg-3 transition-colors hover:text-fg-2">{expanded ? "Show fewer" : `Show ${extra.length} more`}</button></li>}
  </ul>;
}
