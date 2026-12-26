import type { Task, TaskPriority, TaskStatus } from "@helm/protocol";
import { GitPullRequest } from "lucide-react";
import { isPRReadyToShip } from "@helm/protocol";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { taskStatuses, textLabel } from "../lib/presentation";
import { Pill } from "./ui";

const ring: Record<TaskStatus, { color: string; fill: number; dashed?: boolean; solid?: "check" | "x" | "pause" }> = {
  backlog: { color: "var(--c-fg-3)", fill: 0, dashed: true },
  working: { color: "var(--c-info)", fill: 0.5 },
  needs_decision: { color: "var(--c-warn)", fill: 0.75 },
  blocked: { color: "var(--c-bad)", fill: 0, solid: "pause" },
  in_review: { color: "var(--c-info)", fill: 0.75 },
  parked: { color: "var(--c-fg-3)", fill: 0, solid: "pause" },
  ready: { color: "var(--c-ok)", fill: 1 },
  shipped: { color: "var(--c-fg-2)", fill: 1, solid: "check" },
  archived: { color: "var(--c-fg-3)", fill: 1, solid: "x" },
};

/** Linear-style progress ring for task status. */
export function StatusIcon({ status, size = 14 }: { status: TaskStatus; size?: number }) {
  const meta = ring[status];
  const c = 2 * Math.PI * 2.5;
  return <svg width={size} height={size} viewBox="0 0 14 14" fill="none" role="img" aria-label={taskStatuses[status]} className="shrink-0">
    <title>{taskStatuses[status]}</title>
    {meta.solid === "check" || meta.solid === "x" ? <>
      <circle cx="7" cy="7" r="6.25" fill={meta.color} />
      {meta.solid === "check"
        ? <path d="M4.4 7.2 6.2 9l3.4-3.8" stroke="var(--c-canvas)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        : <path d="m5 5 4 4M9 5 5 9" stroke="var(--c-canvas)" strokeWidth="1.5" strokeLinecap="round" />}
    </> : <>
      <circle cx="7" cy="7" r="6" stroke={meta.color} strokeWidth="1.5" strokeDasharray={meta.dashed ? "2.1 1.7" : undefined} />
      {meta.fill > 0 && <circle cx="7" cy="7" r="2.5" stroke={meta.color} strokeWidth="5" fill="none"
        strokeDasharray={`${meta.fill * c} ${c}`} transform="rotate(-90 7 7)" />}
      {meta.solid === "pause" && <path d="M5.8 4.9v4.2M8.2 4.9v4.2" stroke={meta.color} strokeWidth="1.5" strokeLinecap="round" />}
    </>}
  </svg>;
}

/** Signal-bar priority indicator; urgent becomes a filled alert square. */
export function PriorityIcon({ priority, size = 14 }: { priority: TaskPriority; size?: number }) {
  const label = `${textLabel(priority)} priority`;
  if (priority === "urgent") return <svg width={size} height={size} viewBox="0 0 14 14" role="img" aria-label={label} className="shrink-0">
    <title>{label}</title>
    <rect x="1" y="1" width="12" height="12" rx="3" fill="var(--c-bad)" />
    <path d="M7 3.8v3.9" stroke="var(--c-canvas)" strokeWidth="1.6" strokeLinecap="round" /><circle cx="7" cy="10" r="0.95" fill="var(--c-canvas)" />
  </svg>;
  const level = priority === "high" ? 3 : priority === "normal" ? 2 : 1;
  return <svg width={size} height={size} viewBox="0 0 14 14" role="img" aria-label={label} className="shrink-0">
    <title>{label}</title>
    {[0, 1, 2].map((bar) => <rect key={bar} x={2 + bar * 3.6} y={9 - bar * 3} width="2.4" height={3 + bar * 3} rx="0.8"
      fill={bar < level ? "var(--c-fg-2)" : "var(--c-line-2)"} />)}
  </svg>;
}

/** Compact PR / CI / Codex / UX gate pills for a task (Developer Mode only). */
export function PRPills({ pr, compact = false }: { pr: NonNullable<Task["pr"]>; compact?: boolean }) {
  const developerMode = useIsDeveloperMode();
  if (!developerMode) return null;
  const codexFresh = Boolean(pr.headSha && pr.headSha !== "unknown" && pr.codexReviewSha === pr.headSha);
  return <>
    <Pill title={`${pr.repo} #${pr.number}`} tone={isPRReadyToShip(pr) ? "ok" : "quiet"}><GitPullRequest size={11} />#{pr.number}</Pill>
    <Pill tone={pr.ciStatus === "passed" ? "ok" : pr.ciStatus === "failed" ? "bad" : pr.ciStatus === "pending" || pr.ciStatus === "running" ? "warn" : "quiet"}
      title={`CI ${pr.ciStatus}`}>
      CI{!compact && ` ${textLabel(pr.ciStatus).toLowerCase()}`}</Pill>
    <Pill tone={codexFresh && pr.codexClean ? "ok" : codexFresh ? "bad" : "warn"}
      title={pr.codexReviewSha ? `Codex reviewed ${pr.codexReviewSha.slice(0, 7)}` : "Awaiting Codex review"}>
      Codex{pr.codexReviewSha && !compact ? <span className="font-mono">{pr.codexReviewSha.slice(0, 7)}</span> : null}</Pill>
    {pr.hasUxChanges && <Pill tone={pr.screenshotsAttached ? "ok" : "warn"} title={pr.screenshotsAttached ? "UX screenshots attached" : "UX screenshots required"}>UX</Pill>}
  </>;
}
