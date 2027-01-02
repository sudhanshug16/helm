import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  runningCallsText,
  type AgentRun,
  type ChatUi,
  type PodId,
  type SecretRequest,
} from "@helm/protocol";
import { streamStore } from "../../lib/helm";
import type { LiveStream } from "../../lib/stream-store";

/* ------------------------------------------------------------------------ */
/* Shared 1-second clock (zero per-row setInterval timers)                  */
/* ------------------------------------------------------------------------ */

let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;
const clockListeners = new Set<() => void>();

function subscribeClock(listener: () => void) {
  clockListeners.add(listener);
  if (!clockTimer) {
    clockNow = Date.now();
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      clockListeners.forEach((fn) => fn());
    }, 1000);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}

/** Shared 1-second clock for active run/tool timers. Subscribes only while `active` is true. */
export function useSecondClock(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribeClock : noopSubscribe,
    () => (active ? clockNow : 0),
    () => 0,
  );
}

const noopSubscribe = () => () => undefined;

/* ------------------------------------------------------------------------ */
/* Isolated thread metadata selector (0 re-renders on streamed text deltas) */
/* ------------------------------------------------------------------------ */

export interface LiveStreamMeta {
  readonly messageId: string;
  readonly runId: string;
  readonly tools: LiveStream["tools"];
  readonly uis?: ChatUi[];
}

export interface ThreadMetaLive {
  readonly liveMeta?: LiveStreamMeta;
  readonly activeRun?: AgentRun;
  readonly lastRun?: AgentRun;
  readonly queuedRuns?: AgentRun[];
  readonly doing?: { text: string; since?: string };
  readonly pendingSecrets: SecretRequest[];
  readonly uis: ChatUi[];
  readonly moved?: { from: PodId; to: PodId; back: boolean };
}

const EMPTY_SECRETS: SecretRequest[] = [];
const EMPTY_UIS: ChatUi[] = [];
const EMPTY_META: ThreadMetaLive = { pendingSecrets: EMPTY_SECRETS, uis: EMPTY_UIS };

function sameSecretsList(a: readonly SecretRequest[], b: readonly SecretRequest[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && (a[i]!.id !== b[i]!.id || a[i]!.status !== b[i]!.status)) return false;
  }
  return true;
}

