import type { HelmCore } from "@helm/core";
import type { AgentRole } from "@helm/protocol";
import { toolJsonSchema, type ToolContext, type ToolRegistry } from "../agents/tool-registry";
import { HELMD_VERSION } from "../config";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST = "2025-06-18";

type JsonRpcId = string | number | null;
interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

const rpcError = (id: JsonRpcId, code: number, message: string, data?: unknown) => ({
  jsonrpc: "2.0" as const,
  id,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
});

/**
 * Helm's native MCP server (Streamable HTTP, JSON responses). External
 * agents — T3 Code, Claude Code, Codex — get the exact tool surface Helm's own
 * agents use. Calls run as the owner, or policy-gated as the Helm agent when the
 * client sends `X-Helm-Thread: <thread id>` (optionally `X-Helm-Role: <slug|id>`);
 * gated calls needing approval return a tool error carrying the decision id.
 */
export class McpServer {
  private readonly sessions = new Map<string, { createdAt: number; protocolVersion: string; client?: unknown }>();

  constructor(
    private readonly core: HelmCore,
    private readonly tools: ToolRegistry,
    /** Context for calls tagged `X-Helm-Thread` (ACP agents acting inside a Helm run). */
    private readonly threadContext?: (roleId: string, threadId: string) => Partial<ToolContext> | undefined,
  ) {}

  /**
   * The agent a call acts as. `X-Helm-Role` is optional: a call tagged only with `X-Helm-Thread`
   * acts as that thread's agent (the canonical Helm agent, or the pod default for a legacy thread),
   * so worker context such as a browser skill's tool scope still applies. Neither header = owner.
   */
  private actingRole(roleRef: string | undefined, threadRef: string | undefined): AgentRole | undefined {
    if (roleRef) return this.core.getRole(roleRef);
    if (!threadRef) return undefined;
    const thread = this.core.getThread(threadRef);
    if (!thread) return undefined;
    const own = this.core.getRole(thread.roleId);
    if (own) return own;
    const fallback = this.core.getDefaultRoleId();
    return fallback ? this.core.getRole(fallback) : undefined;
  }

