import type { HelmCore, PromptMessage } from "@helm/core";
import { CHECKPOINT_VALUE_CHARS, newId, toolInputLine, type AgentRun, type MessageId, type PodId, type RunCheckpoint, type ThreadMessage, type ToolCall, type UnsentFile } from "@helm/protocol";
import { postAgentMessage } from "../agents/messages";
import { WAIT_TOOL } from "./wait-tool";

/** The result of a call that had started when its computer stopped. */
export const UNKNOWN_RESULT = "Unknown: the computer that ran this stopped before the result was known.";

const settled = (call: ToolCall): ToolCall =>
  call.status === "pending" || call.status === "running"
    ? { ...call, status: "failed", error: UNKNOWN_RESULT, finishedAt: new Date().toISOString() }
    : call;

/**
 * Store what a run did before it moved (or started again) as its own part of the reply, under the pod that did it. Texts
 * that pod already stored are not written twice. Call it in the transaction that moves the run.
 */
export function postEarlierPart(core: HelmCore, run: AgentRun, checkpoint: RunCheckpoint | undefined): void {
  const role = core.getRole(run.agentId);
  if (!checkpoint?.steps.length || !role) return;
  const texts = new Map<MessageId, string>();
  const calls: { messageId: MessageId; call: ToolCall }[] = [];
  for (const step of checkpoint.steps) {
    if (step.kind === "tool") calls.push({ messageId: step.messageId, call: settled(step.call) });
    texts.set(step.messageId, (texts.get(step.messageId) ?? "") + (step.kind === "text" ? step.text : ""));
  }
  const post = (id: MessageId, content: string, toolCalls: ToolCall[]) => void postAgentMessage(core, run.threadId, id, {
    content, toolCalls, authorId: role.id, authorName: role.name, runId: run.id, podId: checkpoint.podId,
  });
  let waiting: ToolCall[] = [];
  for (const [messageId, text] of texts) {
    const own = calls.filter((c) => c.messageId === messageId).map((c) => c.call);
    const stored = core.threads.getMessage(messageId);
    waiting.push(...own.filter((call) => !stored?.toolCalls.some((c) => c.id === call.id)));
    if (stored || !text.trim()) continue;
    post(messageId, text.trim(), waiting);
    waiting = [];
  }
  if (waiting.length) post(newId("message") as MessageId, "", waiting);
}

/** Characters of tool results in the note below; the newest calls get them. */
const NOTE_RESULT_CHARS = 100_000;
const NOTE_INPUT_CHARS = 1_000;

/** The owner filled in a secret, and the agent got the path of a file with it. Those files are gone when helmd stops or the run moves. */
const isLostSecret = (call: ToolCall): boolean => /request_secret\b/.test(call.tool) && call.error === undefined && /\\*"delivery\\*":\s*\\*"file/.test(asText(call.output));

/** What `run` did before its present start, as the chat has it. */
const partsOf = (core: HelmCore, run: AgentRun, history: readonly Pick<PromptMessage, "id" | "runId" | "authorType">[]): ThreadMessage[] =>
  history.flatMap((m) => (m.runId === run.id && m.authorType === "agent" ? core.threads.getMessage(m.id) ?? [] : []));

/** The computer where it can be seen how far a run that came here got: where a step has an unknown result, else the last one. */
function computerBefore(core: HelmCore, parts: readonly ThreadMessage[]): PodId | undefined {
  const elsewhere = parts.filter((m) => m.podId && m.podId !== core.podId);
  return (elsewhere.findLast((m) => m.toolCalls.some((c) => c.error === UNKNOWN_RESULT)) ?? elsewhere.at(-1))?.podId;
}

export const podBefore = (core: HelmCore, run: AgentRun): PodId | undefined =>
  computerBefore(core, partsOf(core, run, core.threads.recentTranscript(run.threadId, 200)));

/**
 * For the harness session that goes on with a run: what the first computer did, what is not known, and what must not be
 * done again. Read from the stored parts, so it holds after any number of moves. Undefined for a run that starts fresh.
 * `files`: whether this pod syncs the Cloud folder, and what of it stayed behind on the first computer.
 */
