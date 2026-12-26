/**
 * Entity-first deduplication & canonicalization for Command Palette (⌘P).
 * Pure and dependency-free (no React, no store) so every merge rule is cheap to test directly.
 */

import type { TaskPRInfo } from "@helm/protocol";
import type { PaletteCategory, PaletteItemCategory, PaletteSearchable, PaletteSection } from "./palette-search";

export type PaletteEntityKind =
  | "task"
  | "project"
  | "thread"
  | "message"
  | "tab"
  | "bookmark"
  | "history"
  | "nav"
  | "app"
  | "other";

export type PaletteChipKind = "type" | "key" | "chat" | "pr" | "tab" | "bookmark" | "memory" | "status";

export interface PaletteChip {
  label: string;
  kind?: PaletteChipKind;
  mono?: boolean;
}

export interface PaletteSecondaryAction {
  /** Descriptive action label (e.g. "Open PR tab" or "Open tab"). */
  label: string;
  /** Compact inline chip label (e.g. "Open tab ↗"). */
  shortLabel: string;
  /** Shortcut hint (e.g. "⌥↵" or "Alt+↵"). */
  shortcut: string;
  run: () => void | Promise<unknown>;
}

export interface PaletteDedupeMeta {
  kind: PaletteEntityKind;
  /** Canonical entity key used across dedupe passes & landing deduplication (e.g. `task:tsk_12`, `project:prj_1`, `thread:thr_1`, `tab:7`). */
  canonicalKey: string;
  taskId?: string;
  taskKey?: string;
  projectId?: string;
  threadId?: string;
  threadKind?: "role_main" | "side_chat" | "task_thread" | "system_internal";
  /** Forked chats have a parent thread and are not treated as a project's canonical thread unless their id matches `canonicalProjectThreadId`. */
  hasParentThread?: boolean;
  messageId?: string;
  /** Matched excerpt from server-side search (`threads.search`). */
  snippet?: string;
  unread?: boolean;
  live?: boolean;
  tabId?: number;
  appId?: string;
  url?: string;
  urlKey?: string;
  prKey?: string;
  prNumber?: number;
  /** Additional PR keys associated with a task/thread (e.g. via `threadLinks`). */
  extraPrKeys?: readonly string[];
  /** Additional normalized URL keys associated with a task/thread (e.g. via `threadLinks`). */
  extraUrlKeys?: readonly string[];
  /** Order in `navHistory` (0 = most recent visited). */
  navRank?: number;
  /** Whether PR badges should be rendered on this task (carries developerMode when built). */
  showPrBadge?: boolean;
  /** Action that jumps directly to `messageId` in the matched thread. */
  jumpToMessage?: () => void | Promise<unknown>;
}

export interface DedupeablePaletteItem extends PaletteSearchable {
  dedupe?: PaletteDedupeMeta;
  typeLabel?: string;
  chips?: PaletteChip[];
  secondaryAction?: PaletteSecondaryAction;
  alsoIn?: readonly PaletteItemCategory[];
  quick?: boolean;
  unread?: boolean;
  live?: boolean;
  bookmarked?: boolean;
  run: () => void | Promise<unknown>;
}

export interface DedupeOptions {
  category: PaletteCategory;
  query: string;
  developerMode?: boolean;
  now?: number;
  secondaryShortcut?: string;
}

export interface DedupeResult<T extends DedupeablePaletteItem> {
  items: T[];
  /** Maps absorbed canonical keys (e.g. `thread:thr_task`, `tab:7`) to the canonical key that absorbed them (e.g. `task:tsk_12`). */
  absorbedInto: Map<string, string>;
}

/* ------------------------------------------------------------------------ */
/* URL, PR & canonical project thread identity helpers                      */
/* ------------------------------------------------------------------------ */

/**
 * Normalize a URL for deduplication: lowercase scheme & host, strip `#hash` and trailing `/`.
 * Preserves path case and query string. Returns `""` for empty input.
 */
export function normalizeUrlKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, "");
    if (parsed.host) {
      return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
    }
    return `${parsed.protocol.toLowerCase()}${path}${parsed.search}`;
  } catch {
    return trimmed.replace(/#.*$/, "").replace(/\/+$/, "");
  }
}

