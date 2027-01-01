import {
  chatPreview, projectThreadId, type Matter, type Project, type Task, type Thread, type ThreadSearchHit, type TriggerView,
} from "@helm/protocol";
import type { HelmPlace } from "./places-url";

export type QuickSearchGroup = "Helm" | "Chats" | "Work" | "Projects" | "Apps" | "Schedules" | "Memory" | "Clips";

export interface QuickSearchItem {
  key: string;
  group: QuickSearchGroup;
  title: string;
  detail?: string;
  words?: readonly string[];
  /** Updated timestamp in ms for recency sorting. */
  at?: number;
  lift?: number;
  place: HelmPlace;
}

export interface QuickSearchExtras {
  apps?: readonly { id: string; name: string; description?: string; updatedAt?: string }[];
  automations?: readonly { manifest: { id: string; name: string; description?: string; kind: string; tags?: readonly string[]; updatedAt?: string } }[];
  clips?: readonly { id: string; title: string; summary?: string; createdAt?: string }[];
  threadHits?: readonly ThreadSearchHit[];
  taskHits?: readonly Task[];
  matterHits?: readonly Matter[];
}

export interface QuickSearchSnapshot {
  threads: readonly Thread[];
  tasks: readonly Task[];
  projects: readonly Project[];
  triggers: readonly TriggerView[];
  matters: readonly Matter[];
  developerMode?: boolean;
}

const PLACES: readonly { key: string; title: string; words: readonly string[]; place: HelmPlace }[] = [
  { key: "place:new-chat", title: "New Chat", words: ["ask", "start", "chat"], place: { place: "new-chat" } },
  { key: "place:board", title: "Work", words: ["tasks", "board", "kanban"], place: { place: "board" } },
  { key: "place:apps", title: "Apps", words: ["studio", "apps"], place: { place: "apps" } },
  { key: "place:schedules", title: "Schedules", words: ["reminders", "recurring", "cron", "triggers"], place: { place: "schedules" } },
  { key: "place:chats", title: "All Chats", words: ["history", "archive", "conversations"], place: { place: "chats" } },
  { key: "place:clips", title: "Clips", words: ["recordings", "videos"], place: { place: "clips" } },
  { key: "place:memory", title: "Memory", words: ["remember", "matters", "facts"], place: { place: "memory" } },
  { key: "place:settings", title: "Settings", words: ["preferences", "options"], place: { place: "settings" } },
];

const SETTINGS_PAGES: readonly { tab: string; title: string; words: readonly string[]; devOnly?: boolean }[] = [
  { tab: "general", title: "General", words: ["typing", "theme", "crash reports", "developer mode"] },
  { tab: "habits", title: "Habits", words: ["always ask", "approvals"] },
  { tab: "memory", title: "Memory", words: ["remember", "facts"] },
  { tab: "quiet", title: "Quiet Time", words: ["do not disturb", "notifications", "timezone"] },
  { tab: "permissions", title: "Permissions", words: ["microphone", "camera", "screen recording", "accessibility"] },
  { tab: "dictation", title: "Dictation", words: ["voice", "hotkey", "ask helm shortcut", "speech"] },
  { tab: "pods", title: "Computers", words: ["pods", "mesh", "tailscale", "sync", "run on"] },
  { tab: "hub", title: "Company", words: ["hub", "team", "invite", "company ai"] },
  { tab: "integrations", title: "Integrations", words: ["connectors", "tools", "slack", "github", "webhooks"] },
  { tab: "automations", title: "Automations", words: ["scripts", "headless", "background"] },
  { tab: "skills", title: "Skills", words: ["runbooks"] },
  { tab: "secrets", title: "Secrets", words: ["api keys", "passwords", "tokens"] },
  { tab: "updates", title: "Updates", words: ["version", "release"] },
  { tab: "harnesses", title: "Harnesses & Runs", words: ["acp", "models", "runs"], devOnly: true },
];

const ms = (iso?: string): number => {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
};

