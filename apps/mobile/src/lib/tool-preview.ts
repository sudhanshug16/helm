import type { AgentRun, MessageId, RpcInput, ThreadId, ThreadMessage, ToolCall, ToolValueKey } from "@helm/protocol";
import { sameValue } from "./equality";

const PAGE = 40;
/** Characters of a tool call's input, output or error shown when it is expanded. */
export const TOOL_PREVIEW_CHARS = 1200;

/**
 * What the phone asks the pod to cut tool values to: one character more than `preview` shows keeps the ellipsis, and
 * another covers the pod dropping half of a surrogate pair. Older pods ignore the field and send full values.
 */
export const TOOL_PREVIEW_REQUEST_CHARS = TOOL_PREVIEW_CHARS + 2;

/**
 * Characters of tool values that come with a page, newest message first. That covers every call in most chats and the
 * latest replies in tool-heavy ones, whose older rows load their message when opened.
 */
export const TOOL_BUDGET_CHARS = 100_000;

/** Input for one page of a chat; the same input finds the cached page. */
export const messagePage = (threadId: ThreadId, cursor?: string): RpcInput<"threads.messages"> => ({
  threadId, limit: PAGE, toolBudgetChars: TOOL_BUDGET_CHARS, toolPreviewChars: TOOL_PREVIEW_REQUEST_CHARS,
  ...(cursor !== undefined && { cursor }),
});

/** Input for one page of a chat's runs, newest first. */
export const runPage = (threadId: ThreadId, cursor?: string): RpcInput<"runs.list"> => ({
  threadId, limit: PAGE, ...(cursor !== undefined && { cursor }),
});

/** Input for the tool values a page left out of one message. */
export const messageDetails = (threadId: ThreadId, messageId: MessageId): RpcInput<"threads.message"> => ({
  threadId, messageId, toolPreviewChars: TOOL_PREVIEW_REQUEST_CHARS,
});

/** What an open row shows: the input, and the error or else the output. `missing`: one of them still has to load. */
export function toolDetails(call: ToolCall): { input: string; output: string; missing: boolean } {
  const result: ToolValueKey = call.error !== undefined || call.omitted?.includes("error") ? "error" : "output";
  const left = (key: ToolValueKey) => Boolean(call.omitted?.includes(key));
  return {
    input: left("input") ? "" : preview(call.input),
    output: left(result) ? "" : preview(call[result]),
    missing: left("input") || left(result),
  };
}

/** `next`, with the tool values it leaves out taken from the copy the phone already has. */
function keepToolValues(known: ThreadMessage, next: ThreadMessage): ThreadMessage {
  if (!next.toolCalls.some((call) => call.omitted)) return next;
  const toolCalls = next.toolCalls.map((call) => {
    const had = known.toolCalls.find((candidate) => candidate.id === call.id);
    // A call that has moved on since then may have other values.
    if (!call.omitted || !had || had.status !== call.status || had.finishedAt !== call.finishedAt) return call;
    const { omitted, ...out } = call;
    const missing: ToolValueKey[] = [];
    for (const key of omitted) {
      if (had.omitted?.includes(key)) missing.push(key);
      else Object.assign(out, { [key]: had[key] });
    }
    if (!missing.includes("input")) delete out.inputLine;
    return missing.length ? { ...out, omitted: missing } : out;
  });
  return { ...next, toolCalls };
}

/**
 * Newest first, de-duplicated by id. Later lists win, but tool values that were already loaded stay.
 * Equal messages keep their existing object reference, and when nothing changed relative to the
 * first list, the first list's array reference is returned unchanged.
 */
export function mergeMessages(...lists: (readonly ThreadMessage[])[]): ThreadMessage[] {
  const first = lists[0];
  if (lists.length === 0) return [];
  if (lists.length === 2 && lists[1]!.length === 0) return first as ThreadMessage[];
  const byId = new Map<string, ThreadMessage>();
  for (const list of lists) {
    for (const message of list) {
      const known = byId.get(message.id);
      if (!known) {
        byId.set(message.id, message);
      } else {
        const merged = keepToolValues(known, message);
        byId.set(message.id, sameValue(known, merged) ? known : merged);
      }
    }
  }
  const sorted = [...byId.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.id.localeCompare(a.id)));
  if (first && sorted.length === first.length && sorted.every((item, i) => item === first[i])) {
    return first as ThreadMessage[];
  }
  return sorted;
}

/**
 * Newest first, de-duplicated by id. Later lists win.
 * Equal runs keep their existing object reference, and when nothing changed relative to the first
 * list, the first list's array reference is returned unchanged.
 */
export function mergeRuns(...lists: (readonly AgentRun[])[]): AgentRun[] {
  const first = lists[0];
  if (lists.length === 0) return [];
  if (lists.length === 2 && lists[1]!.length === 0) return first as AgentRun[];
  const byId = new Map<string, AgentRun>();
  for (const list of lists) {
    for (const run of list) {
      const known = byId.get(run.id);
      byId.set(run.id, known && sameValue(known, run) ? known : run);
    }
  }
  const sorted = [...byId.values()].sort((a, b) => b.id.localeCompare(a.id));
  if (first && sorted.length === first.length && sorted.every((item, i) => item === first[i])) {
    return first as AgentRun[];
  }
  return sorted;
}

export function preview(value: unknown, limit = TOOL_PREVIEW_CHARS): string {
  if (value === undefined) return "";
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value, null, 2) ?? ""; } catch { text = String(value); }
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