const GITHUB_PR_PATH = /^\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:\/.*)?$/i;
const REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;

export type PRIdentityInput =
  | string
  | Pick<TaskPRInfo, "repo" | "number">
  | { repo?: string; number?: number; url?: string }
  | null
  | undefined;

/**
 * Canonical identity for a GitHub PR (`pr:<owner>/<repo>#<number>`), collapsing `/files`, `/checks`,
 * `/commits/...`, `#issuecomment-...`, and case differences in `github.com/<owner>/<repo>`.
 */
export function prIdentityKey(input: PRIdentityInput): string | undefined {
  if (!input) return undefined;
  if (typeof input === "object") {
    const repo = input.repo?.trim();
    const num = input.number;
    if (repo && REPO_PATTERN.test(repo) && typeof num === "number" && Number.isInteger(num) && num > 0) {
      return `pr:${repo.toLowerCase()}#${num}`;
    }
    if ("url" in input && typeof input.url === "string") {
      return prIdentityKey(input.url);
    }
    return undefined;
  }
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") return undefined;
    const match = GITHUB_PR_PATH.exec(parsed.pathname);
    if (!match) return undefined;
    const num = Number(match[3]);
    if (!Number.isInteger(num) || num <= 0) return undefined;
    return `pr:${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${num}`;
  } catch {
    return undefined;
  }
}

/** Deterministic thread ID for a project's canonical context chat (`prj_<x>` -> `thr_<x>`). */
export function canonicalProjectThreadId(projectId: string): string {
  return projectId.startsWith("prj_") ? `thr_${projectId.slice("prj_".length)}` : `thr_${projectId}`;
}

/* ------------------------------------------------------------------------ */
/* Internal merge helpers                                                   */
/* ------------------------------------------------------------------------ */

function cloneItem<T extends DedupeablePaletteItem>(item: T): T {
  return {
    ...item,
    ...(item.keywords && { keywords: [...item.keywords] }),
    ...(item.chips && { chips: item.chips.map((chip) => ({ ...chip })) }),
    ...(item.dedupe && { dedupe: { ...item.dedupe } }),
  };
}

function mergeKeywords(target: DedupeablePaletteItem, additions: readonly (string | undefined)[]): void {
  const existing = target.keywords ? [...target.keywords] : [];
  const seen = new Set(existing.map((k) => k.toLowerCase()));
  for (const raw of additions) {
    const value = raw?.trim();
    if (!value) continue;
    const lower = value.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    existing.push(value);
  }
  target.keywords = existing;
}

function maxRecency(...values: (number | undefined)[]): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && (best === undefined || value > best)) {
      best = value;
    }
  }
  return best;
}

function ensureChip(target: DedupeablePaletteItem, chip: PaletteChip): void {
  const chips = target.chips ? [...target.chips] : [];
  if (chips.some((existing) => existing.kind === chip.kind && existing.label === chip.label)) return;
  chips.push(chip);
  target.chips = chips;
}

const TASK_CHIP_ORDER: Record<PaletteChipKind, number> = {
  type: 0,
  key: 1,
  chat: 2,
  pr: 3,
  tab: 4,
  bookmark: 5,
  memory: 6,
  status: 7,
};

function normalizeTaskChips(task: DedupeablePaletteItem, showPrBadge: boolean): void {
  const base = task.chips ? [...task.chips] : [];
  const hasType = base.some((c) => c.kind === "type");
  if (!hasType) base.unshift({ label: task.typeLabel ?? "Task", kind: "type" });
  if (task.dedupe?.taskKey && !base.some((c) => c.kind === "key")) {
    base.push({ label: task.dedupe.taskKey, kind: "key", mono: true });
  }
  const filtered = base.filter((chip) => showPrBadge || chip.kind !== "pr");
  if (showPrBadge && task.dedupe?.prNumber && !filtered.some((c) => c.kind === "pr")) {
    filtered.push({ label: `PR #${task.dedupe.prNumber}`, kind: "pr", mono: true });
  }
  filtered.sort((a, b) => (TASK_CHIP_ORDER[a.kind ?? "status"] ?? 99) - (TASK_CHIP_ORDER[b.kind ?? "status"] ?? 99));
  task.chips = filtered;
}

