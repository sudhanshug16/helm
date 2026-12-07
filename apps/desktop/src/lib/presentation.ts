import type { TaskStatus, TaskDomain, Task } from "@helm/protocol";

export const taskStatuses: Record<TaskStatus, string> = {
  backlog: "Backlog", working: "Working", needs_decision: "Needs decision", parked: "Parked",
  ready: "Ready", shipped: "Shipped", archived: "Archived",
};
export const domains: Record<TaskDomain, string> = { hybrid: "All", engineering: "Engineering", ops: "Ops" };
export const domainTags: Record<TaskDomain, string> = { hybrid: "Hybrid", engineering: "Eng", ops: "Ops" };

export const textLabel = (value: string) => value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
export const matchesDomain = (task: Task, domain: TaskDomain) => domain === "hybrid" || task.domain === domain || task.domain === "hybrid";
export const sortTasks = (a: Task, b: Task) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);
export const priorityTone = { urgent: "bad", high: "warn", normal: "quiet", low: "quiet" } as const;
export const roleIcons = { orchestrator: "Orbit", builder: "Code", support: "Headphones", bizops: "Layers", growth: "TrendingUp" } as const;

export function dateTime(value?: string) {
  return value ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value)) : "—";
}

export function dateLabel(value?: string) {
  return value ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(value)) : "—";
}

export function age(value: string, now = Date.now()) {
  const minutes = Math.floor((now - new Date(value).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

export function taskSearch(task: Task, query: string) {
  const number = task.pr?.number;
  const fields = [task.key, task.title, number ? `#${number} PR ${number} PR #${number} ${task.pr?.repo}` : ""].join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every((term) => fields.includes(term));
}

export function isEditing(target: EventTarget | null) {
  return target instanceof HTMLElement && !!target.closest("input, textarea, select, [contenteditable=true], dialog");
}

export const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
export const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });

export function shortTime(value?: string, now = Date.now()) {
  if (!value) return "—";
  const date = new Date(value);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return new Intl.DateTimeFormat(undefined, sameDay ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" }).format(date);
}
