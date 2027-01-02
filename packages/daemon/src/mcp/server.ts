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

export interface RetiredTurnScope {
  threadId: string;
  runId: string;
  taskId?: string;
}

const RETIRED_TURN_THREAD_TOOLS = new Set([
  "helm_thread_read",
  "helm_thread_reply",
  "helm_thread_send",
  "helm_show",
  "helm_chat_links_list",
  "helm_chat_link_attach",
  "helm_chat_link_update",
  "helm_chat_link_remove",
]);

const RETIRED_TURN_TASK_TOOLS = new Set([
  "helm_task_get",
  "helm_task_update",
  "helm_task_move",
  "helm_task_comment",
  "helm_task_post_result",
]);

const unauthorizedResponse = () =>
  new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });

/**
 * Helm's native MCP server (Streamable HTTP, JSON responses). External
 * agents — T3 Code, Claude Code, Codex — get the exact tool surface Helm's own
 * agents use. Calls run as the owner, or as the Helm agent (no owner-only tools, worker
 * tool scope applied) when the client sends `X-Helm-Thread: <thread id>`.
 */
export class McpServer {
  constructor(
    private readonly core: HelmCore,
    private readonly tools: ToolRegistry,
    /** Context for calls tagged `X-Helm-Thread` (ACP agents acting inside a Helm run). */
    private readonly threadContext?: (threadId: string) => Partial<ToolContext> | undefined,
  ) {}

  /**
   * The agent a call acts as: a call tagged with `X-Helm-Thread` acts as Helm (the one agent) inside
   * that thread, so worker context such as a browser skill's tool scope still applies. No header = owner.
   */
  private actingRole(threadRef: string | undefined): AgentRole | undefined {
    if (!threadRef || !this.core.getThread(threadRef)) return undefined;
    const helm = this.core.getDefaultRoleId();
    return helm ? this.core.getRole(helm) : undefined;
  }

  /**
   * Strict allowlist for retired-token calls from a pre-rotation local CLI turn: tools may reach ONLY
   * that turn's own thread and (if linked) its own task — never other chats, secrets, devices, or settings.
   */
  private isToolAllowedForRetiredTurn(name: string, args: Record<string, unknown>, scope: RetiredTurnScope): boolean {
    if (RETIRED_TURN_TASK_TOOLS.has(name)) {
      if (!scope.taskId || typeof args.task !== "string") return false;
      const task = this.core.tasks.get(args.task);
      return Boolean(task && task.id === scope.taskId);
    }
    if (!RETIRED_TURN_THREAD_TOOLS.has(name)) return false;

    switch (name) {
      case "helm_thread_read":
      case "helm_thread_send":
        return args.threadId === scope.threadId;
      case "helm_thread_reply":
        // Reject attaching arbitrary local file paths under a retired token.
        if (Array.isArray(args.files) && args.files.length > 0) return false;
        return args.threadId === scope.threadId;
      case "helm_show":
        return args.kind !== "app";
      case "helm_chat_links_list": {
        if (args.threadId !== undefined && args.threadId !== scope.threadId) return false;
        if (args.taskId !== undefined) {
          if (!scope.taskId || typeof args.taskId !== "string") return false;
          const task = this.core.tasks.get(args.taskId);
          if (!task || task.id !== scope.taskId) return false;
        }
        return true;
      }
      case "helm_chat_link_attach":
        return args.threadId === undefined || args.threadId === scope.threadId;
      case "helm_chat_link_update":
      case "helm_chat_link_remove": {
        if (typeof args.id !== "string") return false;
        return this.core.listThreadLinks({ threadId: scope.threadId as ToolContext["threadId"], includeRemoved: true }).some((l) => l.id === args.id);
      }
      default:
        return false;
    }
  }

  private isMessageAllowedForRetiredTurn(msg: JsonRpcMessage, scope: RetiredTurnScope): boolean {
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return false;
    if (msg.method === "initialize" || msg.method === "ping" || msg.method === "tools/list" || msg.method.startsWith("notifications/")) {
      return true;
    }
    if (msg.method === "tools/call") {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      return this.isToolAllowedForRetiredTurn(name, args, scope);
    }
    return false;
  }

  async handle(req: Request, allowSecretWait?: () => void, opts: { retiredTurn?: RetiredTurnScope } = {}): Promise<Response> {
    const retired = opts.retiredTurn;
    if (retired) {
      if (req.method !== "POST") return unauthorizedResponse();
      if (!this.actingRole(retired.threadId)) return unauthorizedResponse();
    } else {
      if (req.method === "GET") return new Response("SSE stream not offered; use POST", { status: 405, headers: { allow: "POST, DELETE" } });
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
    }
    const threadRef = retired?.threadId ?? (req.headers.get("x-helm-thread") ?? undefined);
    const batch = Array.isArray(body);
    const messages = (batch ? body : [body]) as JsonRpcMessage[];
    if (retired) {
      if (messages.length === 0 || !messages.every((m) => this.isMessageAllowedForRetiredTurn(m, retired))) {
        return unauthorizedResponse();
      }
    }
    const headers = new Headers({ "content-type": "application/json" });
    const responses: unknown[] = [];
    for (const msg of messages) {
      if (!retired && msg?.method === "tools/call" && msg.params?.name === "helm_request_secret") allowSecretWait?.();
      const out = await this.dispatch(msg, headers, threadRef, req.signal, retired);
      if (out !== undefined) responses.push(out);
    }
    if (!responses.length) return new Response(null, { status: 202, headers });
    return new Response(JSON.stringify(batch ? responses : responses[0]), { status: 200, headers });
  }

