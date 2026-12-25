import type { Thread, ThreadId } from "@helm/protocol";
import { PodRpcError, type PodClient } from "./pod-client";

const STATUSES = ["active", "archived"] as const;
const RETRY_MS = [2_000, 5_000];

/** The thread as Chat last listed it, to show while the current one loads. */
export function cachedThread(pod: Pick<PodClient, "cached">, threadId: ThreadId): Thread | undefined {
  for (const status of STATUSES) {
    const match = pod.cached("threads.list", { status, limit: 100 })?.items.find((thread) => thread.id === threadId);
    if (match) return match;
  }
  return undefined;
}

/** For pods without `threads.get`: only finds a thread among the newest 500 of its status. */
async function searchThread(pod: Pick<PodClient, "rpc">, threadId: ThreadId): Promise<Thread | undefined> {
  for (const status of STATUSES) {
    const { items } = await pod.rpc("threads.list", { status, limit: 500 });
    const match = items.find((thread) => thread.id === threadId);
    if (match) return match;
  }
  return undefined;
}

/**
 * Loads one thread, then follows its live updates until the returned function is called. `onChange` gets `undefined`
 * when the pod does not have the thread. A lost or timed out `threads.get` is retried, never replaced by the search.
 */
export function watchThread(
  pod: Pick<PodClient, "rpc" | "onEvent">, threadId: ThreadId, onChange: (thread: Thread | undefined) => void, retryMs: readonly number[] = RETRY_MS,
): () => void {
  let loading = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = (thread: Thread | undefined) => { if (loading) onChange(thread); };
  const load = async (attempt: number): Promise<void> => {
    try {
      settle((await pod.rpc("threads.get", { threadId })).thread);
    } catch (error) {
      if (!loading) return;
      if (error instanceof PodRpcError) {
        if (error.code !== "not_found") return;
        if (!error.message.startsWith("unknown method")) return settle(undefined);
        // Not finding it proves nothing: it may be older than the search reaches.
        const found = await searchThread(pod, threadId).catch(() => undefined);
        if (found) settle(found);
      } else if (retryMs[attempt] !== undefined) {
        timer = setTimeout(() => void load(attempt + 1), retryMs[attempt]);
      }
    }
  };
  void load(0);
  const off = pod.onEvent((event) => {
    if ((event.type !== "thread.updated" && event.type !== "thread.created") || event.thread.id !== threadId) return;
    // Later changes arrive as events too, so a reply still on its way can only be older.
    loading = false;
    clearTimeout(timer);
    onChange(event.thread);
  });
  return () => {
    loading = false;
    clearTimeout(timer);
    off();
  };
}