function preferTask(existing: DedupeablePaletteItem | undefined, candidate: DedupeablePaletteItem): boolean {
  if (!existing) return true;
  const boostDiff = (candidate.boost ?? 0) - (existing.boost ?? 0);
  if (boostDiff !== 0) return boostDiff > 0;
  return (candidate.recencyMs ?? 0) > (existing.recencyMs ?? 0);
}

function resolveKey(key: string, absorbedInto: ReadonlyMap<string, string>): string {
  let current = key;
  const visited = new Set<string>();
  while (absorbedInto.has(current) && !visited.has(current)) {
    visited.add(current);
    current = absorbedInto.get(current)!;
  }
  return current;
}

/* ------------------------------------------------------------------------ */
/* Entity-first deduplication                                               */
/* ------------------------------------------------------------------------ */

/**
 * Deduplicate and canonicalize palette rows.
 *
 * - Always collapses exact same-destination duplicates (`thread` + its own `msg:` hits,
 *   `project` + its canonical project thread, `task` + its `task_thread`, `bookmark` + same-URL `history`,
 *   and duplicate normalized history URLs).
 * - In `category === "all"`, performs full entity-first absorption:
 *   - Tasks absorb linked `side_chat`s (+ their `msg:` hits), matching PR open tabs, PR bookmarks, and PR history.
 *   - Open tabs absorb bookmarks and browser history with the same `normalizeUrlKey` or `prIdentityKey`.
 * - In explicit category pills (`tabs`, `chats`, `tasks`, `history`, etc.), keeps native items of that category
 *   directly reachable while still enriching tasks/tabs with linked badges, keywords, and secondary actions.
 * - Excludes `nav:` (`Recently visited`) rows from results and flows their recency onto canonical entities when searching.
 */
