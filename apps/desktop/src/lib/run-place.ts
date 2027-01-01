import { isTerminalRunStatus, type AgentRun, type PodId, type RunPlacement, type ThreadMessage } from "@helm/protocol";
import type { HelmState } from "../store/useHelmStore";
import { podMachineLabel, type PodLabelState } from "./pod-config";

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

/** Nobody reaches this computer now. One the list does not name was not heard for long. */
export const podAway = (state: Pick<HelmState, "computers" | "connectedPodId">, podId: string): boolean =>
  podId !== state.connectedPodId && state.computers.length > 0 && !state.computers.some((computer) => computer.podId === podId && computer.online);

/** Why nothing happens in this run now, when that is about computers. */
export function runPause(state: Pick<HelmState, "computers" | "connectedPodId" | "checkingRuns" | "threads"> & PodLabelState, run: AgentRun | undefined): { checking: boolean; text: string; why: string } | undefined {
  if (!run || isTerminalRunStatus(run.status)) return undefined;
  if (state.checkingRuns.includes(run.id)) return { checking: true, text: "Waiting for Helm Hub…", why: "While it does not answer, another computer may have gone on with this." };
  if (!podAway(state, run.podId)) return undefined;
  const { label } = podMachineLabel(run.podId, state)!;
  const text = `Waiting for ${label}`;
  if (run.stays) return { checking: false, text, why: `The agent needs what is only on ${label}. It goes on there by itself when ${label} is online again. You can write here meanwhile.` };
  const pinned = state.threads.find((thread) => thread.id === run.threadId)?.pinnedPodId === run.podId;
  return { checking: false, text, why: pinned ? `This chat runs only on ${label}.` : `It goes on when ${label} is back. With Helm Hub, another computer that can do it goes on instead.` };
}

/** A live run that went on elsewhere and has not said anything there yet. After that, the transcript itself shows where it moved. */
export function freshMove(run: AgentRun, messages: readonly ThreadMessage[], movedRuns: Record<string, string>): { from: string; to: string; back: boolean } | undefined {
  // One that waits for its computer did not go on yet.
  if (run.epoch === 1 || isTerminalRunStatus(run.status) || (run.stays && run.status === "queued")) return undefined;
  const parts = messages.filter((message) => message.runId === run.id && message.authorType === "agent" && message.podId);
  const from = parts.length ? parts.at(-1)!.podId : movedRuns[run.id];
  return from && from !== run.podId ? { from, to: run.podId, back: parts.some((message) => message.podId === run.podId) } : undefined;
}
