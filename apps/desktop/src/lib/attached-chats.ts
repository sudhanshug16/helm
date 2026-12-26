import { isTerminalRunStatus, type AgentRun, type PodBrowserTab, type SecretRequest, type ThreadId, type WebApp } from "@helm/protocol";

export type AttachedTargetKind = "tab" | "app" | "studio";
export type AttachedTargetKey = `tab:${number}` | `app:${string}` | `studio:${string}`;

export interface AttachedChatRecord {
  targetKey: AttachedTargetKey;
  kind: AttachedTargetKind;
  tabId?: number;
  appId?: string;
  studioAppId?: string;
  /** Currently active attached thread in the right-hand Ask Helm side pane for this tab/app. */
  threadId: ThreadId;
  /** All attached threads created on this tab/app (oldest → newest), for switching or `+ New`. */
  threadIds: ThreadId[];
  /** Whether the right-hand Ask Helm side pane is currently open for this tab/app. */
  paneOpen: boolean;
  /** Last known source URL (so reopening a chat after the tab closes can offer "Reopen page"). */
  sourceUrl?: string;
  /** Last known human-readable title (`PR #842`, `Slack`, Studio App name…). */
  sourceTitle?: string;
  updatedAt: number;
}

export type AttachedChatsMap = Record<AttachedTargetKey, AttachedChatRecord>;

export const ATTACHED_CHATS_STORAGE_KEY = "helm.attachedChats.v1";

export const attachedKeyForTab = (tabId: number): AttachedTargetKey => `tab:${tabId}`;
export const attachedKeyForApp = (appId: string): AttachedTargetKey => `app:${appId}`;
export const attachedKeyForStudio = (studioAppId: string): AttachedTargetKey => `studio:${studioAppId}`;

/** Minimum remaining webpage width before opening Ask Helm auto-hides the persistent sidebar. */
export const ASK_PANE_MIN_CONTENT_WIDTH = 780;

export function shouldAutoHideSidebarForAsk(viewportWidth: number, sidebarWidth: number, askWidth: number): boolean {
  return viewportWidth > 0 && viewportWidth - sidebarWidth - askWidth < ASK_PANE_MIN_CONTENT_WIDTH;
}

