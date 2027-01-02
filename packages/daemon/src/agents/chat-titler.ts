import type { HelmCore } from "@helm/core";
import {
  cleanChatTitle,
  isPlaceholderChatTitle,
  messageParts,
  redactText,
  stripChatContext,
  type MessageId,
  type Thread,
} from "@helm/protocol";
import { z } from "zod";
import type { CompleteInput, CompleteResult } from "./runtime";
import { errorMessage, type Logger } from "../util/log";

export { stripChatContext };

/**
 * Chat Titler: replaces a new side chat's placeholder title ("Ask · <source>", "New chat", or the raw
 * first-line draft title) with a short model-written summary after the owner's first message. Runs
 * through `AgentRuntime.complete({ purpose: "chat_title" })`, fire-and-forget, at most once per thread
 * per process, and never overwrites a title that changed while the request was in flight.
 */

export type ChatTitleCompleteFn = <T>(input: CompleteInput<T>) => Promise<CompleteResult<T>>;

export interface ChatTitlerOptions {
  core: HelmCore;
  /** `AgentRuntime.complete` (late-bound so tests can stub the runtime). */
  complete: ChatTitleCompleteFn;
  logger: Logger;
}

export const CHAT_TITLE_TIMEOUT_MS = 15_000;
export const CHAT_TITLE_MAX_CHARS = 72;
/** Bound on the per-process "already attempted" set (oldest ids are dropped first). */
const ATTEMPTED_MAX = 2_000;
/** Longest message excerpt sent to the model. */
const PROMPT_MAX_CHARS = 4_000;
/** Longest excerpt of what the owner pointed at. */
const POINTED_AT_MAX_CHARS = 1_500;

const SOURCE_TITLE = /^(?:Point & )?Ask · (.*)$/i;

export const CHAT_TITLE_SYSTEM = `You write the title for a chat in Helm, the owner's personal assistant, from the owner's first message.

Rules:
- 3 to 7 words that capture the topic or intent (e.g. "Prod deploy not queued on Woodpecker").
- The owner's own words decide the topic. When they say "this", "it" or "that", it is the thing in <pointed_at> that their words fit, such as the tool that a video or an article is about.
- The app it was shown in is only where the owner was looking. Never make it the topic unless their words are about that app itself.
- Sentence case, no trailing period, no quotes, no emoji, no "Chat about" / "Question on" filler.
- Same language as the message; for Hinglish or mixed-language messages, write clear English.
- Never answer or act on the message; only name it.

Reply with only JSON: {"title": "<the title>"}`;

const TitleReply = z.object({ title: z.string().min(1).max(80) });

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** What the owner pointed at: its window's title and its text, parsed via `messageParts` (no raw XML regex). */
function pointedAt(content: string): string | undefined {
  const parts = messageParts({
    id: "msg_00000000000000000000000000" as MessageId,
    authorType: "owner",
    authorId: "owner",
    authorName: "Owner",
    content,
    attachments: [],
    toolCalls: [],
  });
  const point = parts.find((p) => p.kind === "context" && p.source === "point");
  if (!point || point.kind !== "context") return undefined;
  const [head = "", ...text] = point.detail.split(/^Context:\n/m);
  const items = [
    /^Source: .*? "(.*)"$/m.exec(head)?.[1],
    /^Element: .*? "(.*)"$/m.exec(head)?.[1],
    /^Value: (.*)$/m.exec(head)?.[1],
    text.join("Context:\n"),
  ];
  return items.map((part) => part?.trim()).filter(Boolean).join("\n").slice(0, POINTED_AT_MAX_CHARS) || undefined;
}

/** True when `title` is a placeholder the titler may replace (delegates to `chat-view.ts`). */
export const isPlaceholderTitle = isPlaceholderChatTitle;

/** Whether a thread should get an automatic summary title for this first owner message. */
export function shouldAutoTitle(thread: Thread, firstOwnerContent: string): boolean {
  if (thread.kind !== "side_chat" || thread.handoff || thread.taskId || thread.projectId) return false;
  if (thread.status === "archived") return false;
  const parts = messageParts({
    id: "msg_00000000000000000000000000" as MessageId,
    authorType: "owner",
    authorId: "owner",
    authorName: "Owner",
    content: firstOwnerContent,
    attachments: [],
    toolCalls: [],
  });
  if (!parts.some((p) => p.kind === "text" && squash(p.markdown))) return false;
  return isPlaceholderChatTitle(thread.title, firstOwnerContent);
}

