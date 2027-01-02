import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PropsWithChildren } from "react";
import { Alert, AppState } from "react-native";
import { useRootNavigationState, useRouter, type Href } from "expo-router";
import {
  runOnOf,
  type AgentRun, type MessageId, type PodId, type RunOn, type SecretRequest, type Thread, type ThreadId, type ThreadStatus,
} from "@helm/protocol";
import { clearFeedBlockCache } from "../components/chat/feed-blocks";
import { clearThreadScrollPositions } from "../components/chat/feed-scroll";
import { AndroidBridge, type BridgeSnapshot } from "./android-bridge";
import { ChatStore } from "./chat-store";
import { ChatSync } from "./chat-sync";
import { purgeMobileCompanyData, type MobileCompanyPurgeReason } from "./company-data";
import { outboxFiles } from "./device-files";
import { DictationController, type DictationSnapshot } from "./dictation";
import { reconcileArray, sameValue } from "./equality";
import { openDb } from "./open-db";
import { ChatOutbox, type OutboxEntry } from "./outbox";
import { PodClient, type PendingTask, type PodSnapshot, type PodState, type SavedPod } from "./pod-client";
import {
  HelmStreamStore, runPause, threadIdsReader, threadRunReader, threadSecretsReader, useThreadLive as useStoreThreadLive,
  type Badges, type LiveStream, type StreamSnapshot, type ThreadLive, type ThreadRunState,
} from "./stream-store";
import { ThemeProvider } from "./theme";
import { ThreadDataCache, type ThreadDataSnapshot } from "./thread-cache";
import { THREAD_LIST_LIMIT } from "./thread-list";
import { watchThread } from "./thread-watch";

const pod = new PodClient();
const bridge = new AndroidBridge(pod);
/** Chats on this phone's disk. */
const chats = new ChatStore(openDb());
const chatSync = new ChatSync(pod, chats, (runs) => runs.forEach((run) => streamStore.handle({ type: "run.updated", run })));
pod.known = () => chatSync.known();
const streamStore: HelmStreamStore = new HelmStreamStore(chatSync, undefined, undefined, () => chats.cursor()
  && { threads: chats.threads("active", THREAD_LIST_LIMIT), runs: chats.runs() });
const threadCache = new ThreadDataCache(pod, chats, chatSync);
const outbox = new ChatOutbox(pod, chats, outboxFiles(pod));
const dictation = new DictationController(pod, bridge);
let initialized: Promise<void> | undefined;

/** Purge caches and stores on this phone (disk + memory) via the single canonical list. */
export function purgeCompanyDataOnPhone(reason: MobileCompanyPurgeReason, podUrl?: string, meshKey?: string): Promise<void> {
  return purgeMobileCompanyData({
    reason,
    podUrl: podUrl ?? (pod.getSnapshot().url || undefined),
    ...(meshKey !== undefined ? { meshKey } : {}),
    pod,
    chats,
    outbox,
    threadCache,
    streamStore,
    bridge,
    dictation,
  });
}

chats.setScopeProvider(() => pod.meshKey());
pod.onPurgeCompanyData = (reason, podUrl, meshKey) => purgeCompanyDataOnPhone(reason, podUrl, meshKey);
pod.countUnsentForMesh = (meshKey) => outbox.getEntriesForMesh(meshKey).length;
pod.onMeshMigrate = (fromMesh, toMesh) => {
  chats.migrateScope(fromMesh, toMesh);
  outbox.migrateMesh(fromMesh, toMesh);
};
pod.onLegacyUnscopedMesh = (meshKey) => {
  outbox.claimUnscoped(meshKey);
};
pod.onMeshSwitch = () => {
  threadCache.clear();
  streamStore.clearAll();
  outbox.refreshMesh();
  clearFeedBlockCache();
  clearThreadScrollPositions();
  void import("../components/chat/MarkdownText").then((m) => m.clearMarkdownCache()).catch(() => undefined);
  void import("../components/chat/Transcript").then((m) => m.clearTranscriptCache()).catch(() => undefined);
  void bridge.clearSessionData({ full: false }).catch(() => undefined);
};