export function readAttachedChats(): AttachedChatsMap {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(ATTACHED_CHATS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: AttachedChatsMap = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      const rec = val as Record<string, unknown>;
      if ((rec.kind !== "tab" && rec.kind !== "app" && rec.kind !== "studio") || typeof rec.threadId !== "string") continue;
      const targetKey = key as AttachedTargetKey;
      const rawIds = Array.isArray(rec.threadIds)
        ? rec.threadIds.filter((id): id is ThreadId => typeof id === "string" && id.length > 0)
        : [];
      const threadIds = rawIds.includes(rec.threadId as ThreadId) ? rawIds : [...rawIds, rec.threadId as ThreadId];
      out[targetKey] = {
        targetKey,
        kind: rec.kind,
        ...(typeof rec.tabId === "number" && { tabId: rec.tabId }),
        ...(typeof rec.appId === "string" && { appId: rec.appId }),
        ...(typeof rec.studioAppId === "string" && { studioAppId: rec.studioAppId }),
        threadId: rec.threadId as ThreadId,
        threadIds,
        paneOpen: rec.paneOpen === true,
        ...(typeof rec.sourceUrl === "string" && { sourceUrl: rec.sourceUrl }),
        ...(typeof rec.sourceTitle === "string" && { sourceTitle: rec.sourceTitle }),
        updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function writeAttachedChats(map: AttachedChatsMap): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(ATTACHED_CHATS_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    /* ignore storage errors */
  }
}

export interface AttachThreadInput {
  targetKey: AttachedTargetKey;
  kind: AttachedTargetKind;
  tabId?: number;
  appId?: string;
  studioAppId?: string;
  threadId: ThreadId;
  openPane?: boolean;
  sourceUrl?: string;
  sourceTitle?: string;
  now?: number;
}

/** Attach `threadId` to `targetKey` (deduped across targets), opening its Ask Helm side pane by default. */
export function attachThreadToTargetRecord(map: AttachedChatsMap, input: AttachThreadInput): AttachedChatsMap {
  const next: AttachedChatsMap = {};
  for (const [key, rec] of Object.entries(map) as [AttachedTargetKey, AttachedChatRecord][]) {
    if (key === input.targetKey) continue;
    if (!rec.threadIds.includes(input.threadId)) {
      next[key] = rec;
      continue;
    }
    const remaining = rec.threadIds.filter((id) => id !== input.threadId);
    if (remaining.length > 0) {
      next[key] = {
        ...rec,
        threadIds: remaining,
        threadId: rec.threadId === input.threadId ? remaining.at(-1)! : rec.threadId,
      };
    }
  }
  const existing = map[input.targetKey];
  const threadIds = existing
    ? (existing.threadIds.includes(input.threadId) ? existing.threadIds : [...existing.threadIds, input.threadId])
    : [input.threadId];
  next[input.targetKey] = {
    targetKey: input.targetKey,
    kind: input.kind,
    ...(input.tabId !== undefined ? { tabId: input.tabId } : existing?.tabId !== undefined ? { tabId: existing.tabId } : {}),
    ...(input.appId !== undefined ? { appId: input.appId } : existing?.appId !== undefined ? { appId: existing.appId } : {}),
    ...(input.studioAppId !== undefined ? { studioAppId: input.studioAppId } : existing?.studioAppId !== undefined ? { studioAppId: existing.studioAppId } : {}),
    threadId: input.threadId,
    threadIds,
    paneOpen: input.openPane ?? true,
    ...(input.sourceUrl !== undefined ? { sourceUrl: input.sourceUrl } : existing?.sourceUrl !== undefined ? { sourceUrl: existing.sourceUrl } : {}),
    ...(input.sourceTitle !== undefined ? { sourceTitle: input.sourceTitle } : existing?.sourceTitle !== undefined ? { sourceTitle: existing.sourceTitle } : {}),
    updatedAt: input.now ?? Date.now(),
  };
  return next;
}

/** Detach `threadId` from its tab/app ("Open as chat") so it becomes a standalone chat in `Chats`. */
export function detachThreadRecord(map: AttachedChatsMap, threadId: ThreadId): { next: AttachedChatsMap; detached?: AttachedChatRecord } {
  const next: AttachedChatsMap = {};
  let detached: AttachedChatRecord | undefined;
  for (const [key, rec] of Object.entries(map) as [AttachedTargetKey, AttachedChatRecord][]) {
    if (!rec.threadIds.includes(threadId)) {
      next[key] = rec;
      continue;
    }
    detached = rec;
    const remaining = rec.threadIds.filter((id) => id !== threadId);
    if (remaining.length > 0) {
      next[key] = {
        ...rec,
        threadIds: remaining,
        threadId: rec.threadId === threadId ? remaining.at(-1)! : rec.threadId,
        paneOpen: rec.threadId === threadId ? false : rec.paneOpen,
      };
    }
  }
  return { next, ...(detached && { detached }) };
}

export function setAttachedPaneOpenRecord(map: AttachedChatsMap, targetKey: AttachedTargetKey, open: boolean): AttachedChatsMap {
  const rec = map[targetKey];
  if (!rec || rec.paneOpen === open) return map;
  return { ...map, [targetKey]: { ...rec, paneOpen: open } };
}

export function selectAttachedThreadRecord(map: AttachedChatsMap, targetKey: AttachedTargetKey, threadId: ThreadId): AttachedChatsMap {
  const rec = map[targetKey];
  if (!rec) return map;
  const threadIds = rec.threadIds.includes(threadId) ? rec.threadIds : [...rec.threadIds, threadId];
  return { ...map, [targetKey]: { ...rec, threadId, threadIds, paneOpen: true, updatedAt: Date.now() } };
}

/** Find which tab / web app / studio app currently owns `threadId`, if any. */
export function findAttachedRecordForThread(map: AttachedChatsMap, threadId: ThreadId): AttachedChatRecord | undefined {
  for (const rec of Object.values(map)) {
    if (rec.threadIds.includes(threadId)) return rec;
  }
  return undefined;
}

/** Whether `threadId` currently has a live agent run or pending secure-input request. */
export function isThreadActiveOrWaiting(
  threadId: ThreadId,
  runs: readonly Pick<AgentRun, "threadId" | "status">[],
  secretRequests: readonly Pick<SecretRequest, "threadId" | "status">[],
): boolean {
  if (runs.some((run) => run.threadId === threadId && !isTerminalRunStatus(run.status))) return true;
  if (secretRequests.some((req) => req.threadId === threadId && req.status === "pending")) return true;
  return false;
}

/**
 * Threads that should stay hidden from the left sidebar's `Chats` list because they live inside an attached
 * tab, Web App, or Studio App side pane (avoiding showing the same conversation twice).
 *
 * Still 100% searchable in `⌘P` and visible in `Chat history`!
 * If a browser tab was closed while its attached thread is still working or waiting, it is NOT hidden so
 * it immediately surfaces in `Chats` instead of being orphaned.
 */
export function hiddenAttachedThreadIds(
  map: AttachedChatsMap,
  openTabs: readonly Pick<PodBrowserTab, "tabId" | "appId">[],
  webApps: readonly Pick<WebApp, "id">[],
  runs: readonly Pick<AgentRun, "threadId" | "status">[],
  secretRequests: readonly Pick<SecretRequest, "threadId" | "status">[],
): Set<ThreadId> {
  const openTabIds = new Set(openTabs.map((tab) => tab.tabId));
  const openAppIds = new Set(webApps.map((app) => app.id));
  const hidden = new Set<ThreadId>();
  for (const rec of Object.values(map)) {
    const ownerAlive = rec.kind === "tab"
      ? (rec.tabId !== undefined && openTabIds.has(rec.tabId))
      : rec.kind === "app"
        ? (rec.appId !== undefined && openAppIds.has(rec.appId))
        : true; // Studio apps remain persistent on the pod.
    for (const id of rec.threadIds) {
      if (ownerAlive) {
        hidden.add(id);
      } else if (!isThreadActiveOrWaiting(id, runs, secretRequests)) {
        // Tab closed & agent idle: lives in Chat history, not cluttering active Chats.
        hidden.add(id);
      }
    }
  }
  return hidden;
}

/**
 * Clean up attached chats when a regular browser tab is closed:
 * - Threads with an active run or waiting input are promoted (detached) so they move into `Chats` marked working/waiting.
 * - Idle threads stay archived in `Chat history` (detached from the closed tab, preserving `sourceTitle`/`sourceUrl` info via return value).
 */
export function handleAttachedTabClosed(
  map: AttachedChatsMap,
  tabId: number,
  runs: readonly Pick<AgentRun, "threadId" | "status">[],
  secretRequests: readonly Pick<SecretRequest, "threadId" | "status">[],
): { next: AttachedChatsMap; promotedThreadIds: ThreadId[]; savedThreadIds: ThreadId[]; sourceTitle?: string } {
  const key = attachedKeyForTab(tabId);
  const rec = map[key];
  if (!rec) return { next: map, promotedThreadIds: [], savedThreadIds: [] };
  const next = { ...map };
  delete next[key];
  const promotedThreadIds: ThreadId[] = [];
  const savedThreadIds: ThreadId[] = [];
  for (const id of rec.threadIds) {
    if (isThreadActiveOrWaiting(id, runs, secretRequests)) promotedThreadIds.push(id);
    else savedThreadIds.push(id);
  }
  return { next, promotedThreadIds, savedThreadIds, ...(rec.sourceTitle && { sourceTitle: rec.sourceTitle }) };
}