function sameRunsList(a: readonly AgentRun[] | undefined, b: readonly AgentRun[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i]!;
    const rb = b[i]!;
    if (ra === rb) continue;
    if (
      ra.id !== rb.id ||
      ra.status !== rb.status ||
      ra.podId !== rb.podId ||
      ra.summary !== rb.summary ||
      (ra.waiting?.join(",") ?? "") !== (rb.waiting?.join(",") ?? "")
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reads a thread's non-text live state (active run, tool calls, secrets, UIs, computer move).
 * Intentionally ignores `live.text`, `live.order`, and `live.updatedAt` so the conversation
 * shell, LegendList, composer, and every settled row do 0 re-renders per streamed word.
 */
export function useThreadMetaLive(threadId: string | undefined): ThreadMetaLive {
  const read = useMemo(() => {
    if (!threadId) return () => EMPTY_META;
    let seenSnapshot: ReturnType<typeof streamStore.getSnapshot> | undefined;
    let cached: ThreadMetaLive = EMPTY_META;
    return () => {
      const snap = streamStore.getSnapshot();
      if (snap === seenSnapshot) return cached;
      seenSnapshot = snap;

      const live = snap.streamingByThread[threadId];
      const prevMeta = cached.liveMeta;
      const liveMeta: LiveStreamMeta | undefined = !live
        ? undefined
        : prevMeta &&
            prevMeta.messageId === live.messageId &&
            prevMeta.runId === live.runId &&
            prevMeta.tools === live.tools &&
            prevMeta.uis === live.uis
          ? prevMeta
          : { messageId: live.messageId, runId: live.runId, tools: live.tools, uis: live.uis };

      const activeRun = snap.activeRunsByThread[threadId];
      const lastRun = snap.lastRunByThread[threadId];
      const queuedRunsRaw = snap.queuedRunsByThread[threadId];
      const queuedRuns = sameRunsList(queuedRunsRaw, cached.queuedRuns) ? cached.queuedRuns : queuedRunsRaw;
      const doingRaw = live ? runningCallsText(live.toolCalls) : undefined;
      const doing =
        doingRaw?.text === cached.doing?.text && doingRaw?.since === cached.doing?.since
          ? cached.doing
          : doingRaw;
      const pendingRaw = snap.pendingSecrets.filter((req) => req.threadId === threadId);
      const pendingSecrets = sameSecretsList(pendingRaw, cached.pendingSecrets)
        ? cached.pendingSecrets
        : pendingRaw;
      const uis = snap.uisByThread[threadId] ?? EMPTY_UIS;
      const movedRaw = snap.movedByThread[threadId];
      const moved =
        movedRaw?.from === cached.moved?.from &&
        movedRaw?.to === cached.moved?.to &&
        movedRaw?.back === cached.moved?.back
          ? cached.moved
          : movedRaw
            ? { from: movedRaw.from, to: movedRaw.to, back: movedRaw.back }
            : undefined;

      if (
        liveMeta === cached.liveMeta &&
        activeRun === cached.activeRun &&
        lastRun === cached.lastRun &&
        queuedRuns === cached.queuedRuns &&
        doing === cached.doing &&
        pendingSecrets === cached.pendingSecrets &&
        uis === cached.uis &&
        moved === cached.moved
      ) {
        return cached;
      }
      cached = {
        ...(liveMeta ? { liveMeta } : {}),
        ...(activeRun ? { activeRun } : {}),
        ...(lastRun ? { lastRun } : {}),
        ...(queuedRuns ? { queuedRuns } : {}),
        ...(doing ? { doing } : {}),
        pendingSecrets,
        uis,
        ...(moved ? { moved } : {}),
      };
      return cached;
    };
  }, [threadId]);

  return useSyncExternalStore(streamStore.subscribe, read, read);
}

/* ------------------------------------------------------------------------ */
/* Leaf-only throttled live stream (~50 ms cadence)                         */
/* ------------------------------------------------------------------------ */

export const LIVE_STREAM_THROTTLE_MS = 50;

/**
 * Subscribes ONLY inside the single streaming `LiveMessageRow`.
 * Coalesces text deltas to at most once every `intervalMs` (~50 ms) with leading + trailing edge
 * delivery; tool-call and inline-UI transitions flush immediately.
 */
export function useThrottledLiveStream(
  threadId: string,
  messageId: string,
  intervalMs = LIVE_STREAM_THROTTLE_MS,
): LiveStream | undefined {
  const readCurrent = () => {
    const entry = streamStore.getSnapshot().streamingByThread[threadId];
    return entry && entry.messageId === messageId ? entry : undefined;
  };

  const [shown, setShown] = useState<LiveStream | undefined>(readCurrent);
  const lastShownRef = useRef<LiveStream | undefined>(shown);
  const lastEmitAtRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const emit = (next: LiveStream | undefined) => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      lastShownRef.current = next;
      lastEmitAtRef.current = Date.now();
      setShown(next);
    };

    // Sync immediately on mount or thread/message switch.
    const initial = readCurrent();
    if (initial !== lastShownRef.current) {
      emit(initial);
    }

    const unsubscribe = streamStore.subscribe(() => {
      const next = readCurrent();
      const prev = lastShownRef.current;
      if (next === prev) return;

      // Flush immediately when stream starts/ends or tools/UIs change.
      if (!next || !prev || next.tools !== prev.tools || next.uis !== prev.uis) {
        emit(next);
        return;
      }
      if (next.text === prev.text) return;

      const elapsed = Date.now() - lastEmitAtRef.current;
      if (elapsed >= intervalMs) {
        emit(next);
        return;
      }
      if (timerRef.current === null) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          const latest = readCurrent();
          if (latest !== lastShownRef.current) {
            emit(latest);
          }
        }, Math.max(1, intervalMs - elapsed));
      }
    });

    return () => {
      unsubscribe();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [intervalMs, messageId, threadId]);

  return shown;
}