export { pod, bridge, chats, chatSync, outbox, streamStore, dictation, threadCache };
export type { ThreadDataSnapshot, ThreadRunState };
export const errorText = (error: unknown) => error instanceof Error ? error.message : "Something went wrong";

/** Pause Android forwarding while the active pod changes, then re-point it at the new pod. */
export async function changePod(task: () => Promise<unknown>) {
  await bridge.pauseForwarding();
  try {
    await task();
  } finally {
    await bridge.syncForwarding().catch(() => undefined);
    bridge.setForeground(AppState.currentState === "active");
  }
}

/* ------------------------------------------------------------------------ */
/* Launch reasons (Quick Settings tile / voice keyboard)                    */
/* ------------------------------------------------------------------------ */

export type OpenReason = "voiceOverlay" | "voiceSetup";
let pendingOpenReason: OpenReason | undefined;
const openReasonListeners = new Set<() => void>();
const setOpenReason = (reason: OpenReason | undefined) => {
  pendingOpenReason = reason;
  openReasonListeners.forEach((listener) => listener());
};
const subscribeOpenReason = (listener: () => void) => {
  openReasonListeners.add(listener);
  return () => { openReasonListeners.delete(listener); };
};
const getOpenReason = () => pendingOpenReason;

async function checkOpenReason() {
  const reason = await bridge.consumeOpenReason().catch(() => null);
  if (reason === "voiceOverlay" || reason === "voiceSetup") setOpenReason(reason);
}

/** Pending launch reason (cleared once `HelmOpenReasonHandler` routes it). */
export function useOpenReason(): OpenReason | undefined {
  return useSyncExternalStore(subscribeOpenReason, getOpenReason, getOpenReason);
}

export const VOICE_ROUTE = "/voice" as Href;

/**
 * Routes launch reasons once navigation is ready; renders nothing. Starts the floating bubble for the tile and
 * falls back to the Voice screen when it cannot start.
 */
function HelmOpenReasonHandler() {
  const router = useRouter();
  const navigation = useRootNavigationState();
  const reason = useOpenReason();
  const ready = Boolean(navigation?.key);
  useEffect(() => {
    if (!reason || !ready) return;
    setOpenReason(undefined);
    void (async () => {
      if (reason === "voiceOverlay") {
        const started = await bridge.startVoiceOverlay().catch(() => ({ ok: false }));
        if (started.ok) return;
      }
      try { router.push(VOICE_ROUTE); } catch { /* Route unavailable in this build. */ }
    })();
  }, [reason, ready, router]);
  return null;
}

/* ------------------------------------------------------------------------ */
/* Session                                                                  */
/* ------------------------------------------------------------------------ */

function syncPodDependents(online: boolean) {
  void bridge.syncForwarding().catch(() => undefined);
  void bridge.syncVoiceConfig().catch(() => undefined);
  if (online) {
    void dictation.loadConfig();
    void streamStore.refreshSummary().catch(() => undefined);
  }
}

/** Says once that a computer signed this phone out, and what went with it. */
function RemoteSignOutNotice() {
  const notice = useSyncExternalStore(pod.subscribeState, () => pod.getSnapshot().remoteSignOutNotice, () => undefined);
  useEffect(() => {
    if (!notice) return;
    const [title, ...rest] = notice.split(". ");
    Alert.alert(title!.replace(/\.$/, ""), rest.join(". ") || "Connect it again to see your chats.", [{ text: "OK", onPress: () => pod.dismissRemoteSignOutNotice() }], { cancelable: false });
  }, [notice]);
  return null;
}

