import { isDeepStrictEqual } from "node:util";
import type { McpCallResult, McpToolInfo } from "../tools/mcp-client";

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const t = text.trim();
  if (!t || !"{[".includes(t[0]!)) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(t) };
  } catch {
    return { ok: false };
  }
}

/** Does this text block just repeat `structured` (the MCP "serialized structuredContent" convention)? */
function duplicates(text: string, structured: unknown): boolean {
  const parsed = parseJson(text);
  return parsed.ok && isDeepStrictEqual(parsed.value, structured);
}

/**
 * Flatten an upstream MCP `tools/call` result for `mcp_call` so the payload
 * reaches the model once: `structuredContent` (or a JSON text block parsed
 * once) becomes `result`, prose becomes `text`, the text copy of
 * `structuredContent` and the `meta` alias of `_meta` are dropped. The first
 * image becomes `screenshot` so Helm's MCP server returns it as a real image
 * block; other non-text blocks stay in `content`.
 */
export function compactMcpCallResult(raw: McpCallResult): Record<string, unknown> {
  const blocks = Array.isArray(raw.content) ? raw.content : [];
  const texts = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string);
  let others = blocks.filter((b) => !(b?.type === "text" && typeof b.text === "string"));
  const out: Record<string, unknown> = {};
  if (raw.isError) Object.assign(out, { ok: false, isError: true });

  if (raw.structuredContent !== undefined && raw.structuredContent !== null) {
    out.result = raw.structuredContent;
    const extra = texts.filter((t) => !duplicates(t, raw.structuredContent));
    if (extra.length) out.text = extra.join("\n");
  } else if (texts.length === 1) {
    const parsed = parseJson(texts[0]!);
    if (parsed.ok) out.result = parsed.value;
    else out.text = texts[0];
  } else if (texts.length) {
    out.text = texts.join("\n");
  }

  const image = others.find((b) => b?.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string");
  if (image) {
    out.screenshot = { mimeType: image.mimeType, base64: image.data };
    others = others.filter((b) => b !== image);
  }
  if (others.length) out.content = others;
  const meta = raw._meta ?? raw.meta;
  if (isRecord(meta) && Object.keys(meta).length) out._meta = meta;
  if (!("result" in out) && !("text" in out) && !image && !others.length) out.result = null;
  return out;
}

export const TOOL_SUMMARY_CHARS = 100;

/** First sentence of a tool description on one line, capped at `max` chars. */
function summarize(text: string | undefined, max: number): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  const sentence = flat.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? flat;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

/** `["id*", "includes", "page_size"]`: an input schema's top-level params, required ones marked with `*`. */
export function compactToolParams(schema: Record<string, unknown> | undefined): string[] {
  if (!isRecord(schema)) return [];
  const props = isRecord(schema.properties) ? Object.keys(schema.properties) : [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === "string") : []);
  return [...props.filter((p) => required.has(p)).map((p) => `${p}*`), ...props.filter((p) => !required.has(p))];
}

/**
 * One line per tool for `mcp_list_tools`'s default mode:
 * `records_get(resource*, id*, includes): Fetch one record.` (`*` = required).
 */
export function compactToolSummary(tool: McpToolInfo): string {
  const summary = summarize(tool.description, TOOL_SUMMARY_CHARS);
  return `${tool.name}(${compactToolParams(tool.inputSchema).join(", ")})${summary ? `: ${summary}` : ""}`;
}

export const PROMPT_TOOL_NAMES_MAX = 25;

/** `a, b, c …(+N)`: cached tool names for one MCP server's system-prompt line. */
export function promptToolNames(names: readonly string[], max = PROMPT_TOOL_NAMES_MAX): string {
  return names.length > max ? `${names.slice(0, max).join(", ")} …(+${names.length - max})` : names.join(", ");
}
