import { useCallback, useSyncExternalStore } from "react";
import type { ToolCall } from "@helm/protocol";
import { streamStore } from "../../lib/helm";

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

const noopSubscribe = () => () => undefined;

/** Shared 1-second clock for active run/tool timers. Subscribes only while `active` is true. */
export function useSecondClock(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribeClock : noopSubscribe,
    () => (active ? clockNow : 0),
    () => 0,
  );
}

/* ------------------------------------------------------------------------ */
/* Tool-call slice (keeps identical reference across streamed text deltas)  */
/* ------------------------------------------------------------------------ */

const EMPTY_TOOL_CALLS: readonly ToolCall[] = [];

/**
 * Reads only `toolCalls` of a thread's active stream. `HelmStreamStore` preserves
 * `toolCalls` array identity across `message.delta` updates, so callers do 0
 * re-renders per streamed word while reacting immediately to `message.tool_call`.
 */
export function useLiveToolCalls(threadId: string | undefined): readonly ToolCall[] {
  const subscribe = useCallback(
    (listener: () => void) => streamStore.subscribeThreadStream(threadId, listener),
    [threadId],
  );
  const read = useCallback(
    () => streamStore.getStreamingMessage(threadId)?.toolCalls ?? EMPTY_TOOL_CALLS,
    [threadId],
  );
  return useSyncExternalStore(subscribe, read, read);
}
