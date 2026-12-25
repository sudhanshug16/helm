/**
 * Older chats hold messages from the removed Talk to Agent hotkey: the spoken request, then a
 * `<helm_view_context>` block with what the owner was looking at. `ThreadMessages` folds that block
 * into a chip.
 */

export interface ParsedTalkContext {
  body: string;
  /** Lines inside the block (undefined when the message has none). */
  context?: string[];
  /** One-line summary for the chip: `Admin — "Order #4821"`. */
  summary?: string;
}

const BLOCK = /\n*<helm_view_context>\n([\s\S]*?)\n<\/helm_view_context>\s*$/;

/** Split the trailing context block from the spoken text. */
export function parseTalkToAgentContext(content: string): ParsedTalkContext {
  const match = BLOCK.exec(content);
  if (!match) return { body: content };
  const context = match[1]!.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  const head = context[0] ?? "";
  const summary = head
    .replace(/^Viewing in Helm: /, "")
    .replace(/^Viewing outside Helm: /, "")
    .replace(/ \((?:tabId|taskId|threadId|agentId|appId|clipId|T-\d+)[^)]*\)/, "")
    .replace(/ · \S+$/, "");
  return { body: content.slice(0, match.index).trimEnd(), context, summary: summary || undefined };
}
