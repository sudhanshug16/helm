import { Component, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { PropsWithChildren, ReactNode } from "react";
import { AppState } from "react-native";
import { useRootNavigationState, useRouter, type Href } from "expo-router";
import type { ThreadStatus } from "@helm/protocol";
import { AndroidBridge } from "./android-bridge";
import { DictationController, type DictationSnapshot } from "./dictation";
import { PodClient } from "./pod-client";
import {
  HelmStreamStore, selectThreadLive, type Badges, type StreamSnapshot, type ThreadLive,
} from "./stream-store";
import { ThemeProvider } from "./theme";

const pod = new PodClient();
const bridge = new AndroidBridge(pod);
const streamStore = new HelmStreamStore(pod);
const dictation = new DictationController(pod, bridge);
let initialized: Promise<void> | undefined;

export { pod, bridge, streamStore, dictation };
export const errorText = (error: unknown) => error instanceof Error ? error.message : "Something went wrong";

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

/** Pending launch reason (cleared once `HelmOpenReasonHandler` routes it, or via `clearOpenReason`). */
export function useOpenReason(): OpenReason | undefined {
  return useSyncExternalStore(subscribeOpenReason, getOpenReason, getOpenReason);
}
export const clearOpenReason = () => setOpenReason(undefined);

export const VOICE_ROUTE = "/voice" as Href;

/** Starts the floating bubble for the tile; falls back to the Voice screen when it cannot start. */
function OpenReasonRouter() {
  const router = useRouter();
  const navigation = useRootNavigationState();
  const reason = useOpenReason();
  const ready = Boolean(navigation?.key);
  useEffect(() => {
    if (!reason || !ready) return;
    setOpenReason(undefined);
    void (async () => {
      if (reason === "voiceOverlay") {
        const started = await bridge.startVoiceOverlay(false).catch(() => ({ ok: false }));
        if (started.ok) return;
      }
      try { router.push(VOICE_ROUTE); } catch { /* Route unavailable in this build. */ }
    })();
  }, [reason, ready, router]);
  return null;
}

class SilentBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? null : this.props.children; }
}

/** Routes launch reasons once navigation is ready; renders nothing (and stays inert outside a router). */
export function HelmOpenReasonHandler() {
  return <SilentBoundary><OpenReasonRouter /></SilentBoundary>;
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
    streamStore.start();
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
        void pod.refreshHealth();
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
      streamStore.stop();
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
  const autoFailover = useSyncExternalStore(pod.subscribePods, pod.getAutoFailover, pod.getAutoFailover);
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
  return { pod, bridge, connection, android, queued, refresh, streamStore, dictation, pods, autoFailover, badges };
}

export function useStreamSnapshot(): StreamSnapshot {
  return useSyncExternalStore(streamStore.subscribe, streamStore.getSnapshot, streamStore.getSnapshot);
}

const getActiveRuns = () => streamStore.getSnapshot().activeRunsByThread;

/** Active run per thread. Unlike the full snapshot, this does not re-render the screen for every streamed token. */
export function useActiveRuns(): StreamSnapshot["activeRunsByThread"] {
  return useSyncExternalStore(streamStore.subscribe, getActiveRuns, getActiveRuns);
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
  const snapshot = useStreamSnapshot();
  const live = threadId ? snapshot.streamingByThread[threadId] : undefined;
  const activeRun = threadId ? snapshot.activeRunsByThread[threadId] : undefined;
  const lastRun = threadId ? snapshot.lastRunByThread[threadId] : undefined;
  const secrets = snapshot.pendingSecrets;
  return useMemo(
    () => threadId ? selectThreadLive({ ...snapshot, pendingSecrets: secrets }, threadId) : { pendingSecrets: [] },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadId, live, activeRun, lastRun, secrets],
  );
}

export function usePendingSecrets(threadId?: string) {
  const secrets = useSyncExternalStore(streamStore.subscribe, () => streamStore.getSnapshot().pendingSecrets);
  return useMemo(() => threadId ? secrets.filter((request) => request.threadId === threadId) : secrets, [secrets, threadId]);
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
