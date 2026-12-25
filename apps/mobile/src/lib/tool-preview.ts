import type { RpcInput, ThreadId } from "@helm/protocol";

const PAGE = 40;
/** Characters of a tool call's input, output or error shown when it is expanded. */
export const TOOL_PREVIEW_CHARS = 1200;

/**
 * What the phone asks the pod to cut tool values to: one character more than `preview` shows keeps the ellipsis, and
 * another covers the pod dropping half of a surrogate pair. Older pods ignore the field and send full values.
 */
export const TOOL_PREVIEW_REQUEST_CHARS = TOOL_PREVIEW_CHARS + 2;

/** Input for one page of a chat; the same input finds the cached page. */
export const messagePage = (threadId: ThreadId, cursor?: string): RpcInput<"threads.messages"> => ({
  threadId, limit: PAGE, toolPreviewChars: TOOL_PREVIEW_REQUEST_CHARS, ...(cursor !== undefined && { cursor }),
});

export function preview(value: unknown, limit = TOOL_PREVIEW_CHARS): string {
  if (value === undefined) return "";
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value, null, 2) ?? ""; } catch { text = String(value); }
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
