import type { AgentRun, ChatUi, ThreadId, ThreadMessage } from "@helm/protocol";
import { chats, pod } from "./helm";
import { messagePage, runPage } from "./tool-preview";

const FRESH_MS = 3_000;
const MAX_WARM = 24;

interface WarmThread {
  at: number;
  revision: number;
  messages?: ThreadMessage[];
  runs?: AgentRun[];
  uis?: ChatUi[];
}

const warm = new Map<string, WarmThread>();
const inFlight = new Map<string, Promise<void>>();

function touchWarm(threadId: ThreadId, patch: Partial<WarmThread>, revision: number): WarmThread {
  const prev = warm.get(threadId);
  const next: WarmThread = {
    at: Date.now(),
    revision,
    ...(prev?.revision === revision ? prev : {}),
    ...patch,
  };
  warm.delete(threadId);
  warm.set(threadId, next);
  while (warm.size > MAX_WARM) {
    const oldest = warm.keys().next().value;
    if (oldest !== undefined) warm.delete(oldest);
    else break;
  }
  return next;
}

/**
 * Prefetch a chat's first page of messages, runs, and inline UIs on `onPressIn` so that by the
 * time the native stack transition paints its first frame (~80-150 ms later), `chats` already
 * holds the messages in SQLite and RAM. Safe to call repeatedly; deduplicated and throttled.
 */
export function prefetchThread(threadId: ThreadId): void {
  const snap = pod.getSnapshot();
  const existing = warm.get(threadId);
  if (existing && existing.revision === snap.revision && Date.now() - existing.at < FRESH_MS) {
    return;
  }

  // Synchronously warm RAM from local SQLite if not yet held.
  if (!existing || existing.revision !== snap.revision) {
    const cachedMsgs = chats.messages(threadId);
    const cachedRuns = chats.threadRuns(threadId);
    const cachedUis = chats.uis(threadId);
    touchWarm(threadId, {
      ...(cachedMsgs.length ? { messages: cachedMsgs } : {}),
      ...(cachedRuns.length ? { runs: cachedRuns } : {}),
      ...(cachedUis.length ? { uis: cachedUis } : {}),
    }, snap.revision);
  }

  if (snap.state !== "online") return;
  const key = `${snap.revision}:${threadId}`;
  if (inFlight.has(key)) return;

  const revision = snap.revision;
  const job = Promise.all([
    pod.rpc("threads.messages", messagePage(threadId)).then((page) => {
      if (pod.getSnapshot().revision !== revision) return;
      chats.savePage(threadId, page.items);
      touchWarm(threadId, { messages: page.items }, revision);
    }).catch(() => undefined),
    pod.rpc("runs.list", runPage(threadId)).then((page) => {
      if (pod.getSnapshot().revision !== revision) return;
      chats.saveRuns(page.items);
      touchWarm(threadId, { runs: page.items }, revision);
    }).catch(() => undefined),
    pod.callSystem("chats.uis", { threadId, includePayloads: true }).then((result) => {
      if (pod.getSnapshot().revision !== revision) return;
      chats.saveUis(result.items);
      touchWarm(threadId, { uis: result.items }, revision);
    }).catch(() => undefined),
  ]).then(() => undefined).finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, job);
}

/** Read prefetched messages if warm for the current pod revision. */
export function getPrefetchedMessages(threadId: ThreadId): ThreadMessage[] | undefined {
  const entry = warm.get(threadId);
  if (!entry || entry.revision !== pod.getSnapshot().revision) return undefined;
  return entry.messages;
}

/** Clear prefetch cache (tests / pod reset). */
export function clearPrefetchCache(): void {
  warm.clear();
  inFlight.clear();
}