  async handle(req: Request, allowSecretWait?: () => void): Promise<Response> {
    if (req.method === "GET") return new Response("SSE stream not offered; use POST", { status: 405, headers: { allow: "POST, DELETE" } });
    if (req.method === "DELETE") {
      const sid = req.headers.get("mcp-session-id");
      if (sid) this.sessions.delete(sid);
      return new Response(null, { status: 204 });
    }
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
    }
    const roleRef = req.headers.get("x-helm-role") ?? undefined;
    const threadRef = req.headers.get("x-helm-thread") ?? undefined;
    const batch = Array.isArray(body);
    const messages = (batch ? body : [body]) as JsonRpcMessage[];
    const headers = new Headers({ "content-type": "application/json" });
    const responses: unknown[] = [];
    for (const msg of messages) {
      if (msg?.method === "tools/call" && msg.params?.name === "helm_request_secret") allowSecretWait?.();
      const out = await this.dispatch(msg, roleRef, headers, req.headers.get("mcp-session-id"), threadRef, req.signal);
      if (out !== undefined) responses.push(out);
    }
    if (!responses.length) return new Response(null, { status: 202, headers });
    return new Response(JSON.stringify(batch ? responses : responses[0]), { status: 200, headers });
  }

  private async dispatch(
    msg: JsonRpcMessage,
    roleRef: string | undefined,
    headers: Headers,
    sessionId: string | null,
    threadRef: string | undefined,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
      return msg && "id" in msg ? rpcError(msg.id ?? null, -32600, "Invalid request") : undefined;
    }
    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;
    try {
      switch (msg.method) {
        case "initialize": {
          const requested = String(msg.params?.protocolVersion ?? LATEST);
          const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : LATEST;
          const sid = crypto.randomUUID();
          this.sessions.set(sid, { createdAt: Date.now(), protocolVersion, client: msg.params?.clientInfo });
          headers.set("mcp-session-id", sid);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "helmd", title: "Helm", version: HELMD_VERSION },
              instructions:
                "Helm's canonical tools: tasks (helm_task_*), threads (helm_thread_*: read peeks at the latest message, send steers, branch forks), background work (helm_handoff), memory (memory_search, memory_remember), browser (helm_browser_*), Slack via the owner's Helm session (slack_*), MCP servers, CLIs. Skills: skill_list / skill_read. Send X-Helm-Thread (or X-Helm-Role) to act as Helm; a high-impact call may return needs_chat_confirmation: ask the user in chat, then retry.",
            },
          };
        }
        case "ping":
          return isNotification ? undefined : { jsonrpc: "2.0", id, result: {} };
        case "tools/list": {
          const role = this.actingRole(roleRef, threadRef);
          const list = role ? this.tools.forRole(role, threadRef) : this.tools.list();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: list.map((t) => ({
                name: t.name,
                title: t.title,
                description: t.description,
                inputSchema: toolJsonSchema(t),
                annotations: { readOnlyHint: !!t.readOnly, destructiveHint: false, openWorldHint: /^(slack|cli|mcp|helm_browser|android)/.test(t.name) },
              })),
            },
          };
        }
        case "tools/call": {
          const name = String(msg.params?.name ?? "");
          const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
          const tool = this.tools.get(name);
          if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}`);
          let ctx: ToolContext = { requester: { type: "owner", id: "owner", name: "Owner" } };
          if (roleRef || threadRef) {
            const role = this.actingRole(roleRef, threadRef);
            if (!role) return rpcError(id, -32602, roleRef ? `Unknown Helm role: ${roleRef}` : `Unknown Helm thread: ${threadRef}`);
            const extra = threadRef ? this.threadContext?.(role.id, threadRef) : undefined;
            // A tagged thread always scopes the call (e.g. a browser worker's tool lock), even between runs.
            const thread = threadRef ? this.core.getThread(threadRef) : undefined;
            ctx = { requester: { type: "owner", id: "owner", name: "Owner" }, ...(thread && { threadId: thread.id }), ...extra, roleId: role.id };
          }
          if (name === "helm_request_secret") ctx.signal = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
          const inv = await this.tools.invoke(name, args, ctx);
          const result =
            inv.status === "ok"
              ? okResult(inv.output)
              : inv.status === "needs_confirmation"
                ? {
                    // Not an error: the agent should ask the user in chat, then retry after a go-ahead.
                    content: [{ type: "text", text: JSON.stringify(inv.confirmation) }],
                    structuredContent: inv.confirmation,
                  }
                : { content: [{ type: "text", text: inv.status === "denied" ? `Denied: ${inv.reason}` : inv.error }], isError: true };
          return { jsonrpc: "2.0", id, result };
        }
        default:
          if (msg.method.startsWith("notifications/")) return undefined;
          if (sessionId && !this.sessions.has(sessionId)) return rpcError(id, -32001, "Unknown session");
          return isNotification ? undefined : rpcError(id, -32601, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      return isNotification ? undefined : rpcError(id, -32603, (e as Error).message);
    }
  }
}

interface Screenshot {
  mimeType: string;
  base64: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isScreenshot = (v: unknown): v is Screenshot => isRecord(v) && typeof v.mimeType === "string" && typeof v.base64 === "string";

/**
 * Above this many characters of serialized output, `tools/call` results carry
 * the payload only once (in `content[0].text`). Some MCP clients feed the whole
 * result, `structuredContent` included, to the model, so a duplicate copy
 * doubles every large read and pushes it over client truncation limits.
 */
export const STRUCTURED_CONTENT_MAX_CHARS = 1500;

type ToolCallResult = { content: Record<string, unknown>[]; structuredContent?: Record<string, unknown>; isError: boolean };

/**
 * `tools/call` result for a tool that ran. Outputs reporting `ok: false` (e.g.
 * a failed browser action) are tool errors; a `screenshot` becomes a real MCP
 * image block next to the metadata instead of base64 inside JSON text.
 * `structuredContent` mirrors the text only for small outputs (see
 * `STRUCTURED_CONTENT_MAX_CHARS`).
 */
export function okResult(output: unknown): ToolCallResult {
  const isError = isRecord(output) && output.ok === false;
  const withStructured = (text: string, structured: Record<string, unknown>, extra: Record<string, unknown>[] = []): ToolCallResult => ({
    content: [{ type: "text", text }, ...extra],
    ...(text.length <= STRUCTURED_CONTENT_MAX_CHARS ? { structuredContent: structured } : {}),
    isError,
  });
  if (isRecord(output) && isScreenshot(output.screenshot)) {
    const { mimeType, base64 } = output.screenshot;
    const meta = { ...output, screenshot: { mimeType, bytes: Math.floor((base64.length * 3) / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0) } };
    return withStructured(JSON.stringify(meta), meta, [{ type: "image", data: base64, mimeType }]);
  }
  return withStructured(typeof output === "string" ? output : JSON.stringify(output), wrap(output));
}

const wrap = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { result: v });