export function dedupePaletteItems<T extends DedupeablePaletteItem>(
  rawItems: readonly T[],
  opts: DedupeOptions,
): DedupeResult<T> {
  const isAll = opts.category === "all";
  const hasQuery = opts.query.trim().length > 0;
  const now = opts.now ?? Date.now();
  const secondaryShortcut = opts.secondaryShortcut ?? "⌥↵";

  const items = rawItems.map(cloneItem);
  const absorbedInto = new Map<string, string>();
  const dropped = new Set<T>();
  const navItems: T[] = [];

  const threadsById = new Map<string, T>();
  const messagesByThreadId = new Map<string, T[]>();
  const tasksById = new Map<string, T>();
  const taskByThreadId = new Map<string, T>();
  const projectsById = new Map<string, T>();
  const projectByCanonicalThreadId = new Map<string, T>();

  for (const item of items) {
    const meta = item.dedupe;
    if (!meta) continue;
    switch (meta.kind) {
      case "nav":
        navItems.push(item);
        dropped.add(item);
        break;
      case "thread":
        if (meta.threadId) threadsById.set(meta.threadId, item);
        break;
      case "message":
        if (meta.threadId) {
          const list = messagesByThreadId.get(meta.threadId) ?? [];
          list.push(item);
          messagesByThreadId.set(meta.threadId, list);
        }
        break;
      case "task":
        if (meta.taskId) {
          tasksById.set(meta.taskId, item);
          if (meta.threadId) taskByThreadId.set(meta.threadId, item);
        }
        break;
      case "project":
        if (meta.projectId) {
          projectsById.set(meta.projectId, item);
          projectByCanonicalThreadId.set(canonicalProjectThreadId(meta.projectId), item);
        }
        break;
      default:
        break;
    }
  }

  // Track which tasks had a snippet promoted from their own task_thread vs a linked side chat.
  const taskSnippetRecency = new Map<string, { recency: number; fromTaskThread: boolean }>();

  /* ---- Step 1: Thread absorbs its own remote `msg:` hit(s) (ALWAYS) ---- */
  for (const [threadId, hits] of messagesByThreadId) {
    // Pick best hit: prefer one with a snippet and highest recency (tie keeps server order).
    const sorted = [...hits].sort((a, b) => {
      const aSnip = a.dedupe?.snippet ? 1 : 0;
      const bSnip = b.dedupe?.snippet ? 1 : 0;
      if (bSnip !== aSnip) return bSnip - aSnip;
      return (b.recencyMs ?? 0) - (a.recencyMs ?? 0);
    });
    const best = sorted[0]!;
    const bestSnippet = best.dedupe?.snippet ?? (best.dedupe?.messageId ? best.subtitle : undefined);
    const localThread = threadsById.get(threadId);

    if (localThread) {
      localThread.remote = true;
      localThread.recencyMs = maxRecency(localThread.recencyMs, ...hits.map((h) => h.recencyMs));
      mergeKeywords(
        localThread,
        hits.flatMap((h) => [h.title, h.dedupe?.snippet, h.subtitle, ...(h.keywords ?? [])]),
      );
      if (bestSnippet) {
        localThread.subtitle = bestSnippet;
        if (localThread.dedupe) localThread.dedupe.snippet = bestSnippet;
      }
      if (best.dedupe?.messageId) {
        if (localThread.dedupe) localThread.dedupe.messageId = best.dedupe.messageId;
        localThread.run = best.dedupe.jumpToMessage ?? best.run;
      }
      for (const hit of hits) {
        dropped.add(hit);
        if (hit.dedupe?.canonicalKey && localThread.dedupe?.canonicalKey) {
          absorbedInto.set(hit.dedupe.canonicalKey, localThread.dedupe.canonicalKey);
        }
      }
    } else {
      // Remote-only thread: collapse multiple message hits on the same thread into one canonical row.
      best.remote = true;
      best.recencyMs = maxRecency(...hits.map((h) => h.recencyMs));
      mergeKeywords(
        best,
        hits.slice(1).flatMap((h) => [h.title, h.dedupe?.snippet, h.subtitle, ...(h.keywords ?? [])]),
      );
      if (bestSnippet) {
        best.subtitle = bestSnippet;
      }
      if (best.dedupe) {
        best.dedupe.canonicalKey = `thread:${threadId}`;
        if (bestSnippet) best.dedupe.snippet = bestSnippet;
      }
      threadsById.set(threadId, best);
      for (const extra of hits) {
        if (extra === best) continue;
        dropped.add(extra);
        if (extra.dedupe?.canonicalKey) {
          absorbedInto.set(extra.dedupe.canonicalKey, `thread:${threadId}`);
        }
      }
    }
  }

  /* ---- Step 2: Project absorbs its canonical project thread (ALWAYS) ---- */
  for (const [threadId, threadItem] of threadsById) {
    if (dropped.has(threadItem)) continue;
    const meta = threadItem.dedupe;
    if (!meta) continue;
    let projectItem = projectByCanonicalThreadId.get(threadId);
    if (!projectItem && meta.projectId && !meta.hasParentThread && !meta.taskId) {
      projectItem = projectsById.get(meta.projectId);
    }
    if (!projectItem) continue;

    mergeKeywords(projectItem, [threadItem.title, meta.snippet, threadItem.subtitle, ...(threadItem.keywords ?? [])]);
    projectItem.recencyMs = maxRecency(projectItem.recencyMs, threadItem.recencyMs);
    projectItem.unread = Boolean(projectItem.unread || threadItem.unread || meta.unread);
    projectItem.live = Boolean(projectItem.live || threadItem.live || meta.live);
    if (threadItem.remote) {
      projectItem.remote = true;
      if (meta.snippet) {
        projectItem.subtitle = meta.snippet;
        if (projectItem.dedupe) projectItem.dedupe.snippet = meta.snippet;
      }
      if (meta.messageId) {
        projectItem.run = meta.jumpToMessage ?? threadItem.run;
      }
    }
    if (projectItem.dedupe) {
      projectItem.dedupe.threadId = threadId;
    }
    dropped.add(threadItem);
    if (projectItem.dedupe?.canonicalKey) {
      absorbedInto.set(`thread:${threadId}`, projectItem.dedupe.canonicalKey);
      if (meta.canonicalKey && meta.canonicalKey !== `thread:${threadId}`) {
        absorbedInto.set(meta.canonicalKey, projectItem.dedupe.canonicalKey);
      }
    }
  }

  /* ---- Step 3: Task absorbs `task_thread` (ALWAYS) & linked `side_chat`s (`all` drops, `tasks` enriches) ---- */
  for (const [threadId, threadItem] of threadsById) {
    if (dropped.has(threadItem)) continue;
    const meta = threadItem.dedupe;
    if (!meta) continue;
    const taskItem = (meta.taskId ? tasksById.get(meta.taskId) : undefined) ?? taskByThreadId.get(threadId);
    if (!taskItem || !taskItem.dedupe?.taskId) continue;

    const isTaskThread = meta.threadKind === "task_thread" || taskByThreadId.get(threadId) === taskItem;

    // Enrich task with keywords, recency, unread/live, and remote snippet.
    mergeKeywords(taskItem, [threadItem.title, meta.snippet, ...(threadItem.keywords ?? [])]);
    taskItem.recencyMs = maxRecency(taskItem.recencyMs, threadItem.recencyMs);
    taskItem.unread = Boolean(taskItem.unread || threadItem.unread || meta.unread);
    taskItem.live = Boolean(taskItem.live || threadItem.live || meta.live);
    if (threadItem.remote) {
      taskItem.remote = true;
      if (meta.snippet) {
        const prev = taskSnippetRecency.get(taskItem.dedupe.taskId);
        const recency = threadItem.recencyMs ?? 0;
        const shouldReplace =
          !prev ||
          (isTaskThread && !prev.fromTaskThread) ||
          (isTaskThread === prev.fromTaskThread && recency > prev.recency);
        if (shouldReplace) {
          taskItem.subtitle = meta.snippet;
          taskItem.dedupe.snippet = meta.snippet;
          taskSnippetRecency.set(taskItem.dedupe.taskId, { recency, fromTaskThread: isTaskThread });
        }
      }
    }

    if (isTaskThread) {
      // Exact same-destination duplicate (`task_thread` opens the Task): always absorb.
      dropped.add(threadItem);
      absorbedInto.set(`thread:${threadId}`, taskItem.dedupe.canonicalKey);
      if (meta.canonicalKey && meta.canonicalKey !== `thread:${threadId}`) {
        absorbedInto.set(meta.canonicalKey, taskItem.dedupe.canonicalKey);
      }
    } else {
      // Linked `side_chat`: add `Chat` badge on Task; drop row in `all`, keep directly reachable in explicit pills (`@`).
      ensureChip(taskItem, { label: "Chat", kind: "chat" });
      if (isAll) {
        dropped.add(threadItem);
        absorbedInto.set(`thread:${threadId}`, taskItem.dedupe.canonicalKey);
        if (meta.canonicalKey && meta.canonicalKey !== `thread:${threadId}`) {
          absorbedInto.set(meta.canonicalKey, taskItem.dedupe.canonicalKey);
        }
      }
    }
  }

  /* ---- Step 4: Task absorbs matching PR open tab(s) + PR bookmarks + PR history ---- */
  const taskByPrKey = new Map<string, T>();
  const taskByUrlKey = new Map<string, T>();
  for (const taskItem of tasksById.values()) {
    const meta = taskItem.dedupe;
    if (!meta) continue;
    const prKeys = [meta.prKey, ...(meta.extraPrKeys ?? [])].filter((k): k is string => Boolean(k));
    const urlKeys = [meta.urlKey, ...(meta.extraUrlKeys ?? [])].filter((k): k is string => Boolean(k));
    for (const key of prKeys) {
      if (preferTask(taskByPrKey.get(key), taskItem)) taskByPrKey.set(key, taskItem);
    }
    for (const key of urlKeys) {
      if (preferTask(taskByUrlKey.get(key), taskItem)) taskByUrlKey.set(key, taskItem);
    }
  }

  const findTaskForUrl = (meta: PaletteDedupeMeta): T | undefined => {
    if (meta.prKey && taskByPrKey.has(meta.prKey)) return taskByPrKey.get(meta.prKey);
    if (meta.urlKey && taskByUrlKey.has(meta.urlKey)) return taskByUrlKey.get(meta.urlKey);
    return undefined;
  };

  for (const item of items) {
    if (dropped.has(item)) continue;
    const meta = item.dedupe;
    if (!meta) continue;
    if (meta.kind === "tab") {
      const matchedTask = findTaskForUrl(meta);
      if (!matchedTask) continue;
      mergeKeywords(matchedTask, [item.title, meta.url, ...(item.keywords ?? [])]);
      matchedTask.recencyMs = maxRecency(matchedTask.recencyMs, item.recencyMs);
      ensureChip(matchedTask, { label: "Tab", kind: "tab" });
      if (!matchedTask.secondaryAction) {
        const showPr = opts.developerMode ?? matchedTask.dedupe?.showPrBadge ?? true;
        matchedTask.secondaryAction = {
          label: showPr && matchedTask.dedupe?.prNumber ? "Open PR tab" : "Open tab",
          shortLabel: "Open tab ↗",
          shortcut: secondaryShortcut,
          run: item.run,
        };
      }
      if (isAll) {
        dropped.add(item);
        if (matchedTask.dedupe?.canonicalKey) {
          absorbedInto.set(meta.canonicalKey, matchedTask.dedupe.canonicalKey);
        }
      }
    } else if (meta.kind === "bookmark" || meta.kind === "history") {
      const matchedTask = findTaskForUrl(meta);
      if (!matchedTask) continue;
      mergeKeywords(matchedTask, [item.title, meta.url, ...(item.keywords ?? [])]);
      matchedTask.recencyMs = maxRecency(matchedTask.recencyMs, item.recencyMs);
      if (isAll) {
        dropped.add(item);
        if (matchedTask.dedupe?.canonicalKey) {
          absorbedInto.set(meta.canonicalKey, matchedTask.dedupe.canonicalKey);
        }
      }
    }
  }

  /* ---- Step 5: Open tab absorbs same-URL/PR bookmarks & history (`all`); Bookmark absorbs same-URL/PR history (ALWAYS) ---- */
  const tabByUrlKey = new Map<string, T>();
  const tabByPrKey = new Map<string, T>();
  for (const item of items) {
    if (dropped.has(item) || item.dedupe?.kind !== "tab") continue;
    const meta = item.dedupe;
    const preferTab = (existing: T | undefined) => !existing || (Boolean(existing.dedupe?.appId) && !meta.appId);
    if (meta.urlKey && preferTab(tabByUrlKey.get(meta.urlKey))) tabByUrlKey.set(meta.urlKey, item);
    if (meta.prKey && preferTab(tabByPrKey.get(meta.prKey))) tabByPrKey.set(meta.prKey, item);
  }

  const bookmarkByUrlKey = new Map<string, T>();
  const bookmarkByPrKey = new Map<string, T>();
  for (const item of items) {
    if (dropped.has(item) || item.dedupe?.kind !== "bookmark") continue;
    const meta = item.dedupe;
    const matchedTab = (meta.prKey ? tabByPrKey.get(meta.prKey) : undefined) ?? (meta.urlKey ? tabByUrlKey.get(meta.urlKey) : undefined);
    if (matchedTab) {
      mergeKeywords(matchedTab, [item.title, meta.url, ...(item.keywords ?? [])]);
      matchedTab.recencyMs = maxRecency(matchedTab.recencyMs, item.recencyMs);
      matchedTab.bookmarked = true;
      if (isAll) {
        dropped.add(item);
        if (matchedTab.dedupe?.canonicalKey) absorbedInto.set(meta.canonicalKey, matchedTab.dedupe.canonicalKey);
        continue;
      }
    }
    // Deduplicate duplicate bookmarks normalizing to the same URL/PR.
    const dupBookmark =
      (meta.prKey ? bookmarkByPrKey.get(meta.prKey) : undefined) ??
      (meta.urlKey ? bookmarkByUrlKey.get(meta.urlKey) : undefined);
    if (dupBookmark) {
      mergeKeywords(dupBookmark, [item.title, meta.url, ...(item.keywords ?? [])]);
      dupBookmark.recencyMs = maxRecency(dupBookmark.recencyMs, item.recencyMs);
      dropped.add(item);
      if (dupBookmark.dedupe?.canonicalKey) absorbedInto.set(meta.canonicalKey, dupBookmark.dedupe.canonicalKey);
      continue;
    }
    if (meta.urlKey) bookmarkByUrlKey.set(meta.urlKey, item);
    if (meta.prKey) bookmarkByPrKey.set(meta.prKey, item);
  }

  const historyByUrlKey = new Map<string, T>();
  const historyByPrKey = new Map<string, T>();
  for (const item of items) {
    if (dropped.has(item) || item.dedupe?.kind !== "history") continue;
    const meta = item.dedupe;
    const matchedTab = (meta.prKey ? tabByPrKey.get(meta.prKey) : undefined) ?? (meta.urlKey ? tabByUrlKey.get(meta.urlKey) : undefined);
    if (matchedTab) {
      mergeKeywords(matchedTab, [item.title, meta.url, ...(item.keywords ?? [])]);
      matchedTab.recencyMs = maxRecency(matchedTab.recencyMs, item.recencyMs);
      if (isAll) {
        dropped.add(item);
        if (matchedTab.dedupe?.canonicalKey) absorbedInto.set(meta.canonicalKey, matchedTab.dedupe.canonicalKey);
        continue;
      }
    }
    const matchedBookmark =
      (meta.prKey ? bookmarkByPrKey.get(meta.prKey) : undefined) ??
      (meta.urlKey ? bookmarkByUrlKey.get(meta.urlKey) : undefined);
    if (matchedBookmark) {
      mergeKeywords(matchedBookmark, [item.title, meta.url, ...(item.keywords ?? [])]);
      matchedBookmark.recencyMs = maxRecency(matchedBookmark.recencyMs, item.recencyMs);
      dropped.add(item);
      if (matchedBookmark.dedupe?.canonicalKey) absorbedInto.set(meta.canonicalKey, matchedBookmark.dedupe.canonicalKey);
      continue;
    }
    const dupHistory =
      (meta.prKey ? historyByPrKey.get(meta.prKey) : undefined) ??
      (meta.urlKey ? historyByUrlKey.get(meta.urlKey) : undefined);
    if (dupHistory) {
      mergeKeywords(dupHistory, [item.title, meta.url, ...(item.keywords ?? [])]);
      dupHistory.recencyMs = maxRecency(dupHistory.recencyMs, item.recencyMs);
      dropped.add(item);
      if (dupHistory.dedupe?.canonicalKey) absorbedInto.set(meta.canonicalKey, dupHistory.dedupe.canonicalKey);
      continue;
    }
    if (meta.urlKey) historyByUrlKey.set(meta.urlKey, item);
    if (meta.prKey) historyByPrKey.set(meta.prKey, item);
  }

  /* ---- Step 6: Normalize Task chips & flow `nav:` recency during non-empty search ---- */
  const surviving = items.filter((item) => !dropped.has(item));
  const byCanonical = new Map<string, T>();
  for (const item of surviving) {
    if (item.dedupe?.kind === "task") {
      const showPr = opts.developerMode ?? item.dedupe.showPrBadge ?? true;
      normalizeTaskChips(item, showPr);
    }
    if (item.dedupe?.canonicalKey && !byCanonical.has(item.dedupe.canonicalKey)) {
      byCanonical.set(item.dedupe.canonicalKey, item);
    }
  }

  if (hasQuery) {
    for (const nav of navItems) {
      const destKey = nav.dedupe?.canonicalKey;
      if (!destKey) continue;
      const resolved = resolveKey(destKey, absorbedInto);
      const target = byCanonical.get(resolved);
      if (!target) continue;
      // Gentle tie-breaker recency (within 7-day tier = +3%) so recently visited items win close calls
      // without overriding stronger exact/prefix title matches.
      const syntheticRecency = nav.recencyMs ?? (now - 2 * 86_400_000 - (nav.dedupe?.navRank ?? 0) * 60_000);
      target.recencyMs = maxRecency(target.recencyMs, syntheticRecency);
    }
  }

  return { items: surviving, absorbedInto };
}

