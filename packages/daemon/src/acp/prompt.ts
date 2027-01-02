import type { PromptMessage } from "@helm/core";
import { CONTINUITY_MODEL_NOTE, messageParts, plainText, sanitizeDisplayName, toolInputLine, type AgentRole, type ChatUi, type MessageOrder, type RunWork, type Thread, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { formatMessageAttachments, type AttachmentResolver } from "../attachments/prompt";

/** What the prompt helpers need from core: which thread and pod a run belongs to, thread lineage, stored tool calls, and inline UIs. */
export interface PromptCore {
  podId: string;
  podName(id: string): string | undefined;
  runs: { get(id: string): { threadId: string; podId?: string } | undefined };
  threads: { getMessage(id: string): { toolCalls: ToolCall[]; order?: MessageOrder } | undefined };
  chatUis?: { listByThread(threadId: string): ChatUi[] };
  getThread?(id: string): (Pick<Thread, "id" | "parentThreadId" | "branchFromMessageId"> & { createdAt?: string }) | undefined;
}

/**
 * Canonical message body for model history (when starting fresh, switching harnesses/tools, or moving
 * between computers): runs through `messageParts` + `plainText(..., { mode: "model" })` so inline UIs
 * appear in interleaved order as their fallback, `<helm_…>` XML becomes clean structured context,
 * and attachments keep their local paths / inline text.
 */
export function promptMessageBody(
  core: PromptCore,
  m: PromptMessage,
  threadUis: readonly ChatUi[],
  resolveAttachment?: AttachmentResolver,
): string {
  let toolCalls: ToolCall[] = [];
  let order: MessageOrder | undefined;
  if (threadUis.length > 0 && m.authorType === "agent") {
    const stored = core.threads.getMessage(m.id);
    if (stored) {
      toolCalls = stored.toolCalls;
      order = stored.order;
    }
  }
  const parts = messageParts(
    {
      id: m.id,
      authorType: m.authorType,
      authorId: m.authorId,
      authorName: m.authorName,
      content: m.content,
      attachments: m.attachments,
      toolCalls,
      ...(order?.length ? { order } : {}),
    },
    threadUis.length ? { uis: threadUis } : {},
  );
  const text = plainText(parts, { mode: "model" });
  const att = m.attachments?.length ? formatMessageAttachments(m.attachments, resolveAttachment) : "";
  if (text && att) return `${text}\n${att}`;
  return text || att;
}

/** Who a history message came from, relative to the agent running this thread. */
export type MessageOrigin = "own" | "same_role_elsewhere" | "other";

/**
 * Classify thread messages for one agent turn. Helm runs a single canonical agent, so the parent
 * chat, its handoff workers and its forks all share one `roleId`: the author id cannot tell a
 * self-reply from a cross-thread message. The **run** decides instead. A message is this thread's
 * **own** prior reply only when its run belongs to this thread, or to a thread this one was forked
 * from **and** the message is part of the copied history (created no later than the fork). Any
 * agent message whose run belongs to another thread (`helm_thread_send` / `helm_thread_reply` from
 * a parent or sibling chat, a `helm_handoff` result posted back into the parent, a parent steering
 * its fork) is an incoming message, never the agent's own utterance, even though `authorId` matches.
 */
export function messageOrigins(core: Pick<PromptCore, "runs" | "getThread">, role: Pick<AgentRole, "id">, thread: Pick<Thread, "id">): {
  origin: (m: PromptMessage) => MessageOrigin;
  /** Thread the cross-thread message was sent from, when known. */
  sourceThread: (m: PromptMessage) => string | undefined;
} {
  // Thread id -> latest createdAt a message carrying that thread's run can have and still be a
  // copied (own) message. `undefined` = no bound (this thread, or lineage without timestamps).
  const own = new Map<string, string | undefined>([[thread.id, undefined]]);
  // Forks carry copies of the parent's history (with the parent's run ids) up to the branch point.
  let cur = core.getThread?.(thread.id);
  let cutoff: string | undefined;
  for (let depth = 0; cur?.branchFromMessageId && cur.parentThreadId && depth < 20; depth++) {
    // Copies into `cur` predate its creation; deeper ancestors are bounded by the earliest fork.
    if (cur.createdAt && (!cutoff || cur.createdAt < cutoff)) cutoff = cur.createdAt;
    if (!own.has(cur.parentThreadId)) own.set(cur.parentThreadId, cutoff);
    cur = core.getThread?.(cur.parentThreadId);
  }
  const runThread = (runId: string): string | undefined => {
    try {
      return core.runs.get(runId)?.threadId;
    } catch {
      return undefined;
    }
  };
  const isOwnRunThread = (t: string, m: PromptMessage): boolean => {
    if (!own.has(t)) return false;
    const bound = own.get(t);
    return bound === undefined || !m.createdAt || m.createdAt <= bound;
  };
  const origin = (m: PromptMessage): MessageOrigin => {
    if (m.authorType !== "agent") return "other";
    const t = m.runId ? runThread(m.runId) : undefined;
    // A run known to belong to another thread: incoming cross-thread message, whatever the role.
    if (t !== undefined && !isOwnRunThread(t, m)) return "same_role_elsewhere";
    if (m.authorId !== role.id) return "other";
    if (!m.runId) return "same_role_elsewhere";
    // An unknown run (pruned / remote) cannot be proven foreign: keep the historical "own" reading.
    return "own";
  };
  return { origin, sourceThread: (m) => (m.runId ? runThread(m.runId) : undefined) };
}

/**
 * One steering message as the harness sees it: the same `[id] Author (type): content` line the
 * transcript prompts use, so a message injected into a live turn reads like any other.
 */
export function steeringLine(
  m: Pick<ThreadMessage, "id" | "authorName" | "authorId" | "authorType" | "content"> & Partial<Pick<ThreadMessage, "attachments">>,
  resolveAttachment?: AttachmentResolver,
): string {
  const parts = messageParts({
    id: m.id,
    authorType: m.authorType,
    authorId: m.authorId,
    authorName: m.authorName,
    content: m.content,
    attachments: m.attachments ?? [],
    toolCalls: [],
  });
  const text = plainText(parts, { mode: "model" });
  const att = m.attachments?.length ? formatMessageAttachments(m.attachments, resolveAttachment) : "";
  const body = text && att ? `${text}\n${att}` : text || att;
  const author = sanitizeDisplayName(m.authorName || m.authorId) || m.authorId;
  return `[${m.id}] ${author} (${m.authorType}): ${body}`;
}

/**
 * What a harness session has taken in; its next prompt is every other message. A position in the transcript
 * cannot say this: messages are ordered by when they were written, so one written on another pod can sync in
 * before the last one this session read. Neither can "the agent wrote it": a reply is only in the session's own
 * context when this session produced it, not another pod, another harness or a direct-API run of the same chat.
 */
export interface SessionCursor {
  /** Messages it was given, in a prompt or steered into a turn. Empty: nothing yet, so send the whole transcript. */
  seen: Set<string>;
  /** Runs it executed: what they wrote is its own output. */
  runs: Set<string>;
  /** Its previous turn was cancelled / interrupted before it finished. */
  interrupted?: boolean;
}

export const newCursor = (): SessionCursor => ({ seen: new Set(), runs: new Set() });

/**
 * Record what a turn processed: its history and the messages steered into it. Call it when the turn completed, or was
 * cancelled after it produced output (text or tool calls); otherwise the next turn delivers those messages again.
 */
export function markSeen(cursor: SessionCursor, history: readonly { id: string }[], steered: Iterable<string> = []): void {
  for (const m of history) cursor.seen.add(m.id);
  for (const id of steered) cursor.seen.add(id);
}

/** Tool calls of other pods' replies listed in one prompt, newest first. */
const MAX_REMOTE_TOOL_CALLS = 100;
const REMOTE_TOOL_CALL_CHARS = 160;

/** What an own reply did on another pod, one line per call without outputs. Lists the newest `max` calls and counts the rest. */
function remoteToolLines(calls: readonly ToolCall[], max: number): string {
  const shown = calls.slice(Math.max(0, calls.length - max));
  const lines = shown.map((c) => {
    const input = toolInputLine(c.input, REMOTE_TOOL_CALL_CHARS);
    return `- ${c.tool}${input ? ` ${input}` : ""}${c.status === "succeeded" ? "" : ` (${c.status})`}`;
  });
  if (shown.length < calls.length) lines.unshift(`- …${calls.length - shown.length} earlier calls not listed`);
  return `[Tools you used there]\n${lines.join("\n")}`;
}

/**
 * The prompt lines for one harness turn (shared by generic ACP, `codex app-server` and the `claude`
 * CLI): the whole transcript on a fresh session, else every message the session has not taken in (see
 * {@link SessionCursor}). Own replies made on another pod are labelled as such and list the tools used there.
 * Messages the same role sent from another thread are labelled so the model reads them as instructions.
 */
export function promptLines(input: PromptInput, cursor: SessionCursor, core: PromptCore, resolveAttachment?: AttachmentResolver): string[] {
  return promptTurn(input, cursor, core, resolveAttachment).lines;
}

export interface PromptInput {
  history: PromptMessage[];
  role: Pick<AgentRole, "id">;
  thread: Pick<Thread, "id">;
  /** Last line of the prompt: how to go on with a run that began elsewhere or before a restart. */
  goOn?: string;
  /** Something Helm has to say about this turn only, which a resumed session has to hear too. */
  notice?: string;
}

/** {@link promptLines} plus the messages they came from, so a harness can send their images natively too. */
export function promptTurn(
  input: PromptInput,
  cursor: SessionCursor,
  core: PromptCore,
  resolveAttachment?: AttachmentResolver,
): { lines: string[]; messages: PromptMessage[] } {
  const { origin, sourceThread } = messageOrigins(core, input.role, input.thread);
  /** The other pod an own reply was made on. A fork's copies carry the pod that forked, so there the run tells. */
  const remotePod = (m: PromptMessage): string | undefined => {
    if (origin(m) !== "own") return undefined;
    const run = m.runId ? core.runs.get(m.runId) : undefined;
    const pod = run && run.threadId !== input.thread.id ? run.podId : m.podId ?? run?.podId;
    return pod === core.podId ? undefined : pod;
  };
  const produced = (m: PromptMessage): boolean => !!m.runId && cursor.runs.has(m.runId) && origin(m) === "own" && !remotePod(m);
  const fresh = !cursor.seen.size;
  const pending = fresh ? input.history : input.history.filter((m) => !cursor.seen.has(m.id) && !produced(m));
  const tools = new Map<string, string>();
  let left = MAX_REMOTE_TOOL_CALLS;
  for (let i = pending.length - 1; i >= 0; i--) {
    const m = pending[i]!;
    const calls = remotePod(m) ? core.threads.getMessage(m.id)?.toolCalls : undefined;
    if (!calls?.length) continue;
    tools.set(m.id, remoteToolLines(calls, left));
    left = Math.max(0, left - calls.length);
  }
  const threadUis = core.chatUis?.listByThread(input.thread.id) ?? [];
  const bodies = new Map<string, string>();
  for (const m of pending) {
    if (m.authorType === "system" && m.authorId === "helm-continuity") {
      bodies.set(m.id, CONTINUITY_MODEL_NOTE);
      continue;
    }
    const body = promptMessageBody(core, m, threadUis, resolveAttachment);
    if (body) bodies.set(m.id, body);
  }
  const fmt = (m: PromptMessage): string => {
    const o = origin(m);
    let tag: string = m.authorType;
    if (o === "own") {
      const pod = remotePod(m);
      const podLabel = pod ? sanitizeDisplayName(core.podName(pod)) : "";
      tag = `${m.authorType}, you${pod ? `, your earlier reply on another machine${podLabel ? ` "${podLabel}"` : ""}` : ""}`;
    } else if (o === "same_role_elsewhere") {
      const from = sourceThread(m);
      tag = `${m.authorType}, from another thread${from && from !== input.thread.id ? ` ${from}` : ""}`;
    }
    const author = m.authorType === "system" && m.authorId === "helm-continuity"
      ? "Helm"
      : sanitizeDisplayName(m.authorName || m.authorId) || m.authorId;
    const body = [bodies.get(m.id), tools.get(m.id)].filter(Boolean).join("\n");
    return `[${m.id}] ${author} (${tag}): ${body}`;
  };
  // A reply stopped on another pod can hold only tool calls, or an agent reply can hold an inline UI.
  const msgs = pending.filter((m) => bodies.has(m.id) || tools.has(m.id));
  const lines: string[] = [];
  if (!fresh && cursor.interrupted) {
    lines.push("[system] Your previous turn was stopped before it finished. Read the messages below and follow the newest instructions.");
  }
  if (input.notice) lines.push(`[system] ${input.notice}`);
  lines.push(...msgs.map(fmt));
  if (input.goOn) lines.push(input.goOn);
  else if (!msgs.length) {
    lines.push(fresh ? "[system] You were started without a message. Check your tasks and continue." : "[system] Continue.");
  }
  return { lines, messages: msgs };
}

/** Most ended calls that the next turn is told about. */
const MAX_ENDED_IN_NOTICE = 20;

/** Tells an agent what ended although it thinks it is still running. */
export function endedNotice(ended: readonly RunWork[]): string | undefined {
  if (!ended.length) return undefined;
  const lines = ended.slice(-MAX_ENDED_IN_NOTICE).map(({ title, label }) => `- ${title}${label ? ` (${label})` : ""}`);
  return [
    "Your turn before this one was stopped, and that ended what it still had running:",
    ...lines,
    "None of it is running any more: do not say or assume that it is. Before you start any of it again, look for what it left behind, such as a partial download, and resume from there if that is possible.",
  ].join("\n");
}

/** What a harness session remembers about the volatile (memory / context) prompt it last received. */
export interface VolatileCursor {
  /** `HelmCore.memoryRev` when the session last received the volatile block. */
  lastMemoryRev?: number;
  /** Hash of the volatile text last sent (skips re-sending an unchanged block after an unrelated memory write). */
  lastVolatileHash?: string;
}

/**
 * The volatile part of Helm's system prompt (memory, skills, context) to prepend to this harness
 * turn, or `undefined`. A fresh session always gets it; a live session gets it again only when memory
 * changed since (`memoryRev !== lastMemoryRev`) and the text actually differs. Advances `cursor` when it
 * returns a block. The harness session itself (Codex thread, Claude session, ACP session) is never reset.
 */
export function volatileBlock(
  input: { volatile?: string; memoryRev?: number },
  cursor: VolatileCursor,
  fresh: boolean,
): string | undefined {
  const text = input.volatile?.trim();
  if (!text) return undefined;
  const hash = Bun.hash(text).toString(36);
  if (!fresh && input.memoryRev === cursor.lastMemoryRev) return undefined;
  if (!fresh && hash === cursor.lastVolatileHash) {
    cursor.lastMemoryRev = input.memoryRev;
    return undefined;
  }
  cursor.lastMemoryRev = input.memoryRev;
  cursor.lastVolatileHash = hash;
  return fresh
    ? `<helm-context-volatile>\n${text}\n</helm-context-volatile>`
    : `<helm-context-update>\nHelm memory / context changed since your last turn. This replaces the earlier volatile context:\n${text}\n</helm-context-update>`;
}

/** Short stable hash of the stable system prompt, for harness session keys. */
export const promptKey = (stable: string): string => Bun.hash(stable).toString(36);
