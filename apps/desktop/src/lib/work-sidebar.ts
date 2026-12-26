import { isTerminalRunStatus, type AgentRun, type PodBrowserTab, type SecretRequest, type T3CodeWatch, type Thread, type ThreadId, type WebApp } from "@helm/protocol";
import { sortTabs } from "./browser";
import { hiddenAttachedThreadIds, type AttachedChatRecord, type AttachedChatsMap } from "./attached-chats";
import { resolveOpenChatTabs } from "./open-chat-tabs";
import { waitingT3ThreadIds } from "./t3-watches";

export type SidebarWorkItem =
  | { kind: "tab"; tab: PodBrowserTab }
  | { kind: "chat"; thread: Thread }
  | { kind: "draft" };

export interface SidebarWorkState {
  browserTabs: readonly PodBrowserTab[];
  webApps: readonly Pick<WebApp, "id">[];
  threads: readonly Thread[];
  openChatTabs: readonly ThreadId[];
  threadId?: ThreadId;
  chatDraft?: boolean;
  runs: readonly Pick<AgentRun, "threadId" | "status">[];
  secretRequests: readonly Pick<SecretRequest, "threadId" | "taskId" | "status" | "createdAt">[];
  attachedChats: AttachedChatsMap;
  /** Pinned top-bar project IDs (optional: keeps canonical project threads from duplicating top-bar tiles unless open). */
  pinnedProjectIds?: ReadonlySet<string>;
}

/**
 * Resolve the two cleanly labeled sidebar lists (`Tabs` + `Chats`) AND the unified top-to-bottom
 * `visibleRows` array that `⌃1–9` and `⌥⌘↑/↓` operate on seamlessly.
 */
export function resolveSidebarWorkItems(
  state: SidebarWorkState,
  opts: { tabsCollapsed?: boolean; chatsCollapsed?: boolean } = {},
): {
  tabs: PodBrowserTab[];
  chats: Thread[];
  hasDraft: boolean;
  visibleRows: SidebarWorkItem[];
  hiddenAttachedIds: Set<ThreadId>;
} {
  const tabs = sortTabs(state.browserTabs.filter((tab) => !tab.appId));
  const hiddenAttachedIds = hiddenAttachedThreadIds(
    state.attachedChats,
    state.browserTabs,
    state.webApps,
    state.runs,
    state.secretRequests,
  );

  // Filter eligible threads for the active `Chats` list (exclude attached tab/app chats so they never appear twice).
  const eligibleThreads = state.threads.filter((thread) => !hiddenAttachedIds.has(thread.id));
  const byId = new Map(eligibleThreads.map((thread) => [thread.id, thread]));
  const activeStandaloneId = state.threadId && byId.has(state.threadId) ? state.threadId : undefined;
  const openIds = resolveOpenChatTabs(state.openChatTabs, eligibleThreads, activeStandaloneId, Boolean(state.chatDraft));
  const chats = openIds
    .map((id) => byId.get(id))
    .filter((thread): thread is Thread => !!thread && (!thread.projectId || !state.pinnedProjectIds?.has(thread.projectId) || thread.id === activeStandaloneId));

  // Ensure any live/waiting unattached standalone thread surfaces in `Chats` so running work is visible.
  const listedIds = new Set(chats.map((chat) => chat.id));
  for (const thread of eligibleThreads) {
    if (listedIds.has(thread.id)) continue;
    if (thread.status === "archived" || thread.handoff || thread.kind === "system_internal") continue;
    if (thread.projectId && state.pinnedProjectIds?.has(thread.projectId)) continue;
    const live = state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status));
    const waiting = state.secretRequests.some((req) => req.status === "pending" && (req.threadId === thread.id || (!!thread.taskId && req.taskId === thread.taskId)));
    if (live || waiting) {
      chats.unshift(thread);
      listedIds.add(thread.id);
    }
  }

  const hasDraft = Boolean(state.chatDraft);
  const visibleRows: SidebarWorkItem[] = [
    ...(opts.tabsCollapsed ? [] : tabs.map((tab): SidebarWorkItem => ({ kind: "tab", tab }))),
    ...(opts.chatsCollapsed ? [] : chats.map((thread): SidebarWorkItem => ({ kind: "chat", thread }))),
    ...(!opts.chatsCollapsed && hasDraft ? [{ kind: "draft" as const }] : []),
  ];

  return { tabs, chats, hasDraft, visibleRows, hiddenAttachedIds };
}

/**
 * Find the current index inside `visibleRows` (or -1 if a Top Place like Board / Slack is active).
 */
export function activeSidebarWorkIndex(
  visibleRows: readonly SidebarWorkItem[],
  state: { section: string; activeBrowserTabId?: number; threadId?: ThreadId; chatDraft?: boolean },
): number {
  if (state.section === "browser" && state.activeBrowserTabId !== undefined) {
    return visibleRows.findIndex((item) => item.kind === "tab" && item.tab.tabId === state.activeBrowserTabId);
  }
  if (state.section === "agents") {
    if (state.chatDraft) return visibleRows.findIndex((item) => item.kind === "draft");
    if (state.threadId) return visibleRows.findIndex((item) => item.kind === "chat" && item.thread.id === state.threadId);
  }
  return -1;
}