  private async dispatch(
    msg: JsonRpcMessage,
    headers: Headers,
    threadRef: string | undefined,
    signal: AbortSignal,
    retired?: RetiredTurnScope,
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
          headers.set("mcp-session-id", crypto.randomUUID());
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "helmd", title: "Helm", version: HELMD_VERSION },
              instructions:
                "Helm's canonical tools: tasks (helm_task_*), threads (helm_thread_*: read peeks at the latest message, send steers, branch forks), background work (helm_handoff), memory (memory_search, memory_remember), browser (helm_browser_*), Slack via the owner's Helm session (slack_*), MCP servers, CLIs. Skills: skill_list / skill_read. Send X-Helm-Thread to act as Helm. Follow the owner's Habits & Preferences (helm_habit_list) and check in with them in chat before irreversible or high-stakes external actions when warranted.",
            },
          };
        }
        case "ping":
          return isNotification ? undefined : { jsonrpc: "2.0", id, result: {} };
        case "tools/list": {
          const role = this.actingRole(threadRef);
          let list = role ? this.tools.forRole(role, threadRef) : this.tools.list();
          if (retired) {
            list = list.filter((t) => RETIRED_TURN_THREAD_TOOLS.has(t.name) || (Boolean(retired.taskId) && RETIRED_TURN_TASK_TOOLS.has(t.name)));
          }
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
          let args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
          const tool = this.tools.get(name);
          if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}`);
          let ctx: ToolContext = { requester: { type: "owner", id: "owner", name: "Owner" } };
          if (retired) {
            const role = this.actingRole(retired.threadId);
            if (!role) return rpcError(id, -32602, `Unknown Helm thread: ${retired.threadId}`);
            if (name === "helm_chat_links_list" && args.threadId === undefined && args.taskId === undefined) {
              args = { ...args, threadId: retired.threadId };
            }
            ctx = {
              requester: { type: "agent", id: role.id, name: role.name },
              threadId: retired.threadId as ToolContext["threadId"],
              runId: retired.runId as ToolContext["runId"],
              ...(retired.taskId ? { taskId: retired.taskId as ToolContext["taskId"] } : {}),
              roleId: role.id,
            };
          } else if (threadRef) {
            const role = this.actingRole(threadRef);
            if (!role) return rpcError(id, -32602, `Unknown Helm thread: ${threadRef}`);
            const extra = threadRef ? this.threadContext?.(threadRef) : undefined;
            // A tagged thread always scopes the call (e.g. a browser worker's tool lock), even between runs.
            const thread = threadRef ? this.core.getThread(threadRef) : undefined;
            ctx = { requester: { type: "owner", id: "owner", name: "Owner" }, ...(thread && { threadId: thread.id }), ...extra, roleId: role.id };
          }
          if (!retired && name === "helm_request_secret") ctx.signal = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
          const inv = await this.tools.invoke(name, args, ctx);
          const result =
            inv.status === "ok"
              ? okResult(inv.output)
              : { content: [{ type: "text", text: inv.status === "denied" ? `Denied: ${inv.reason}` : inv.error }], isError: true };
          return { jsonrpc: "2.0", id, result };
        }
        default:
          if (msg.method.startsWith("notifications/")) return undefined;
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
 * image block next to the metadata instead of base64 inside JSON text, and an
 * `ariaSnapshot` becomes its own plain multi-line text block (instead of one
 * giant JSON-escaped line, which defeats line-based grep/head over results a
 * client spilled to disk). `structuredContent` mirrors the text only for small
 * outputs (see `STRUCTURED_CONTENT_MAX_CHARS`).
 */
export function okResult(output: unknown): ToolCallResult {
  const isError = isRecord(output) && output.ok === false;
  if (isRecord(output) && (isScreenshot(output.screenshot) || typeof output.ariaSnapshot === "string")) {
    let meta: Record<string, unknown> = { ...output };
    let full: Record<string, unknown> = { ...output };
    const extra: Record<string, unknown>[] = [];
    let extraChars = 0;
    if (isScreenshot(output.screenshot)) {
      const { mimeType, base64 } = output.screenshot;
      const screenshot = { mimeType, bytes: Math.floor((base64.length * 3) / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0) };
      meta = { ...meta, screenshot };
      full = { ...full, screenshot };
      extra.push({ type: "image", data: base64, mimeType });
    }
    if (typeof output.ariaSnapshot === "string") {
      const aria = output.ariaSnapshot;
      const { ariaSnapshot: _omit, ...rest } = meta;
      meta = { ...rest, ariaSnapshotChars: aria.length };
      extra.push({ type: "text", text: aria });
      extraChars += aria.length;
    }
    const text = JSON.stringify(meta);
    return {
      content: [{ type: "text", text }, ...extra],
      ...(text.length + extraChars <= STRUCTURED_CONTENT_MAX_CHARS ? { structuredContent: full } : {}),
      isError,
    };
  }
  const text = typeof output === "string" ? output : JSON.stringify(output);
  return {
    content: [{ type: "text", text }],
    ...(text.length <= STRUCTURED_CONTENT_MAX_CHARS ? { structuredContent: wrap(output) } : {}),
    isError,
  };
}

const wrap = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { result: v });