export function HelmSession({ children }: PropsWithChildren) {
  useEffect(() => {
    pod.start();
    bridge.start();
    // Before the stream store, which shows what `chatSync` keeps.
    chatSync.start();
    streamStore.start();
    threadCache.start();
    outbox.start();
    dictation.start();
    initialized ??= pod.restore().then(() => bridge.restore());
    void initialized.catch((error) => console.warn("Helm settings:", errorText(error)));
    void checkOpenReason();

    let last = { url: pod.getSnapshot().url, online: pod.getSnapshot().state === "online" };
    const offPod = pod.subscribeState(() => {
      const snapshot = pod.getSnapshot();
      const online = snapshot.state === "online";
      if (snapshot.url !== last.url || (online && !last.online)) syncPodDependents(online);
      last = { url: snapshot.url, online };
    });
    const updateActivity = (active: boolean) => {
      if (active) {
        pod.start();
        bridge.setForeground(true);
        void bridge.refreshCapabilities().catch(() => undefined);
        // The event stream asks for missed changes when it reconnects; this does not wait for that.
        void pod.refreshHealth().then(() => streamStore.refreshThreads("active"));
      } else {
        bridge.setForeground(false);
        pod.stop();
      }
    };
    updateActivity(AppState.currentState !== "background");
    const subscription = AppState.addEventListener("change", (state) => {
      updateActivity(state === "active");
      if (state === "active") void checkOpenReason();
    });
    return () => {
      subscription.remove();
      offPod();
      dictation.stop();
      outbox.stop();
      threadCache.stop();
      streamStore.stop();
      chatSync.stop();
      bridge.stop();
      pod.stop();
    };
  }, []);
  return (
    <ThemeProvider>
      <RemoteSignOutNotice />
      {children}
      <HelmOpenReasonHandler />
    </ThemeProvider>
  );
}

/* ------------------------------------------------------------------------ */
/* Hooks                                                                    */
/* ------------------------------------------------------------------------ */

/**
 * Re-renders when `read` returns something new. For text that goes stale without an event, such as "5m ago" or the
 * pod's uptime: it is read again after every health check, so every 15 seconds and on return to the app.
 */
export function usePolled<T extends string | number>(read: () => T): T {
  return useSyncExternalStore(pod.subscribe, read, read);
}

/** Re-renders at midnight, for times that are shown without a date only on the same day. */
export const useToday = () => usePolled(() => new Date().toDateString());

const REFRESH_DEBOUNCE_MS = 300;
const getBadges = () => streamStore.getSnapshot().badges;

type HelmSlice = "connection" | "android" | "queued" | "pods" | "badges";
interface HelmSliceValues {
  connection: PodSnapshot;
  android: BridgeSnapshot;
  queued: PendingTask[];
  pods: SavedPod[];
  badges: Badges;
}

/**
 * Convenience access to the Helm singletons and reactive slices; tracks which properties the caller
 * reads during render so unread slices (such as `badges` or `android`) never trigger re-renders.
 */
