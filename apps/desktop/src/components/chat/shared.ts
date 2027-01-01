import { createContext, useContext, useEffect, useLayoutEffect, useRef } from "react";
import type { ThreadId, ThreadMessage } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { whenOnScreen } from "../../lib/on-screen";
import { podMachineLabel, type PodMachineLabel } from "../../lib/pod-config";
import { markThreadRead, useHelmStore } from "../../store/useHelmStore";

/** Called when a disclosure in the transcript opens, fills, or closes so auto-scroll does not jump past what is being read. */
export const TranscriptResized = createContext<(open: boolean) => void>(() => {});

export function useResized(open: boolean, ...changes: unknown[]): void {
  const resized = useContext(TranscriptResized);
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) first.current = false;
    else resized(open);
  }, [open, ...changes]);
}

/** The message a stored tool call belongs to, used to lazily load omitted inputs/outputs. */
export type ToolCallSource = Pick<ThreadMessage, "id" | "threadId"> & { createdAt?: string };

export function usePodMachineLabel(podId?: string): PodMachineLabel | undefined {
  return useHelmStore(useShallow((state) => podMachineLabel(podId, state)));
}

/** Load messages (and inline UIs) for `id`, and mark it read once its tab is visible on screen. */
export function useThreadRead(id?: ThreadId): void {
  const unreadCount = useHelmStore((state) => (id ? state.threads.find((item) => item.id === id)?.unreadCount ?? 0 : 0));
  const load = useHelmStore((state) => state.loadMessages);
  const notify = useHelmStore((state) => state.notify);
  useEffect(() => {
    if (id) void load(id).catch((error: Error) => notify(error.message));
  }, [id, load, notify]);
  useEffect(() => {
    if (!id || !unreadCount) return;
    const read = () => void markThreadRead(id).catch((error: Error) => notify(error.message));
    // A chat in a background browser tab stays loaded, so it is only read once its tab is on screen.
    return whenOnScreen(read);
  }, [id, unreadCount, notify]);
}