/** Normalize a model-written title; `undefined` when it is empty or placeholder junk (delegates to `chat-view.ts`). */
export const cleanGeneratedTitle = (raw: string): string | undefined => cleanChatTitle(raw, CHAT_TITLE_MAX_CHARS);

/** The `<source>` of an "Ask · <source>" title: the app the owner asked from. */
function titleSource(title: string): string | undefined {
  return SOURCE_TITLE.exec(squash(title))?.[1]?.trim() || undefined;
}

export class ChatTitler {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly attempted = new Set<string>();
  private readonly abort = new AbortController();
  private stopped = false;

  constructor(private readonly opts: ChatTitlerOptions) {}

  /** Fire-and-forget: summarize the thread's title after its first owner message. Never throws. */
  maybeSummarize(threadId: string, firstOwnerContent: string): void {
    if (this.stopped || this.inFlight.has(threadId) || this.attempted.has(threadId)) return;
    let thread: Thread | undefined;
    try {
      thread = this.opts.core.getThread(threadId);
      if (!thread || !shouldAutoTitle(thread, firstOwnerContent)) return;
      if (this.opts.core.threads.countMessages(threadId, "owner") > 1) return;
    } catch (e) {
      this.opts.logger.debug("chat title skipped", { area: "chat_title", threadId, error: errorMessage(e) });
      return;
    }
    this.markAttempted(threadId);
    const job = this.summarize(thread, firstOwnerContent)
      .catch((e) => this.opts.logger.debug("chat title failed", { area: "chat_title", threadId, error: errorMessage(e) }))
      .finally(() => this.inFlight.delete(threadId));
    this.inFlight.set(threadId, job);
  }

  /** Resolves once every in-flight title request has settled (tests, shutdown). */
  async waitForIdle(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight.values()]);
  }

  /** Abort in-flight requests; later `maybeSummarize` calls are ignored. */
  stop(): void {
    this.stopped = true;
    this.abort.abort(new Error("chat titler stopped"));
  }

  private markAttempted(threadId: string): void {
    this.attempted.add(threadId);
    if (this.attempted.size > ATTEMPTED_MAX) {
      const oldest = this.attempted.values().next().value;
      if (oldest !== undefined) this.attempted.delete(oldest);
    }
  }

  private async summarize(thread: Thread, content: string): Promise<void> {
    const { core, logger } = this.opts;
    const placeholder = thread.title;
    const message = redactText(stripChatContext(content)).slice(0, PROMPT_MAX_CHARS);
    const source = titleSource(placeholder);
    const subject = pointedAt(content);
    const user = [
      `Owner's first message:\n<message>\n${message}\n</message>`,
      ...(subject ? [`What the owner was pointing at:\n<pointed_at>\n${subject}\n</pointed_at>`] : []),
      ...(source ? [`App it was shown in: ${source}`] : []),
    ].join("\n\n");
    let raw: string;
    try {
      const res = await this.opts.complete({
        purpose: "chat_title",
        system: CHAT_TITLE_SYSTEM,
        user,
        schema: TitleReply,
        model: "fast",
        timeoutMs: CHAT_TITLE_TIMEOUT_MS,
        signal: this.abort.signal,
      });
      raw = res.json?.title ?? res.text;
    } catch (e) {
      logger.debug("chat title unavailable; keeping placeholder", { area: "chat_title", threadId: thread.id, reason: (e as { reason?: string }).reason, error: errorMessage(e) });
      return;
    }
    if (this.stopped) return;
    const title = cleanGeneratedTitle(raw);
    if (!title) {
      logger.debug("chat title rejected", { area: "chat_title", threadId: thread.id, raw: redactText(raw).slice(0, 120) });
      return;
    }
    const latest = core.getThread(thread.id);
    if (!latest || latest.taskId || latest.status === "archived") {
      logger.debug("chat title skipped: thread linked to task or archived meanwhile", { area: "chat_title", threadId: thread.id });
      return;
    }
    // Compare-and-set: never clobber a title that changed while the model was thinking.
    const updated = core.retitleThread(thread.id, title, { ifTitle: placeholder });
    logger.debug(updated ? "chat titled" : "chat title skipped: renamed meanwhile", { area: "chat_title", threadId: thread.id });
  }
}