/** Step up (-1) or down (+1) through `visibleRows` cleanly, wrapping around. */
export function stepSidebarWorkItem(
  visibleRows: readonly SidebarWorkItem[],
  currentIndex: number,
  delta: 1 | -1,
): SidebarWorkItem | undefined {
  if (!visibleRows.length) return undefined;
  if (currentIndex < 0) return delta === 1 ? visibleRows[0] : visibleRows.at(-1);
  return visibleRows[(currentIndex + delta + visibleRows.length) % visibleRows.length];
}

/**
 * Direct 1-chord sidebar modifier: `Control` (`⌃1–9`) on macOS (safe in text fields and off by default in
 * Mission Control), `Alt` (`Alt+1–9`) on Windows/Linux (where `Ctrl+1–9` drives the fixed top bar).
 */
export const sidebarNumberModifierKey = (mac: boolean): "Control" | "Alt" => (mac ? "Control" : "Alt");

export function isSidebarNumberShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean },
  mac: boolean,
): number | undefined {
  if (event.shiftKey) return undefined;
  const active = mac
    ? event.ctrlKey && !event.metaKey && !event.altKey
    : event.altKey && !event.ctrlKey && !event.metaKey;
  if (!active) return undefined;
  const n = Number(event.key);
  return Number.isInteger(n) && n >= 1 && n <= 9 ? n - 1 : undefined;
}

export function sidebarModifierHeldAfter(
  event: { type: string; key: string; ctrlKey: boolean; altKey?: boolean; metaKey: boolean },
  mac: boolean,
): boolean {
  const keyName = sidebarNumberModifierKey(mac);
  const altKey = Boolean(event.altKey);
  if (event.type === "keyup" && event.key === keyName) return false;
  if (event.type === "keydown" && event.key === keyName) {
    return mac ? !event.metaKey && !altKey : !event.ctrlKey && !event.metaKey;
  }
  return mac ? event.ctrlKey && !event.metaKey && !altKey : altKey && !event.ctrlKey && !event.metaKey;
}

/** `⌥⌘↑` / `⌥⌘↓` or `⇧⌘[` / `⇧⌘]` on macOS (Alt+Ctrl+↑/↓ or Ctrl+Shift+[/] elsewhere): step through Tabs & Chats. */
export function sidebarStepDelta(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): 1 | -1 | undefined {
  const primary = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary) return undefined;
  if (event.altKey && !event.shiftKey) {
    if (event.key === "ArrowUp") return -1;
    if (event.key === "ArrowDown") return 1;
  }
  if (event.shiftKey && !event.altKey) {
    if (event.key === "[" || event.key === "{") return -1;
    if (event.key === "]" || event.key === "}") return 1;
  }
  return undefined;
}

/** `⇧⌘U` (macOS) / `Ctrl+Shift+U` (elsewhere): jump straight to the next waiting item. */
export function isNextWaitingShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): boolean {
  if (event.altKey || !event.shiftKey || event.key.toLowerCase() !== "u") return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export interface WaitingSummary {
  count: number;
  targets: { threadId: ThreadId; attached?: AttachedChatRecord }[];
}

/** Collect every thread currently waiting on owner input (pending secrets + waiting T3 watches in dev mode). */
export function collectWaitingTargets(state: {
  threads: readonly Thread[];
  secretRequests: readonly Pick<SecretRequest, "threadId" | "taskId" | "status" | "createdAt">[];
  t3Watches?: readonly T3CodeWatch[];
  attachedChats: AttachedChatsMap;
  developerMode?: boolean;
}): WaitingSummary {
  const seen = new Set<ThreadId>();
  const targets: { threadId: ThreadId; attached?: AttachedChatRecord }[] = [];
  const attachedByThread = new Map<ThreadId, AttachedChatRecord>();
  for (const rec of Object.values(state.attachedChats)) {
    for (const id of rec.threadIds) attachedByThread.set(id, rec);
  }
  const add = (threadId: ThreadId) => {
    if (seen.has(threadId)) return;
    seen.add(threadId);
    const attached = attachedByThread.get(threadId);
    targets.push({ threadId, ...(attached && { attached }) });
  };

  const pending = [...state.secretRequests]
    .filter((req) => req.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const req of pending) {
    const thread = state.threads.find((t) => t.id === req.threadId)
      ?? (req.taskId ? state.threads.find((t) => t.taskId === req.taskId && t.status !== "archived") : undefined);
    if (thread) add(thread.id);
  }
  if (state.developerMode && state.t3Watches?.length) {
    for (const id of waitingT3ThreadIds({ t3Watches: state.t3Watches })) add(id);
  }
  return { count: targets.length, targets };
}
