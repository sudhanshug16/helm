import type { HelmCore } from "@helm/core";
import {
  CHAT_UI_MAX_FALLBACK_CHARS,
  CHAT_UI_MAX_PAYLOAD_BYTES,
  CHAT_UI_MAX_TITLE_CHARS,
  mcpAppBlockedDomains,
  type ChatUi,
  type ChatUiPayload,
} from "@helm/protocol";
import type { AttachmentStore } from "../attachments/store";
import { storeChatUiPayload } from "../agents/chat-ui-tools";
import type { ToolContext } from "../agents/tool-registry";
import type { McpCallResult, McpClientManager, McpResourceReadResult, McpToolInfo } from "./mcp-client";

export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
const MAX_RESOURCE_URI_CHARS = 512;
const UI_RESOURCE_SCHEME = "ui://";
const ALLOWED_MIME_RE = /^text\/html(?:\s*;\s*profile=mcp-app)?$/i;

export type McpUiVisibility = "model" | "app";

export interface McpToolUiMeta {
  resourceUri?: string;
  visibility: readonly McpUiVisibility[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Validate a `ui://` resource URI (scheme, length, no control chars or whitespace). */
export function isValidUiResourceUri(uri: unknown): uri is string {
  if (typeof uri !== "string") return false;
  const trimmed = uri.trim();
  if (!trimmed.startsWith(UI_RESOURCE_SCHEME)) return false;
  if (trimmed.length <= UI_RESOURCE_SCHEME.length || trimmed.length > MAX_RESOURCE_URI_CHARS) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return false;
  return true;
}

/**
 * Read MCP Apps metadata (`_meta.ui.resourceUri`, `_meta.ui.visibility`) from a tool
 * definition or tool result `_meta`. Non-`ui://` URIs are ignored.
 */
export function extractMcpToolUiMeta(meta: Record<string, unknown> | undefined): McpToolUiMeta {
  const defaultVis: readonly McpUiVisibility[] = ["model", "app"];
  if (!isRecord(meta)) return { visibility: defaultVis };
  const ui = isRecord(meta.ui) ? meta.ui : undefined;
  const rawUri = ui?.resourceUri;
  const resourceUri = isValidUiResourceUri(rawUri) ? rawUri.trim() : undefined;
  let visibility: readonly McpUiVisibility[] = defaultVis;
  if (ui && Array.isArray(ui.visibility)) {
    const filtered = ui.visibility.filter((v): v is McpUiVisibility => v === "model" || v === "app");
    visibility = filtered;
  }
  return { ...(resourceUri ? { resourceUri } : {}), visibility };
}

/** Per MCP Apps spec, tools without `"model"` in `_meta.ui.visibility` are hidden from agents. */
export function isToolVisibleToModel(tool: Pick<McpToolInfo, "_meta">): boolean {
  return extractMcpToolUiMeta(tool._meta).visibility.includes("model");
}

/** Per MCP Apps spec, tools without `"app"` in `_meta.ui.visibility` may not be called from UI views. */
export function isToolCallableByApp(tool: Pick<McpToolInfo, "_meta">): boolean {
  return extractMcpToolUiMeta(tool._meta).visibility.includes("app");
}

function sanitizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.length <= 256);
  return out.length ? [...new Set(out)] : undefined;
}

function extractRequestedCsp(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!isRecord(meta) || !isRecord(meta.ui) || !isRecord(meta.ui.csp)) return undefined;
  const raw = meta.ui.csp;
  const csp: Record<string, unknown> = {};
  for (const key of ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const) {
    const list = sanitizeStringList(raw[key]);
    if (list) csp[key] = list;
  }
  return Object.keys(csp).length ? csp : undefined;
}

export type ValidatedMcpAppResource =
  | { ok: true; html: string; csp?: Record<string, unknown>; blockedDomains: string[] }
  | { ok: false; reason: string };

/** Validate an MCP `resources/read` response for a `ui://` resource before storing it. */
export function validateMcpAppResource(uri: string, read: McpResourceReadResult): ValidatedMcpAppResource {
  if (!isValidUiResourceUri(uri)) {
    return { ok: false, reason: `Resource URI must use the ui:// scheme (got "${uri}").` };
  }
  const entry = read.contents.find((c) => c.uri === uri) ?? read.contents[0];
  if (!entry) return { ok: false, reason: `MCP server returned empty contents for ${uri}.` };
  const mime = (entry.mimeType ?? "").trim();
  if (mime && !ALLOWED_MIME_RE.test(mime)) {
    return { ok: false, reason: `Unsupported UI resource MIME type "${mime}" (expected ${MCP_APP_MIME_TYPE}).` };
  }
  let html: string | undefined;
  if (typeof entry.text === "string" && entry.text.trim()) {
    html = entry.text;
  } else if (typeof entry.blob === "string" && entry.blob.trim()) {
    try {
      html = Buffer.from(entry.blob, "base64").toString("utf8");
    } catch {
      return { ok: false, reason: `Invalid base64 blob for ${uri}.` };
    }
  }
  if (!html || !html.trim()) {
    return { ok: false, reason: `UI resource ${uri} returned empty HTML.` };
  }
  if (Buffer.byteLength(html, "utf8") > CHAT_UI_MAX_PAYLOAD_BYTES) {
    return { ok: false, reason: `UI resource ${uri} exceeds the 2 MB size limit.` };
  }
  const csp = extractRequestedCsp(entry._meta);
  const blockedDomains = mcpAppBlockedDomains(csp);
  return { ok: true, html, ...(csp ? { csp } : {}), blockedDomains };
}

