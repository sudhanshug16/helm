import { isTerminalRunStatus, NOBODY, RUN_CHECKING_TEXT, RUN_CHECKING_WHY, runWaitingForComputer, runWaitingText, type AgentRole, type AgentRun, type PodId, type RunPlacement, type ThreadMessage } from "@helm/protocol";
import type { HelmState } from "../store/useHelmStore";
import { podMachineLabel, type PodLabelState } from "./pod-config";

/** The computers in the owner's order: the ones it names, then always-on ones, then the rest by id, as `pickPod` goes through them. */
export function computerOrder(placement: RunPlacement, podIds: readonly PodId[], alwaysOn: readonly string[] = []): RunPlacement["order"] {
  const unlisted = [...podIds].sort((a, b) => Number(alwaysOn.includes(b)) - Number(alwaysOn.includes(a)) || a.localeCompare(b));
  return [...new Set([...placement.order, "here" as const, ...unlisted])];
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

/** Nobody reaches this computer now. One the list does not name was not heard for long. NOBODY is never a computer. */
export const podAway = (state: Pick<HelmState, "computers" | "connectedPodId">, podId: string): boolean =>
  podId !== NOBODY && podId !== state.connectedPodId && state.computers.length > 0 && !state.computers.some((computer) => computer.podId === podId && computer.online);

export interface RunPauseInfo {
  checking: boolean;
  /** True when the owner can move or continue this waiting turn on this computer right now. */
  canRunHere: boolean;
  /** Name of the offline computer this turn is waiting for, when known. */
  computer?: string;
  /** ISO timestamp when this turn began waiting, when known. */
  since?: string;
  text: string;
  why: string;
}

/** Name of the offline computer a live run is waiting for, without reading `threads` or scanning `runs`. */
export function waitingComputerForRun(state: Pick<HelmState, "computers" | "connectedPodId" | "checkingRuns"> & PodLabelState, run: AgentRun | undefined): string | undefined {
  if (!run || isTerminalRunStatus(run.status)) return undefined;
  if (state.checkingRuns.includes(run.id)) return undefined;
  if (run.podId === NOBODY) return "computer";
  if (!podAway(state, run.podId)) return undefined;
  return podMachineLabel(run.podId, state)?.label ?? "computer";
}

/** Why nothing happens in this run now, when that is about computers. */
export function runPause(state: Pick<HelmState, "computers" | "connectedPodId" | "checkingRuns" | "threads"> & { roles?: readonly Pick<AgentRole, "id" | "modelConfig">[] } & PodLabelState, run: AgentRun | undefined): RunPauseInfo | undefined {
  if (!run || isTerminalRunStatus(run.status)) return undefined;
  if (state.checkingRuns.includes(run.id)) return { checking: true, canRunHere: true, text: RUN_CHECKING_TEXT, why: RUN_CHECKING_WHY };
  const thread = state.threads.find((item) => item.id === run.threadId);
  const since = run.startedAt ?? run.dueAt ?? run.createdAt ?? thread?.updatedAt;
  if (run.podId === NOBODY) {
    const role = state.roles?.find((item) => item.id === run.agentId);
    const wait = runWaitingForComputer(role?.modelConfig);
    return {
      checking: false,
      canRunHere: false,
      ...(since && { since }),
      text: wait.text,
      why: wait.why,
    };
  }
  if (!podAway(state, run.podId)) return undefined;
  const { label } = podMachineLabel(run.podId, state)!;
  const text = runWaitingText(label);
  if (run.stays) {
    return {
      checking: false,
      canRunHere: true,
      computer: label,
      ...(since && { since }),
      text,
      why: `The agent needs what is only on ${label}. It goes on there by itself when ${label} is online again. You can write here meanwhile.`,
    };
  }
  const pinned = thread?.pinnedPodId === run.podId;
  return {
    checking: false,
    canRunHere: true,
    computer: label,
    ...(since && { since }),
    text,
    why: pinned ? `This chat runs only on ${label}. ${label} is offline.` : `${label} is offline. It goes on when ${label} is back, or you can run it on this computer instead.`,
  };
}

/** A live run that went on elsewhere and has not said anything there yet. After that, the transcript itself shows where it moved. */
export function freshMove(run: AgentRun, messages: readonly ThreadMessage[], movedRuns: Record<string, string>): { from: string; to: string; back: boolean } | undefined {
  // One that waits for its computer did not go on yet.
  if (run.epoch === 1 || run.podId === NOBODY || isTerminalRunStatus(run.status) || (run.stays && run.status === "queued")) return undefined;
  const parts = messages
    .filter((message) => message.runId === run.id && message.authorType === "agent" && message.podId && message.podId !== NOBODY)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const from = parts.length ? parts.at(-1)!.podId : movedRuns[run.id];
  return from && from !== NOBODY && from !== run.podId ? { from, to: run.podId, back: parts.some((message) => message.podId === run.podId) } : undefined;
}
