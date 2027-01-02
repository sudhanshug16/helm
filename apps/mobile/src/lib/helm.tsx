import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { PropsWithChildren } from "react";
import { AppState } from "react-native";
import { useRootNavigationState, useRouter, type Href } from "expo-router";
import { runOnOf, type AgentRun, type PodId, type RunOn, type ThreadId, type ThreadStatus } from "@helm/protocol";
import { AndroidBridge } from "./android-bridge";
import { ChatStore } from "./chat-store";
import { ChatSync } from "./chat-sync";
import { purgeMobileCompanyData, type MobileCompanyPurgeReason } from "./company-data";
import { outboxFiles } from "./device-files";
import { DictationController, type DictationSnapshot } from "./dictation";
import { openDb } from "./open-db";
import { ChatOutbox, type OutboxEntry } from "./outbox";
import { PodClient } from "./pod-client";
import {
  HelmStreamStore, runPause, useThreadLive as useStoreThreadLive, type Badges, type StreamSnapshot, type ThreadLive,
} from "./stream-store";
import { ThemeProvider } from "./theme";
import { THREAD_LIST_LIMIT } from "./thread-list";

const pod = new PodClient();
const bridge = new AndroidBridge(pod);
/** Chats on this phone's disk. */
const chats = new ChatStore(openDb());
const chatSync = new ChatSync(pod, chats, (runs) => runs.forEach((run) => streamStore.handle({ type: "run.updated", run })));
pod.known = () => chatSync.known();
const streamStore: HelmStreamStore = new HelmStreamStore(chatSync, undefined, undefined, () => chats.cursor()
  && { threads: chats.threads("active", THREAD_LIST_LIMIT), runs: chats.runs() });
const outbox = new ChatOutbox(pod, chats, outboxFiles(pod));
const dictation = new DictationController(pod, bridge);
let initialized: Promise<void> | undefined;

/** Purge every company cache on this phone (disk + memory) via the single canonical list. */
export function purgeCompanyDataOnPhone(reason: MobileCompanyPurgeReason, podUrl?: string): Promise<void> {
  return purgeMobileCompanyData({
    reason,
    podUrl: podUrl ?? (pod.getSnapshot().url || undefined),
    pod,
    chats,
    streamStore,
  });
}

pod.onPurgeCompanyData = (reason, podUrl) => purgeCompanyDataOnPhone(reason, podUrl);

export { pod, bridge, chats, chatSync, outbox, streamStore, dictation };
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

export function HelmSession({ children }: PropsWithChildren) {
  useEffect(() => {
    pod.start();
    bridge.start();
    // Before the stream store, which shows what `chatSync` keeps.
    chatSync.start();
    streamStore.start();
    outbox.start();
    dictation.start();
    initialized ??= pod.restore().then(() => bridge.restore());
    void initialized.catch((error) => console.warn("Helm settings:", errorText(error)));
    void checkOpenReason();

    let last = { url: pod.getSnapshot().url, online: pod.getSnapshot().state === "online" };
    const offPod = pod.subscribe(() => {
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
      streamStore.stop();
      chatSync.stop();
      bridge.stop();
      pod.stop();
    };
  }, []);
  return (
    <ThemeProvider>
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

export function useHelm(topics = '') {
  const connection = useSyncExternalStore(pod.subscribe, pod.getSnapshot, pod.getSnapshot);
  const android = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot);
  const queued = useSyncExternalStore(pod.subscribeQueue, pod.getQueued, pod.getQueued);
  const pods = useSyncExternalStore(pod.subscribePods, pod.getPods, pod.getPods);
  const badges = useSyncExternalStore(streamStore.subscribe, getBadges, getBadges);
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
    if (!topics || connection.state !== "online" || connection.streaming) return;
    const timer = setInterval(() => setRefresh((count) => count + 1), 10_000);
    return () => clearInterval(timer);
  }, [connection.state, connection.streaming, topics]);
  return { pod, bridge, connection, android, queued, refresh, streamStore, pods, badges };
}

const getActiveRuns = () => streamStore.getSnapshot().activeRunsByThread;
const getLastRuns = () => streamStore.getSnapshot().lastRunByThread;
const getPendingSecrets = () => streamStore.getSnapshot().pendingSecrets;

