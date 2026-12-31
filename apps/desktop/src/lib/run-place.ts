import { isTerminalRunStatus, type AgentRun, type PodId, type RunPlacement, type ThreadMessage } from "@helm/protocol";
import type { HelmState } from "../store/useHelmStore";

/** The computers in the owner's order: the ones it names, then the rest by id, as `pickPod` goes through them. */
export function computerOrder(placement: RunPlacement, podIds: readonly PodId[]): RunPlacement["order"] {
  return [...new Set([...placement.order, "here" as const, ...[...podIds].sort()])];
}

/** `order` with `item` one place up or down among the `shown` ones. Computers this pod does not know keep their place. */
export function moveComputer(order: RunPlacement["order"], shown: readonly string[], item: string, by: -1 | 1): RunPlacement["order"] {
  const neighbour = shown[shown.indexOf(item) + by];
  const moving = order.find((entry) => entry === item);
  if (!neighbour || !moving) return order;
  const rest = order.filter((entry) => entry !== item);
  const at = rest.findIndex((entry) => entry === neighbour) + (by === 1 ? 1 : 0);
  return [...rest.slice(0, at), moving, ...rest.slice(at)];
}

export const podAway = (state: Pick<HelmState, "pods" | "connectedPodId">, podId: string): boolean =>
  podId !== state.connectedPodId && state.pods.find((pod) => pod.id === podId)?.status === "offline";

/** Nobody works on this run now: the computer that has it is away. */
export const runWaits = (state: Pick<HelmState, "pods" | "connectedPodId">, run: AgentRun): boolean =>
  !isTerminalRunStatus(run.status) && podAway(state, run.podId);

/** A live run that went on elsewhere and has not said anything there yet. After that, the transcript itself shows where it moved. */
export function freshMove(run: AgentRun, messages: readonly ThreadMessage[], movedRuns: Record<string, string>): { from: string; to: string } | undefined {
  if (run.epoch === 1 || isTerminalRunStatus(run.status)) return undefined;
  const last = messages.findLast((message) => message.runId === run.id && message.authorType === "agent" && message.podId);
  const from = last ? last.podId : movedRuns[run.id];
  return from && from !== run.podId ? { from, to: run.podId } : undefined;
}