export function useHelm(topics = "") {
  const usedRef = useRef<Partial<Record<HelmSlice, true>>>({});
  const stateRef = useRef<{ version: number; values: Partial<HelmSliceValues> }>({ version: 0, values: {} });

  const subscribe = useCallback((notify: () => void) => {
    const check = <K extends HelmSlice>(key: K, read: () => HelmSliceValues[K]) => {
      if (!usedRef.current[key]) return;
      const next = read();
      if (!Object.is(stateRef.current.values[key], next)) {
        stateRef.current.values[key] = next;
        stateRef.current.version++;
        notify();
      }
    };
    const offs = [
      pod.subscribeState(() => check("connection", pod.getSnapshot)),
      bridge.subscribe(() => check("android", bridge.getSnapshot)),
      pod.subscribeQueue(() => check("queued", pod.getQueued)),
      pod.subscribePods(() => check("pods", pod.getPods)),
      streamStore.subscribeBadges(() => check("badges", getBadges)),
    ];
    return () => { for (const off of offs) off(); };
  }, []);

  const getVersion = useCallback(() => {
    const used = usedRef.current;
    const values = stateRef.current.values;
    let changed = false;
    if (used.connection) { const v = pod.getSnapshot(); if (!Object.is(values.connection, v)) { values.connection = v; changed = true; } }
    if (used.android) { const v = bridge.getSnapshot(); if (!Object.is(values.android, v)) { values.android = v; changed = true; } }
    if (used.queued) { const v = pod.getQueued(); if (!Object.is(values.queued, v)) { values.queued = v; changed = true; } }
    if (used.pods) { const v = pod.getPods(); if (!Object.is(values.pods, v)) { values.pods = v; changed = true; } }
    if (used.badges) { const v = getBadges(); if (!Object.is(values.badges, v)) { values.badges = v; changed = true; } }
    if (changed) stateRef.current.version++;
    return stateRef.current.version;
  }, []);

  useSyncExternalStore(subscribe, getVersion, getVersion);

  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!topics) return;
    const names = new Set(topics.split(" "));
    // Each refresh reloads the screen's lists, so a burst of events counts once.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = pod.onEvent((event) => {
      if (event.type !== "message.delta" && event.type !== "message.tool_call" && names.has(event.type.split(".")[0]!)) {
        timer ??= setTimeout(() => {
          timer = undefined;
          setRefresh((count) => count + 1);
        }, REFRESH_DEBOUNCE_MS);
      }
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [topics]);
  useEffect(() => {
    if (!topics) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const syncTimer = () => {
      const snap = pod.getSnapshot();
      const shouldPoll = snap.state === "online" && !snap.streaming;
      if (shouldPoll && !timer) {
        timer = setInterval(() => setRefresh((count) => count + 1), 10_000);
      } else if (!shouldPoll && timer) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    syncTimer();
    const off = pod.subscribeState(syncTimer);
    return () => {
      off();
      if (timer) clearInterval(timer);
    };
  }, [topics]);

  const read = <K extends HelmSlice>(key: K, getter: () => HelmSliceValues[K]): HelmSliceValues[K] => {
    usedRef.current[key] = true;
    const value = getter();
    stateRef.current.values[key] = value;
    return value;
  };

  return {
    pod,
    bridge,
    streamStore,
    refresh,
    get connection() { return read("connection", pod.getSnapshot); },
    get android() { return read("android", bridge.getSnapshot); },
    get queued() { return read("queued", pod.getQueued); },
    get pods() { return read("pods", pod.getPods); },
    get badges() { return read("badges", getBadges); },
  };
}

/* ------------------------------------------------------------------------ */
/* Fine-grained connection & badge selectors                                */
/* ------------------------------------------------------------------------ */

const getOnline = () => pod.getSnapshot().state === "online";
const getPodState = (): PodState => pod.getSnapshot().state;
const getUnreadCount = () => streamStore.getSnapshot().badges.unreadThreads;
const getNeedsYouCount = () => streamStore.getSnapshot().badges.needsYouThreads;

/** Current pod connection snapshot; only re-renders when the snapshot actually changes, never on unchanged 15 s health polls. */
export function useConnection(): PodSnapshot {
  return useSyncExternalStore(pod.subscribeState, pod.getSnapshot, pod.getSnapshot);
}

/** True while the active pod is online; ignores WebSocket streaming reconnects while still online. */
export function useOnline(): boolean {
  return useSyncExternalStore(pod.subscribeState, getOnline, getOnline);
}

/** Pod connection state ("unpaired" | "checking" | "online" | "offline") without re-rendering on streaming or health changes. */
export function usePodState(): PodState {
  return useSyncExternalStore(pod.subscribeState, getPodState, getPodState);
}

/** Saved pods list; keeps array identity when probes or mesh syncs change nothing. */
export function useSavedPods(): readonly SavedPod[] {
  return useSyncExternalStore(pod.subscribePods, pod.getPods, pod.getPods);
}

/** Unread chat count for the Chats tab badge; ignores active-run changes and streamed text. */
export function useUnreadCount(): number {
  return useSyncExternalStore(streamStore.subscribeBadges, getUnreadCount, getUnreadCount);
}

/** Count of chats currently waiting on the person's answer (questions or secret approvals). */
export function useNeedsYouCount(): number {
  return useSyncExternalStore(streamStore.subscribeBadges, getNeedsYouCount, getNeedsYouCount);
}

export function useBadges(): Badges {
  return useSyncExternalStore(streamStore.subscribeBadges, getBadges, getBadges);
}