const oneLine = (text: string | undefined, max = 120): string => {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

/** Build the unified desktop-equivalent search list from store state + optional live daemon results. */
export function buildQuickSearchItems(snapshot: QuickSearchSnapshot, extras: QuickSearchExtras = {}): QuickSearchItem[] {
  const byKey = new Map<string, QuickSearchItem>();
  const add = (item: QuickSearchItem) => {
    if (!byKey.has(item.key)) byKey.set(item.key, item);
  };

  for (const p of PLACES) {
    add({ key: p.key, group: "Helm", title: p.title, words: p.words, lift: 2, place: p.place });
  }
  for (const s of SETTINGS_PAGES) {
    if (s.devOnly && !snapshot.developerMode) continue;
    add({
      key: `settings:${s.tab}`,
      group: "Helm",
      title: s.title,
      detail: "Settings",
      words: ["settings", ...s.words],
      lift: 0.5,
      place: { place: "settings", tab: s.tab },
    });
  }

  const allTasks = [...snapshot.tasks, ...(extras.taskHits ?? [])];
  const taskById = new Map<string, Task>();
  const takenThreads = new Set<string>();
  for (const task of allTasks) {
    if (!taskById.has(task.id)) taskById.set(task.id, task);
    if (task.threadId) takenThreads.add(task.threadId);
  }
  for (const thread of snapshot.threads) {
    if (thread.kind === "task_thread" && thread.taskId && taskById.has(thread.taskId)) takenThreads.add(thread.id);
  }
  for (const project of snapshot.projects) {
    takenThreads.add(projectThreadId(project.id));
  }

  for (const hit of extras.threadHits ?? []) {
    if (hit.kind === "system_internal") continue;
    const task = hit.taskId ? taskById.get(hit.taskId) : undefined;
    const snippet = oneLine(hit.snippet, 110);
    const detail = [task?.key, snippet].filter(Boolean).join(" · ") || undefined;
    add({
      key: `chat:${hit.threadId}`,
      group: "Chats",
      title: hit.title?.trim() || "Untitled chat",
      detail,
      words: [task?.key ?? "", task?.title ?? "", snippet].filter(Boolean),
      at: ms(hit.updatedAt),
      lift: 1.5,
      place: { place: "chat", id: hit.threadId, ...(hit.messageId ? { messageId: hit.messageId } : {}) },
    });
  }

  for (const thread of snapshot.threads) {
    if (thread.handoff || thread.kind === "system_internal" || takenThreads.has(thread.id)) continue;
    const task = thread.taskId ? taskById.get(thread.taskId) : undefined;
    const preview = chatPreview({ thread, task });
    const archived = thread.status === "archived";
    const detail = [task?.key, archived ? "Archived" : undefined].filter(Boolean).join(" · ") || undefined;
    add({
      key: `chat:${thread.id}`,
      group: "Chats",
      title: preview.shortTitle || preview.title || "Untitled chat",
      detail,
      words: [preview.title, task?.title ?? "", task?.key ?? ""].filter(Boolean),
      at: ms(thread.updatedAt),
      lift: archived ? -6 : 0,
      place: { place: "chat", id: thread.id },
    });
  }

  for (const task of taskById.values()) {
    const over = task.status === "shipped" || task.status === "archived";
    add({
      key: `task:${task.id}`,
      group: "Work",
      title: task.title,
      detail: task.key,
      words: [...task.labels, task.key, task.pr ? `${task.pr.repo} #${task.pr.number}` : ""].filter(Boolean),
      at: ms(task.updatedAt),
      lift: over ? -4 : 2,
      place: { place: "board", id: task.id },
    });
  }

  for (const project of snapshot.projects) {
    add({
      key: `project:${project.id}`,
      group: "Projects",
      title: project.name,
      detail: oneLine(project.description, 80) || "Project",
      words: [project.description ?? ""].filter(Boolean),
      lift: 1,
      place: { place: "chat", id: projectThreadId(project.id) },
    });
  }

  for (const app of extras.apps ?? []) {
    add({
      key: `app:${app.id}`,
      group: "Apps",
      title: app.name,
      detail: oneLine(app.description, 80) || undefined,
      words: [app.description ?? ""].filter(Boolean),
      at: ms(app.updatedAt),
      place: { place: "apps", id: app.id },
    });
  }

  for (const auto of extras.automations ?? []) {
    const m = auto.manifest;
    const hasPage = m.kind === "ui";
    add({
      key: `automation:${m.id}`,
      group: "Apps",
      title: m.name,
      detail: hasPage ? "App" : "Automation",
      words: [m.description ?? "", ...(m.tags ?? [])].filter(Boolean),
      at: ms(m.updatedAt),
      place: { place: hasPage ? "scripted" : "automations", id: m.id },
    });
  }

  for (const trigger of snapshot.triggers) {
    add({
      key: `schedule:${trigger.id}`,
      group: "Schedules",
      title: trigger.name,
      detail: trigger.enabled ? trigger.inWords || "Schedule" : "Schedule · Off",
      words: [trigger.inWords, trigger.say].filter(Boolean),
      at: ms(trigger.updatedAt),
      place: { place: "schedules", id: trigger.id },
    });
  }

  for (const matter of [...snapshot.matters, ...(extras.matterHits ?? [])]) {
    add({
      key: `memory:${matter.id}`,
      group: "Memory",
      title: matter.title,
      detail: oneLine(matter.summary, 90) || undefined,
      words: [matter.summary],
      at: ms(matter.lastOccurredAt),
      place: { place: "memory", id: matter.id },
    });
  }

  for (const clip of extras.clips ?? []) {
    add({
      key: `clip:${clip.id}`,
      group: "Clips",
      title: clip.title,
      detail: oneLine(clip.summary, 90) || undefined,
      words: [clip.summary ?? ""].filter(Boolean),
      at: ms(clip.createdAt),
      place: { place: "clips", id: clip.id },
    });
  }

  return [...byKey.values()];
}

function scoreMatch(item: QuickSearchItem, queryLower: string, tokens: readonly string[]): number {
  const title = item.title.toLowerCase();
  const haystack = [title, (item.detail ?? "").toLowerCase(), ...(item.words ?? []).map((w) => w.toLowerCase())];

  let score = 0;
  for (const token of tokens) {
    if (title === token) score += 120;
    else if (title.startsWith(token)) score += 80;
    else if (title.includes(` ${token}`) || title.includes(`-${token}`)) score += 60;
    else if (title.includes(token)) score += 45;
    else if (haystack.some((part) => part.includes(token))) score += 20;
    else return -Infinity;
  }
  if (title === queryLower) score += 100;
  else if (title.startsWith(queryLower)) score += 50;
  else if (title.includes(queryLower)) score += 25;

  const recency = item.at ? Math.min(10, Math.max(0, 10 - (Date.now() - item.at) / (1000 * 60 * 60 * 24 * 14))) : 0;
  return score + (item.lift ?? 0) + recency;
}

/** Rank and filter items for `query`. Empty query shows Places + recent items. */
export function filterQuickSearchItems(items: readonly QuickSearchItem[], query: string, limit = 40): QuickSearchItem[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    const places = items.filter((item) => item.key.startsWith("place:"));
    const recent = items
      .filter((item) => !item.key.startsWith("place:") && !item.key.startsWith("settings:"))
      .sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || (b.lift ?? 0) - (a.lift ?? 0))
      .slice(0, Math.max(0, limit - places.length));
    return [...places, ...recent].slice(0, limit);
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const scored: { item: QuickSearchItem; score: number }[] = [];
  for (const item of items) {
    const score = scoreMatch(item, trimmed, tokens);
    if (Number.isFinite(score)) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || (b.item.at ?? 0) - (a.item.at ?? 0));
  return scored.slice(0, limit).map((entry) => entry.item);
}
