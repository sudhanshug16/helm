import type { SyncCursor } from "@helm/protocol";

export interface PodCandidate {
  url: string;
  latencyMs: number;
  /** How much of the op log the pod has. Missing when it did not say. */
  cursor?: SyncCursor;
}

/** Whether a pod at `cursor` has everything `known` has. */
export const covers = (cursor: SyncCursor, known: SyncCursor): boolean =>
  Object.entries(known).every(([podId, seq]) => (cursor[podId] ?? 0) >= seq);

/** The candidate that lacks the fewest changes any of them has. Equally fresh ones: the fastest. */
export function freshest(candidates: readonly PodCandidate[]): PodCandidate | undefined {
  const newest: SyncCursor = {};
  for (const { cursor = {} } of candidates) {
    for (const [podId, seq] of Object.entries(cursor)) newest[podId] = Math.max(newest[podId] ?? 0, seq);
  }
  const lacks = ({ cursor }: PodCandidate) => cursor
    ? Object.entries(newest).reduce((sum, [podId, seq]) => sum + seq - (cursor[podId] ?? 0), 0)
    : Infinity;
  return candidates.map((pod) => ({ pod, lacks: lacks(pod) }))
    .sort((a, b) => (a.lacks === b.lacks ? a.pod.latencyMs - b.pod.latencyMs : a.lacks - b.lacks))[0]?.pod;
}