/** Active run per thread. This does not re-render the screen for every streamed token. */
export function useActiveRuns(): StreamSnapshot["activeRunsByThread"] {
  return useSyncExternalStore(streamStore.subscribe, getActiveRuns, getActiveRuns);
}

/** Most recent run seen per thread (terminal or active). */
export function useLastRuns(): StreamSnapshot["lastRunByThread"] {
  return useSyncExternalStore(streamStore.subscribe, getLastRuns, getLastRuns);
}

/** Pending secret requests across all threads (does not re-render on streamed text deltas). */
export function usePendingSecrets(): StreamSnapshot["pendingSecrets"] {
  return useSyncExternalStore(streamStore.subscribe, getPendingSecrets, getPendingSecrets);
}

const getThreads = () => streamStore.getSnapshot().threads;
const getThreadsError = () => streamStore.getSnapshot().threadsError;

/** The chat list for one status, kept current by thread events, and why its last download failed. */
export function useThreadList(status: ThreadStatus) {
  const threads = useSyncExternalStore(streamStore.subscribe, getThreads, getThreads);
  const error = useSyncExternalStore(streamStore.subscribe, getThreadsError, getThreadsError);
  return { items: threads[status]?.items, error };
}

/** Live streaming text, tool calls, active/last run and pending secret cards for one thread. */
export function useThreadLive(threadId: string | undefined): ThreadLive {
  return useStoreThreadLive(streamStore, threadId);
}

/** Where this chat runs (only on one computer, or on that one first), if the owner chose one. */
export function useThreadRunOn(threadId: ThreadId): RunOn | undefined {
  // The lists are not loaded when a chat is opened from a notification, say.
  const [opened, setOpened] = useState(() => chats.thread(threadId));
  useEffect(() => {
    setOpened(chats.thread(threadId));
    return chatSync.onEvent((event) => { if (event.type === "thread.updated" && event.thread.id === threadId) setOpened(event.thread); });
  }, [threadId]);
  const read = () => {
    const { active, archived } = streamStore.getSnapshot().threads;
    const listed = [active, archived].flatMap((list) => list?.items.find((thread) => thread.id === threadId) ?? [])[0];
    if (!listed) return undefined;
    const runOn = runOnOf(listed);
    return runOn ? `${runOn.podId}:${runOn.only ? "1" : "0"}` : "";
  };
  const listed = useSyncExternalStore(streamStore.subscribe, read, read);
  if (listed === undefined) return opened ? runOnOf(opened) : undefined;
  if (!listed) return undefined;
  const [podId, only] = listed.split(":");
  return { podId: podId as PodId, only: only === "1" };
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
  return useSyncExternalStore(streamStore.subscribe, getPodNames, getPodNames);
}

/** Says why a run waits right now: for the Hub (`run.checking`), or for a computer that is away. */
export function useRunPause(): (run: Pick<AgentRun, "id" | "podId"> & Partial<Pick<AgentRun, "status" | "agentId">>) => { checking: boolean; text: string } | undefined {
  const away = useSyncExternalStore(streamStore.subscribe, getAwayPods, getAwayPods);
  const checkingRunIds = useSyncExternalStore(streamStore.subscribe, getCheckingRuns, getCheckingRuns);
  const podNamesById = usePodNames();
  const roles = pod.cached("agents.list", {})?.roles;
  return useCallback((run) => {
    const role = run.agentId ? roles?.find((r) => r.id === run.agentId) : roles?.[0];
    return runPause(run, { awayPods: away, checkingRunIds, podNamesById }, role?.modelConfig);
  }, [away, checkingRunIds, podNamesById, roles]);
}

export function useBadges(): Badges {
  return useSyncExternalStore(streamStore.subscribe, getBadges, getBadges);
}

export function useDictation(): DictationSnapshot & { controller: DictationController } {
  const state = useSyncExternalStore(dictation.subscribe, dictation.getSnapshot, dictation.getSnapshot);
  return useMemo(() => ({ ...state, controller: dictation }), [state]);
}

export function usePods() {
  const pods = useSyncExternalStore(pod.subscribePods, pod.getPods, pod.getPods);
  const autoFailover = useSyncExternalStore(pod.subscribePods, pod.getAutoFailover, pod.getAutoFailover);
  const connection = useSyncExternalStore(pod.subscribe, pod.getSnapshot, pod.getSnapshot);
  return { pods, autoFailover, activeUrl: connection.url, connection, pod };
}
