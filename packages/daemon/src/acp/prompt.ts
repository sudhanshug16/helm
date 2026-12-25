import type { PromptMessage } from "@helm/core";
import type { AgentRole, Thread, ThreadMessage } from "@helm/protocol";
import { hasPromptContent, withAttachments, type AttachmentResolver } from "../attachments/prompt";

/** What the prompt helpers need from core: which thread a run belongs to, and thread lineage. */
export interface PromptCore {
  runs: { get(id: string): { threadId: string } | undefined };
  getThread?(id: string): (Pick<Thread, "id" | "parentThreadId" | "branchFromMessageId"> & { createdAt?: string }) | undefined;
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
export function messageOrigins(core: PromptCore, role: Pick<AgentRole, "id">, thread: Pick<Thread, "id">): {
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
  return `[${m.id}] ${m.authorName || m.authorId} (${m.authorType}): ${withAttachments(m, resolveAttachment)}`;
}

/**
 * Where a harness session's cursor lands after a turn that received steering messages mid-turn:
 * past `lastSeen`, over the steered messages (and the run's own replies), stopping at the first
 * message that was not delivered to the turn so it is still sent next.
 */
export function steeredCursor(
  history: readonly { id: string; runId?: string; content: string; attachments?: readonly unknown[] }[],
  lastSeen: string | undefined,
  steered: ReadonlySet<string>,
  runId: string,
): string | undefined {
  if (!steered.size) return lastSeen;
  const idx = lastSeen ? history.findIndex((m) => m.id === lastSeen) : -1;
  let cursor = lastSeen;
  for (const m of history.slice(idx + 1)) {
    if (steered.has(m.id)) cursor = m.id;
    else if (m.runId === runId || !hasPromptContent(m)) continue;
    else break;
  }
  return cursor;
}

export interface PromptCursor {
  /** First prompt of a harness session: send the whole transcript. */
  fresh: boolean;
  /** Last thread message the harness session already processed. */
  lastMessageId?: string;
  /** The session's previous turn was cancelled / interrupted before it finished. */
  interrupted?: boolean;
}

/**
 * The prompt lines for one harness turn (shared by generic ACP, `codex app-server` and the `claude`
 * CLI): the whole transcript on a fresh session, else every message after `lastMessageId` except
 * this thread's own prior replies (the harness already has those). Messages the same role sent
 * from another thread are always delivered and labelled so the model reads them as instructions.
 */
export function promptLines(input: PromptInput, cursor: PromptCursor, core: PromptCore, resolveAttachment?: AttachmentResolver): string[] {
  return promptTurn(input, cursor, core, resolveAttachment).lines;
}

export interface PromptInput {
  history: PromptMessage[];
  note?: string;
  role: Pick<AgentRole, "id">;
  thread: Pick<Thread, "id">;
}

/** {@link promptLines} plus the messages they came from, so a harness can send their images natively too. */
export function promptTurn(
  input: PromptInput,
  cursor: PromptCursor,
  core: PromptCore,
  resolveAttachment?: AttachmentResolver,
): { lines: string[]; messages: PromptMessage[] } {
  const { origin, sourceThread } = messageOrigins(core, input.role, input.thread);
  const fmt = (m: PromptMessage): string => {
    const o = origin(m);
    let tag: string = m.authorType;
    if (o === "own") tag = `${m.authorType}, you`;
    else if (o === "same_role_elsewhere") {
      const from = sourceThread(m);
      tag = `${m.authorType}, from another thread${from && from !== input.thread.id ? ` ${from}` : ""}`;
    }
    return `[${m.id}] ${m.authorName || m.authorId} (${tag}): ${withAttachments(m, resolveAttachment)}`;
  };
  let msgs: PromptMessage[];
  if (cursor.fresh) {
    msgs = input.history.filter(hasPromptContent);
  } else {
    const last = cursor.lastMessageId;
    const idx = last ? input.history.findIndex((m) => m.id === last) : -1;
    const after = idx >= 0 ? input.history.slice(idx + 1) : last ? input.history.filter((m) => m.id > last) : input.history;
    msgs = after.filter((m) => hasPromptContent(m) && origin(m) !== "own");
  }
  const lines: string[] = [];
  if (!cursor.fresh && cursor.interrupted) {
    lines.push("[system] Your previous turn was stopped before it finished. Read the messages below and follow the newest instructions.");
  }
  lines.push(...msgs.map(fmt));
  if (input.note) lines.push(`[system] ${input.note}`);
  if (!msgs.length && !input.note) {
    lines.push(cursor.fresh ? "[system] You were started without a message. Check your tasks and continue." : "[system] Continue.");
  }
  return { lines, messages: msgs };
}

/**
 * Where a harness session's cursor lands after a turn. A completed turn processed everything up to
 * `lastSeen`. A cancelled / failed turn only counts as having processed its prompt when it already
 * produced output (text or tool calls); otherwise the next turn re-delivers those messages.
 * Messages that arrived during the turn are newer than `lastSeen`, so they are always delivered next.
 */
export function nextCursor(
  previous: string | undefined,
  lastSeen: string | undefined,
  outcome: { completed: boolean; producedOutput: boolean },
): string | undefined {
  if (!lastSeen) return previous;
  return outcome.completed || outcome.producedOutput ? lastSeen : previous;
}

/** What a harness session remembers about the volatile (memory / context) prompt it last received. */
export interface VolatileCursor {
  /** `MemoryEngine.memoryRev` when the session last received the volatile block. */
  lastMemoryRev?: number;
  /** Hash of the volatile text last sent (skips re-sending an unchanged block after an unrelated memory write). */
  lastVolatileHash?: string;
}

/**
 * The volatile part of Helm's system prompt (working memory, guides, context) to prepend to this harness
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