/* ------------------------------------------------------------------------ */
/* Empty-query landing sections ("Jump back in")                            */
/* ------------------------------------------------------------------------ */

export interface LandingOptions {
  developerMode?: boolean;
  now?: number;
  secondaryShortcut?: string;
}

/**
 * Empty-query `All` landing view: "Jump back in", "Waiting on you", "Recent chats", "Recent tasks",
 * and "Quick actions & navigate". Deduplicates across all entity sections by canonical destination key
 * so no task, chat, project, or tab ever repeats across sections.
 */
export function buildLandingSections<T extends DedupeablePaletteItem>(
  rawItems: readonly T[],
  opts: LandingOptions = {},
): PaletteSection<T>[] {
  const { items: deduped, absorbedInto } = dedupePaletteItems(rawItems, {
    ...opts,
    category: "all",
    query: "",
  });

  const navItems = rawItems
    .filter((item) => item.dedupe?.kind === "nav")
    .sort((a, b) => (a.dedupe?.navRank ?? 0) - (b.dedupe?.navRank ?? 0))
    .map(cloneItem);

  const canonicalOf = (item: DedupeablePaletteItem): string =>
    resolveKey(item.dedupe?.canonicalKey ?? item.key, absorbedInto);

  const seenEntities = new Set<string>();

  // 1. Jump back in: recently visited + open tabs, deduped by canonical entity key.
  const openTabs = deduped
    .filter((item) => item.category === "tabs")
    .sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0));

  const jump: T[] = [];
  for (const candidate of [...navItems, ...openTabs]) {
    if (jump.length >= 5) break;
    const entity = canonicalOf(candidate);
    if (seenEntities.has(entity)) continue;
    seenEntities.add(entity);
    jump.push(candidate);
  }

  // 2. Waiting on you (pending secret requests).
  const waiting: T[] = [];
  for (const item of deduped.filter((row) => row.group === "Waiting on you")) {
    if (waiting.length >= 3) break;
    const entity = canonicalOf(item);
    if (seenEntities.has(entity)) continue;
    seenEntities.add(entity);
    waiting.push(item);
  }

  // 3. Recent chats (standalone non-archived chats + projects with recent canonical chat), excluding anything already in Jump back in.
  const chatCandidates = deduped
    .filter(
      (item) =>
        (item.dedupe?.kind === "thread" && item.group === "Chats" && (item.boost ?? 0) > -6) ||
        (item.dedupe?.kind === "project" && Boolean(item.dedupe.threadId) && Boolean(item.recencyMs)),
    )
    .sort((a, b) => (b.recencyMs ?? 0) - (a.recencyMs ?? 0));

  const chats: T[] = [];
  for (const item of chatCandidates) {
    if (chats.length >= 4) break;
    const entity = canonicalOf(item);
    if (seenEntities.has(entity)) continue;
    seenEntities.add(entity);
    chats.push(item);
  }

  // 4. Recent tasks (active tasks), excluding anything already in Jump back in.
  const taskCandidates = deduped
    .filter((item) => item.dedupe?.kind === "task" && (item.boost ?? 0) >= 0)
    .sort((a, b) => (b.recencyMs ?? 0) - (a.recencyMs ?? 0));

  const tasks: T[] = [];
  for (const item of taskCandidates) {
    if (tasks.length >= 4) break;
    const entity = canonicalOf(item);
    if (seenEntities.has(entity)) continue;
    seenEntities.add(entity);
    tasks.push(item);
  }

  // 5. Quick actions & navigate.
  const quick = deduped.filter((item) => item.quick);

  return [
    { title: "Jump back in", items: jump },
    { title: "Waiting on you", items: waiting },
    { title: "Recent chats", items: chats },
    { title: "Recent tasks", items: tasks },
    { title: "Quick actions & navigate", items: quick },
  ].filter((section) => section.items.length > 0);
}