/** Synthesize a readable plain-text/Markdown fallback from an MCP tool call's result. */
export function fallbackFromMcpResult(tool: string, result: McpCallResult): string {
  const texts = result.content
    .filter((block) => block.type === "text" && typeof block.text === "string" && block.text.trim())
    .map((block) => (block.text as string).trim());
  let text = texts.join("\n\n").trim();
  if (!text && result.structuredContent !== undefined) {
    try {
      text = JSON.stringify(result.structuredContent, null, 2);
    } catch {
      text = "";
    }
  }
  if (!text) text = `Output from ${tool}.`;
  return text.length > CHAT_UI_MAX_FALLBACK_CHARS
    ? `${text.slice(0, CHAT_UI_MAX_FALLBACK_CHARS - 1)}…`
    : text;
}

export interface CaptureMcpAppUiParams {
  server: string;
  tool: string;
  toolInfo?: McpToolInfo;
  args: Record<string, unknown>;
  result: McpCallResult;
  mcp: Pick<McpClientManager, "readResource">;
  core: HelmCore;
  attachments: AttachmentStore;
  ctx: Pick<ToolContext, "threadId" | "runId" | "toolCallId" | "signal">;
}

export interface CapturedMcpAppUi {
  ui: ChatUi;
  blockedDomains: string[];
}

/**
 * If an MCP tool (or its result `_meta`) points to a `ui://` resource, read and validate it,
 * store an immutable `chat_uis` snapshot (`kind: "mcp_app"`), and return it.
 * Network domains declared in `_meta.ui.csp` are recorded on `payload.csp` and refused by the sandbox.
 */
export async function captureMcpAppUi(params: CaptureMcpAppUiParams): Promise<CapturedMcpAppUi | undefined> {
  if (!params.ctx.threadId || params.result.isError) return undefined;
  const fromTool = extractMcpToolUiMeta(params.toolInfo?._meta);
  const fromResult = extractMcpToolUiMeta(params.result._meta);
  const resourceUri = fromResult.resourceUri ?? fromTool.resourceUri;
  if (!resourceUri) return undefined;

  const read = await params.mcp.readResource(params.server, resourceUri, {
    timeoutMs: 15_000,
    signal: params.ctx.signal,
  });
  const checked = validateMcpAppResource(resourceUri, read);
  if (!checked.ok) return undefined;

  const rawTitle = (params.toolInfo?.description?.split(/[.\n]/)[0]?.trim() || params.tool).replace(/\s+/g, " ").trim();
  const title = (rawTitle || params.tool).slice(0, CHAT_UI_MAX_TITLE_CHARS);
  const fallback = fallbackFromMcpResult(params.tool, params.result);

  const payload: ChatUiPayload = {
    html: checked.html,
    data: {
      tool: params.tool,
      arguments: params.args,
      result: {
        content: params.result.content,
        ...(params.result.structuredContent !== undefined ? { structuredContent: params.result.structuredContent } : {}),
        ...(params.result._meta ? { _meta: params.result._meta } : {}),
      },
    },
    resourceUri,
    mcpServer: params.server,
    ...(checked.csp ? { csp: checked.csp } : {}),
  };

  // Ensure the combined payload (HTML + tool data) stays within the 2 MB hard cap.
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > CHAT_UI_MAX_PAYLOAD_BYTES) {
    payload.data = { tool: params.tool, arguments: params.args };
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > CHAT_UI_MAX_PAYLOAD_BYTES) {
      return undefined;
    }
  }

  const storedPayload = storeChatUiPayload(payload, params.attachments);
  const ui = params.core.createChatUi({
    threadId: params.ctx.threadId,
    ...(params.ctx.runId ? { runId: params.ctx.runId } : {}),
    ...(params.ctx.toolCallId ? { toolCallId: params.ctx.toolCallId } : {}),
    title,
    fallback,
    kind: "mcp_app",
    payload: storedPayload,
  });
  return { ui, blockedDomains: checked.blockedDomains };
}