export function goOnNote(core: HelmCore, run: AgentRun, history: readonly PromptMessage[], files: { synced: boolean; behind: readonly UnsentFile[] }): string | undefined {
  if (run.epoch === 1) return undefined;
  const parts = partsOf(core, run, history);
  if (!parts.length) return undefined;
  const from = parts.at(-1)!.podId;
  const moved = !!from && from !== core.podId;
  const back = moved && parts.some((m) => m.podId === core.podId);
  const name = (podId: string | undefined) => (podId && core.podName(podId)) || "another computer";
  const all = parts.flatMap((m) => m.toolCalls).filter((c) => !c.tool.endsWith(WAIT_TOOL));
  const secrets = all.filter(isLostSecret);
  const calls = all.filter((c) => !secrets.includes(c));
  const unknown = calls.filter((c) => c.error === UNKNOWN_RESULT);
  let left = NOTE_RESULT_CHARS;
  const known = calls.filter((c) => c.error !== UNKNOWN_RESULT).reverse().map((c) => {
    const result = asText(c.error ?? c.output);
    const shown = result.slice(0, Math.max(0, left)) + (result.length >= CHECKPOINT_VALUE_CHARS - 1 ? "… [cut here]" : "");
    left -= shown.length;
    return `- ${c.tool} ${toolInputLine(c.input, NOTE_INPUT_CHARS)}\n  ${c.status}${result ? `: ${shown || "[result left out]"}` : ""}`;
  }).reverse();
  const begin = !moved ? "You started this turn, and Helm was restarted in the middle of it. Go on with it now."
    : back ? `You started this turn here, on "${name(core.podId)}". When this computer was away, you went on with it on "${name(from)}"${run.stays ? ", until it had to wait for what is only here" : ""}. You are back on "${name(core.podId)}" now: finish the turn here.`
      : `You started this turn on the computer "${name(from)}". That computer went to sleep or lost its connection, so you go on with the turn here, on "${name(core.podId)}".`;
  const before = name(computerBefore(core, parts));
  return [
    "[system] <helm-go-on>",
    begin,
    `The owner already sees what you wrote so far${parts.some((m) => m.content.trim()) ? ` (${parts.filter((m) => m.content.trim()).map((m) => `[${m.id}]`).join(", ")})` : ""}: go on after it and do not write it again.`,
    ...(known.length ? ["", "Steps that are finished. Do not do them again; here is what they gave:", ...known] : []),
    ...(unknown.length ? ["", "Steps with an UNKNOWN result: they had started, and nobody knows whether they took effect:", ...unknown.map((c) => `- ${c.tool} ${toolInputLine(c.input, NOTE_INPUT_CHARS)}`)] : []),
    ...(secrets.length ? ["", "Secrets that the owner gave as a file. Those files are deleted, so ask for the secret again if you still need it:", ...secrets.map((c) => `- ${c.tool} ${toolInputLine(c.input, NOTE_INPUT_CHARS)}`)] : []),
    "",
    "Rules:",
    ...(moved && !back ? [`- Something may be left over on "${name(from)}": a file, a running process, a step that was half done. Its last seconds may not be listed above. You cannot see it from here.`] : []),
    `- Before you repeat a step with an unknown result, check the real state first (the file, the repository, the service)${back ? ". You are on the computer now where you can" : ""}.`,
    ...(moved && !back ? [
      `- Do not go on here when that could do something twice that cannot be undone or that others see (a message, a payment, a deploy, a delete) and you cannot check whether it happened, or when you need something that is only on "${before}". First do what does not depend on it. Then call ${WAIT_TOOL} and end your turn, telling the owner what waits and that "We can go on when ${before} is online again." Helm goes on with the turn there by itself; the owner need not ask again.`,
    ] : ["- A step that cannot be undone or that others see (a message, a payment, a deploy, a delete): do not repeat it. If you cannot check whether it happened, ask the owner."]),
    ...(back ? ["- The owner may have written in this chat meanwhile. Do not do what they no longer want, or what was done since."] : []),
    ...(moved ? [files.synced
      ? `- Of the files of "${name(from)}", only those in the synced Cloud folder came along, and the newest of them may have stayed behind: look whether a file is here, and as you expect it, before you build on it.`
      : `- No files of "${name(from)}" came along.`] : []),
    ...(moved && files.behind.length ? [`- "${name(from)}" had not sent these files of the Cloud folder yet, so they are missing here or old: ${files.behind.map((f) => f.path).join("; ")}. They come when that computer is back. Do not write them again from memory${back ? ": if you need one and it does not come, say so to the owner" : ": what needs them has to wait for it"}.`] : []),
    "</helm-go-on>",
  ].join("\n");
}

/** For another turn of a chat in which an earlier one waits for its computer. */
export const waitsNote = (core: HelmCore, waiting: AgentRun): string =>
  `An earlier turn of this chat waits for the computer "${core.podName(waiting.podId) ?? "another computer"}" and goes on there by itself once that is online. Do not do its remaining steps here, unless the owner asks for that now.`;

const asText = (value: unknown): string => (value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value) ?? "");