/* ------------------------------------------------------------------------ */
/* Fine-grained streaming, chat, and list selectors                         */
/* ------------------------------------------------------------------------ */

/** Live streamed markdown for one message id, updated in ~50 ms steps so only the streaming row renders. */
export function useStreamingText(messageId: string | undefined): string {
  const subscribe = useCallback((listener: () => void) => streamStore.subscribeMessageStream(messageId, listener), [messageId]);
  const read = useCallback(() => streamStore.getStreamingText(messageId), [messageId]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Active live stream (text, tool calls, order, inline UIs) for one thread, updated in ~50 ms steps inside the streaming row. */
export function useStreamingMessage(threadId: string | undefined): LiveStream | undefined {
  const subscribe = useCallback((listener: () => void) => streamStore.subscribeThreadStream(threadId, listener), [threadId]);
  const read = useCallback(() => streamStore.getStreamingMessage(threadId), [threadId]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Current streaming message id for one thread; only changes when a live reply starts or finishes, never per streamed word. */
export function useStreamingMessageId(threadId: string | undefined): string | undefined {
  const subscribe = useCallback((listener: () => void) => streamStore.subscribeStreamingId(threadId, listener), [threadId]);
  const read = useCallback(() => streamStore.getStreamingMessageId(threadId), [threadId]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Active/last/queued run, current tool activity, and computer move for one thread; never re-renders on streamed text deltas. */
export function useThreadRun(threadId: string | undefined): ThreadRunState {
  const subscribe = useCallback((listener: () => void) => streamStore.subscribeThreadRun(threadId, listener), [threadId]);
  const read = useMemo(() => threadRunReader(streamStore, threadId), [threadId]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Pending secret requests for one thread only; ignores requests in other threads and streamed text. */
export function useThreadSecrets(threadId: string | undefined): readonly SecretRequest[] {
  const subscribe = useCallback((listener: () => void) => streamStore.subscribeThreadSecrets(threadId, listener), [threadId]);
  const read = useMemo(() => threadSecretsReader(streamStore, threadId), [threadId]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Unsent outbox entries for one thread only; ignores outbox activity in other chats. */
export function useThreadOutbox(threadId: string | undefined): readonly OutboxEntry[] {
  const subscribe = useCallback((listener: () => void) => outbox.subscribeThread(threadId, listener), [threadId]);
  const read = useCallback(() => outbox.getThreadEntries(threadId), [threadId]);
  return useSyncExternalStore(subscribe, read, read);
}

const EMPTY_HANDOFFS: readonly Thread[] = [];

/** Active child handoff threads for one parent thread only; keeps array identity when unrelated chats change. */
export function useThreadHandoffs(parentThreadId: ThreadId | undefined): readonly Thread[] {
  const subscribe = useCallback((listener: () => void) => (
    parentThreadId ? streamStore.subscribeThreadList("active", listener) : () => undefined
  ), [parentThreadId]);
  const read = useMemo(() => {
    if (!parentThreadId) return () => EMPTY_HANDOFFS;
    let seen: readonly Thread[] | undefined;
    let cached: readonly Thread[] = EMPTY_HANDOFFS;
    return () => {
      const items = streamStore.getSnapshot().threads.active?.items;
      if (items === seen) return cached;
      seen = items;
      const matched = items ? items.filter((t) => t.parentThreadId === parentThreadId && Boolean(t.handoff)) : EMPTY_HANDOFFS;
      cached = matched.length === 0 ? EMPTY_HANDOFFS : reconcileArray(cached, matched, (t) => t.id);
      return cached;
    };
  }, [parentThreadId]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Ordered thread ids for one list status; keeps array identity when a row's metadata changes without changing order. */
export function useThreadIds(status: ThreadStatus): { ids: readonly ThreadId[]; more: boolean; loaded: boolean; error?: { message: string } } {
  const subscribe = useCallback((listener: () => void) => streamStore.subscribeThreadList(status, listener), [status]);
  const read = useMemo(() => threadIdsReader(streamStore, status), [status]);
  return useSyncExternalStore(subscribe, read, read);
}

export interface ThreadRowState {
  thread?: Thread;
  activeRun?: AgentRun;
  lastRun?: AgentRun;
  pendingSecrets: readonly SecretRequest[];
  unsent?: OutboxEntry;
  pause?: { checking: boolean; text: string };
}

const EMPTY_ROW_SECRETS: readonly SecretRequest[] = [];
const EMPTY_ROW: ThreadRowState = { pendingSecrets: EMPTY_ROW_SECRETS };

/** Everything one row in the Chats list needs for a single thread; only re-renders when that thread changes, never on streamed text or other threads. */
export function useThreadRow(threadId: ThreadId | undefined): ThreadRowState {
  const subscribe = useCallback((listener: () => void) => {
    if (!threadId) return () => undefined;
    const offStream = streamStore.subscribeThreadRow(threadId, listener);
    const offOutbox = outbox.subscribeThread(threadId, listener);
    return () => {
      offStream();
      offOutbox();
    };
  }, [threadId]);

  const read = useMemo(() => {
    if (!threadId) return () => EMPTY_ROW;
    let cached: ThreadRowState = EMPTY_ROW;
    return () => {
      const snap = streamStore.getSnapshot();
      const thread = streamStore.getThread(threadId);
      const activeRun = snap.activeRunsByThread[threadId];
      const lastRun = snap.lastRunByThread[threadId];
      const rawSecrets = snap.pendingSecrets.filter((req) => req.threadId === threadId);
      const pendingSecrets = rawSecrets.length === 0
        ? EMPTY_ROW_SECRETS
        : sameValue(cached.pendingSecrets, rawSecrets) ? cached.pendingSecrets : rawSecrets;
      const unsent = outbox.getThreadEntries(threadId)[0];
      const roles = activeRun ? pod.cached("agents.list", {})?.roles : undefined;
      const role = activeRun ? (activeRun.agentId ? roles?.find((r) => r.id === activeRun.agentId) : roles?.[0]) : undefined;
      const rawPause = activeRun ? runPause(activeRun, snap, role?.modelConfig) : undefined;
      const pause = sameValue(cached.pause, rawPause) ? cached.pause : rawPause;

      if (
        cached.thread === thread
        && cached.activeRun === activeRun
        && cached.lastRun === lastRun
        && cached.pendingSecrets === pendingSecrets
        && cached.unsent === unsent
        && cached.pause === pause
      ) {
        return cached;
      }
      cached = { thread, activeRun, lastRun, pendingSecrets, unsent, pause };
      return cached;
    };
  }, [threadId]);

  return useSyncExternalStore(subscribe, read, read);
}

/** Live metadata for one thread (title, status, unreadCount, runOn), seeded synchronously from cache and kept current without duplicate updates. */
export function useThreadMeta(threadId: ThreadId | undefined): Thread | undefined {
  const subscribe = useCallback((listener: () => void) => streamStore.subscribeThreadMeta(threadId, listener), [threadId]);
  const readListed = useCallback(() => streamStore.getThread(threadId), [threadId]);
  const listed = useSyncExternalStore(subscribe, readListed, readListed);
  const [watched, setWatched] = useState<Thread | undefined>(() => (threadId ? (streamStore.getThread(threadId) ?? chats.thread(threadId)) : undefined));
  const online = useOnline();
  const revision = useSyncExternalStore(pod.subscribeState, () => pod.getSnapshot().revision, () => pod.getSnapshot().revision);

  useEffect(() => {
    if (!threadId) {
      setWatched(undefined);
      return;
    }
    const seed = streamStore.getThread(threadId) ?? chats.thread(threadId);
    setWatched((prev) => (prev && sameValue(prev, seed) ? prev : seed));
    if (!online) return;
    return watchThread(pod, threadId, (next) => {
      setWatched((prev) => (sameValue(prev, next) ? prev : next));
    }, undefined, seed);
  }, [online, revision, threadId]);

  if (listed && watched) {
    return listed.updatedAt >= watched.updatedAt ? listed : watched;
  }
  return listed ?? watched;
}

/** Starts fetching a chat's first page of messages, runs, and inline UIs (e.g. on press-in) into the shared thread cache so opening it paints at once. */
export function prefetchThread(threadId: ThreadId): Promise<void> {
  return threadCache.refresh(threadId);
}

export interface ThreadDataResult extends ThreadDataSnapshot {
  loadOlder: () => Promise<void>;
  loadDetails: (messageId: MessageId) => Promise<void>;
  refresh: () => Promise<void>;
}

/** Synchronously reads cached messages (both orders), runs, and inline UIs for one thread, then merges the network reply as one update (zero updates when unchanged). */
export function useThreadData(threadId: ThreadId | undefined): ThreadDataResult {
  const subscribe = useCallback((listener: () => void) => threadCache.subscribe(threadId, listener), [threadId]);
  const read = useCallback(() => threadCache.getSnapshot(threadId), [threadId]);
  const snapshot = useSyncExternalStore(subscribe, read, read);
  const online = useOnline();
  const revision = useSyncExternalStore(pod.subscribeState, () => pod.getSnapshot().revision, () => pod.getSnapshot().revision);

  useEffect(() => {
    if (!threadId || !online) return;
    void threadCache.refresh(threadId);
  }, [online, revision, threadId]);

  const loadOlder = useCallback(async () => {
    if (threadId) await threadCache.loadOlder(threadId);
  }, [threadId]);
  const loadDetails = useCallback(async (messageId: MessageId) => {
    if (threadId) await threadCache.loadDetails(threadId, messageId);
  }, [threadId]);
  const refresh = useCallback(async () => {
    if (threadId) await threadCache.refresh(threadId);
  }, [threadId]);

  return useMemo(() => ({ ...snapshot, loadOlder, loadDetails, refresh }), [loadDetails, loadOlder, refresh, snapshot]);
}

/* ------------------------------------------------------------------------ */
/* Existing exported hooks (kept stable and now backed by scoped channels)  */
/* ------------------------------------------------------------------------ */

const getActiveRuns = () => streamStore.getSnapshot().activeRunsByThread;
const getLastRuns = () => streamStore.getSnapshot().lastRunByThread;
const getPendingSecrets = () => streamStore.getSnapshot().pendingSecrets;

/** Active run per thread. This does not re-render the screen for every streamed token. */
export function useActiveRuns(): StreamSnapshot["activeRunsByThread"] {
  return useSyncExternalStore(streamStore.subscribeActiveRuns, getActiveRuns, getActiveRuns);
}

/** Most recent run seen per thread (terminal or active). */
export function useLastRuns(): StreamSnapshot["lastRunByThread"] {
  return useSyncExternalStore(streamStore.subscribeLastRuns, getLastRuns, getLastRuns);
}

/** Pending secret requests across all threads (does not re-render on streamed text deltas). */
export function usePendingSecrets(): StreamSnapshot["pendingSecrets"] {
  return useSyncExternalStore(streamStore.subscribePendingSecrets, getPendingSecrets, getPendingSecrets);
}

/** The chat list for one status, kept current by thread events, and why its last download failed. */
export function useThreadList(status: ThreadStatus) {
  const subscribe = useCallback((listener: () => void) => streamStore.subscribeThreadList(status, listener), [status]);
  const read = useMemo(() => {
    let seenItems: Thread[] | undefined;
    let seenError: { message: string } | undefined;
    let cached: { items: Thread[] | undefined; error: { message: string } | undefined } = { items: undefined, error: undefined };
    return () => {
      const snap = streamStore.getSnapshot();
      const items = snap.threads[status]?.items;
      const error = snap.threadsError;
      if (items === seenItems && error === seenError) return cached;
      seenItems = items;
      seenError = error;
      cached = { items, error };
      return cached;
    };
  }, [status]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Live streaming text, tool calls, active/last run and pending secret cards for one thread. */
export function useThreadLive(threadId: string | undefined): ThreadLive {
  return useStoreThreadLive(streamStore, threadId);
}

/** Where this chat runs (only on one computer, or on that one first), if the owner chose one. */
export function useThreadRunOn(threadId: ThreadId | undefined): RunOn | undefined {
  // The lists are not loaded when a chat is opened from a notification, say.
  const [opened, setOpened] = useState(() => (threadId ? chats.thread(threadId) : undefined));
  useEffect(() => {
    if (!threadId) {
      setOpened(undefined);
      return;
    }
    const initial = chats.thread(threadId);
    setOpened((prev) => (sameValue(prev, initial) ? prev : initial));
    return chatSync.onEvent((event) => {
      if (event.type === "thread.updated" && event.thread.id === threadId) {
        setOpened((prev) => (sameValue(prev, event.thread) ? prev : event.thread));
      }
    });
  }, [threadId]);
  const subscribe = useCallback(
    (listener: () => void) => (threadId ? streamStore.subscribeThreadMeta(threadId, listener) : () => undefined),
    [threadId],
  );
  const read = useCallback(() => {
    if (!threadId) return undefined;
    const listed = streamStore.getThread(threadId);
    if (!listed) return undefined;
    const runOn = runOnOf(listed);
    return runOn ? `${runOn.podId}:${runOn.only ? "1" : "0"}` : "";
  }, [threadId]);
  const listed = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => {
    if (listed === undefined) return opened ? runOnOf(opened) : undefined;
    if (!listed) return undefined;
    const [podId, only] = listed.split(":");
    return { podId: podId as PodId, only: only === "1" };
  }, [listed, opened]);
}

/** The only computer that runs this chat, if the owner chose one. */
export function useThreadPin(threadId: ThreadId): PodId | undefined {
  return useThreadRunOn(threadId)?.podId;
}

/** Messages this phone still has to send, oldest first. */
export function useOutbox(): readonly OutboxEntry[] {
  return useSyncExternalStore(outbox.subscribe, outbox.getEntries, outbox.getEntries);
}

const getAwayPods = () => streamStore.getSnapshot().awayPods;
const getCheckingRuns = () => streamStore.getSnapshot().checkingRunIds;
const getPodNames = () => streamStore.getSnapshot().podNamesById;

/** Display names of all known pods (`podId -> name`), kept current by stream summary refreshes. */
export function usePodNames(): Record<string, string> {
  return useSyncExternalStore(streamStore.subscribePodMeta, getPodNames, getPodNames);
}

/** Says why a run waits right now: for the Hub (`run.checking`), or for a computer that is away. */
export function useRunPause(): (run: Pick<AgentRun, "id" | "podId"> & Partial<Pick<AgentRun, "status" | "agentId">>) => { checking: boolean; text: string } | undefined {
  const away = useSyncExternalStore(streamStore.subscribePodMeta, getAwayPods, getAwayPods);
  const checkingRunIds = useSyncExternalStore(streamStore.subscribePodMeta, getCheckingRuns, getCheckingRuns);
  const podNamesById = usePodNames();
  const roles = pod.cached("agents.list", {})?.roles;
  return useCallback((run) => {
    const role = run.agentId ? roles?.find((r) => r.id === run.agentId) : roles?.[0];
    return runPause(run, { awayPods: away, checkingRunIds, podNamesById }, role?.modelConfig);
  }, [away, checkingRunIds, podNamesById, roles]);
}

export function useDictation(): DictationSnapshot & { controller: DictationController } {
  const state = useSyncExternalStore(dictation.subscribe, dictation.getSnapshot, dictation.getSnapshot);
  return useMemo(() => ({ ...state, controller: dictation }), [state]);
}

export function usePods() {
  const pods = useSyncExternalStore(pod.subscribePods, pod.getPods, pod.getPods);
  const autoFailover = useSyncExternalStore(pod.subscribePods, pod.getAutoFailover, pod.getAutoFailover);
  const connection = useSyncExternalStore(pod.subscribeState, pod.getSnapshot, pod.getSnapshot);
  return { pods, autoFailover, activeUrl: connection.url, connection, pod };
}
