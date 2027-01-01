import type { HelmCore } from "@helm/core";
import {
  CHAT_UI_INLINE_MAX_BYTES,
  CHAT_UI_MAX_PAYLOAD_BYTES,
  ChatUiPayload,
  HelmShowInput,
  skillToolMatch,
  validateHelmShowInput,
  type ChatUi,
  type ChatUiAction,
  type ChatUiId,
  type ChatUiSourceRef,
  type PageId,
} from "@helm/protocol";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAttachmentId, type AttachmentStore } from "../attachments/store";
import type { AppsService } from "../apps";
import { isToolCallableByApp } from "../tools/mcp-apps";
import type { McpClientManager } from "../tools/mcp-client";
import { errorMessage } from "../util/log";
import { roleAllowsMcpServer } from "./mcp-access";
import { workerToolScope, type ToolRegistry } from "./tool-registry";

/** Two-sentence system prompt guidance for `helm_show`. */
export const HELM_SHOW_PROMPT_RULE =
  "Use `helm_show` when seeing beats reading: tables, charts, metrics, forms, small interactive HTML views, or a live piece of a Helm app. Keep the words of your answer in the chat message itself, and always supply a clear plain-text or Markdown `fallback` with the key takeaways.";

const UI_BLOB_PREFIX = "att_ui_";

/** Recent successful read-only MCP tool calls keyed by runId (strictly isolated per run) or threadId when no runId exists. */
const recentToolProvenance = new Map<string, ChatUiSourceRef[]>();
const MAX_PROVENANCE_KEYS = 200;
const MAX_RECORDED_ANSWER_BYTES = 32_768;

function truncateRecordedValue(value: unknown, maxArrayItems: number, depth = 0): { value: unknown; truncated: boolean } {
  if (value === null || value === undefined) return { value: value ?? null, truncated: false };
  if (typeof value === "boolean") return { value, truncated: false };
  if (typeof value === "number") return { value: Number.isFinite(value) ? value : null, truncated: false };
  if (typeof value === "string") {
    return value.length > 400
      ? { value: value.slice(0, 400), truncated: true }
      : { value, truncated: false };
  }
  if (depth >= 4) return { value: null, truncated: true };
  if (Array.isArray(value)) {
    const truncatedLen = value.length > maxArrayItems;
    const sliced = value.slice(0, maxArrayItems);
    let truncated = truncatedLen;
    const out = sliced.map((item) => {
      const res = truncateRecordedValue(item, Math.min(maxArrayItems, 20), depth + 1);
      if (res.truncated) truncated = true;
      return res.value;
    });
    return { value: out, truncated };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const truncatedKeys = entries.length > 50;
    let truncated = truncatedKeys;
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(0, 50)) {
      const res = truncateRecordedValue(v, maxArrayItems, depth + 1);
      if (res.truncated) truncated = true;
      out[k] = res.value;
    }
    return { value: out, truncated };
  }
  return { value: null, truncated: true };
}

/** Bound a read-only tool's decoded answer so it can be kept safely with the ChatUi view for proof checking. */
export function boundRecordedAnswer(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  for (const maxItems of [100, 40, 15, 5]) {
    const res = truncateRecordedValue(raw, maxItems, 0);
    let candidate: unknown = res.value;
    if (res.truncated && candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      candidate = { ...(candidate as Record<string, unknown>), _truncated: true };
    } else if (res.truncated && Array.isArray(candidate)) {
      candidate = { rows: candidate, _truncated: true };
    }
    try {
      if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= MAX_RECORDED_ANSWER_BYTES) {
        return candidate;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function provenanceKey(ctx: { threadId?: string; runId?: string }): string | undefined {
  if (ctx.runId) return `run:${ctx.runId}`;
  if (ctx.threadId) return `thread:${ctx.threadId}`;
  return undefined;
}

function canonicalArgsKey(args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== "object") return "{}";
  const keys = Object.keys(args).sort();
  const ordered: Record<string, unknown> = {};
  for (const k of keys) ordered[k] = args[k];
  return JSON.stringify(ordered);
}

export function recordChatToolProvenance(
  ctx: { threadId?: string; runId?: string },
  source: ChatUiSourceRef,
): void {
  const key = provenanceKey(ctx);
  if (!key) return;
  const list = recentToolProvenance.get(key) ?? [];
  const sig = `${source.server}:${source.tool}:${canonicalArgsKey(source.arguments)}`;
  const filtered = list.filter((s) => `${s.server}:${s.tool}:${canonicalArgsKey(s.arguments)}` !== sig);
  filtered.push(source);
  if (filtered.length > 8) filtered.splice(0, filtered.length - 8);
  recentToolProvenance.delete(key);
  recentToolProvenance.set(key, filtered);
  if (recentToolProvenance.size > MAX_PROVENANCE_KEYS) {
    const oldest = recentToolProvenance.keys().next().value;
    if (oldest) recentToolProvenance.delete(oldest);
  }
}

export function readChatToolProvenance(ctx: { threadId?: string; runId?: string }): ChatUiSourceRef[] {
  const key = provenanceKey(ctx);
  if (!key) return [];
  const list = recentToolProvenance.get(key);
  return list?.length ? list.map((s) => structuredClone(s)) : [];
}

/**
 * Store payloads larger than 64 KB in the attachment store keyed by their SHA-256 hash so
 * SQLite and OpLog rows stay small while large views sync across devices.
 */
export function storeChatUiPayload(payload: ChatUiPayload, attachments: AttachmentStore): ChatUiPayload {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  if (bytes.byteLength <= CHAT_UI_INLINE_MAX_BYTES) return payload;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const attachmentId = `${UI_BLOB_PREFIX}${sha256}`;
  attachments.saveById(attachmentId, {
    bytes,
    name: `chat-ui-${sha256.slice(0, 12)}.json`,
    mimeType: "application/json",
  });
  return {
    blob: { attachmentId, sha256, sizeBytes: bytes.byteLength },
  };
}

/**
 * Resolve a `ChatUi` whose payload was stored in the attachment store back into its full inline payload.
 * Returns `ui` unchanged if the payload is already inline or if the blob has not synced to this pod yet.
 */
export function resolveChatUiPayload(ui: ChatUi, attachments: AttachmentStore): ChatUi {
  const blob = ui.payload.blob;
  if (!blob) return ui;
  const resolved = attachments.get(blob.attachmentId);
  if (!resolved) return ui;
  try {
    const raw = JSON.parse(readFileSync(resolved.path, "utf8"));
    const parsed = ChatUiPayload.safeParse(raw);
    if (!parsed.success) return ui;
    return { ...ui, payload: parsed.data };
  } catch {
    return ui;
  }
}

/** Extract the content-addressed attachment id from a `chat_uis` op's `payload_json`, if spilled to the blob store. */
export function chatUiBlobAttachmentId(payloadJson: unknown): string | undefined {
  if (typeof payloadJson !== "string" || !payloadJson.includes('"blob"')) return undefined;
  try {
    const parsed = JSON.parse(payloadJson) as { blob?: { attachmentId?: unknown } };
    const id = parsed?.blob?.attachmentId;
    return typeof id === "string" && isAttachmentId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export interface ChatUiToolDeps {
  core: HelmCore;
  attachments: AttachmentStore;
  apps?: AppsService;
  mcpClients?: McpClientManager;
}

/** Register `helm_show` in the canonical ToolRegistry so every harness (direct API, Claude, Codex, ACP) can show inline UIs. */
export function registerChatUiTools(tools: ToolRegistry, deps: ChatUiToolDeps): void {
  tools.register({
    name: "helm_show",
    title: "Show inline UI",
    description: [
      "Render an inline view inside this chat turn.",
      'Pass title, a concise plain-text/Markdown fallback summarizing the key facts (used on phone, search, Slack, and later turns), kind ("blocks" | "html" | "app"), and matching content:',
      '- kind "blocks": blocks[] using header, metrics ({ items: [{ label, value, delta?, tone? }] }), filters, table ({ columns: [{ key, label, kind? }], rows }), detail, form, chart ({ chartType: "bar"|"line"|"sparkline", data, xKey, yKey (numeric), valueSuffix? }), markdown, or alert.',
      '- kind "html": self-contained HTML/CSS/SVG/JS (no external URLs, no fetch, no cookies/localStorage; use Helm CSS vars --c-fg, --c-fg-2, --c-surface, --c-line, --c-info, --c-ok, --c-warn, --c-bad for dark+light) plus optional data (read via window.helmApp.initialData).',
      '- kind "app": app: { appId, pageId?, params? }.',
      "Declare any interactive buttons/forms in actions: [{ name, server, tool, confirm? }]. Keep the words of your answer in the chat reply; helm_show returns `shown as ui_…` plus warnings about anything that would look broken.",
    ].join(" "),
    input: HelmShowInput,
    validate: (raw) => {
      const checked = validateHelmShowInput(raw);
      return checked.ok ? { ok: true, data: raw as HelmShowInput } : { ok: false, error: checked.error };
    },
    run: async (rawInput, ctx) => {
      if (!ctx.threadId) throw new Error("helm_show can only be called inside a chat thread.");
      const checked = validateHelmShowInput(rawInput);
      if (!checked.ok) throw new Error(checked.error);
      const { title, fallback, kind } = checked.value;
      const warnings = [...checked.value.warnings];
      const payload: ChatUiPayload = { ...checked.value.payload };

      // Attach/enrich same-run read-only MCP tool provenance (with bounded recordedAnswer) so "Keep as app" can prove liveness.
      if (kind === "blocks" || kind === "html") {
        const prov = readChatToolProvenance({ threadId: ctx.threadId, runId: ctx.runId });
        if (payload.sources && payload.sources.length > 0) {
          payload.sources = payload.sources.map((decl) => {
            const declArgs = canonicalArgsKey(decl.arguments);
            const exact = prov.find(
              (p) => p.server === decl.server && p.tool === decl.tool && canonicalArgsKey(p.arguments) === declArgs,
            );
            const sameTool = prov.filter((p) => p.server === decl.server && p.tool === decl.tool);
            const match = exact ?? (sameTool.length === 1 && !decl.arguments ? sameTool[0] : undefined);
            return {
              ...decl,
              declared: decl.declared ?? true,
              ...(match?.sampleKeys && !decl.sampleKeys ? { sampleKeys: match.sampleKeys } : {}),
              ...(match?.recordedAnswer !== undefined && decl.recordedAnswer === undefined
                ? { recordedAnswer: match.recordedAnswer }
                : {}),
            };
          });
        } else if (prov.length > 0) {
          payload.sources = prov.map((p) => ({ ...p, declared: false }));
        }
      }

      // Check declared actions against registered tools / MCP servers so the agent hears if a button would fail.
      for (const action of payload.actions ?? []) {
        if (action.server === "helm") {
          const t = tools.get(action.tool);
          if (!t) warnings.push(`action "${action.name}": Helm tool "${action.tool}" is not registered.`);
          else if (t.ownerOnly) warnings.push(`action "${action.name}": Helm tool "${action.tool}" is owner-only.`);
        } else if (deps.mcpClients) {
          const srv = deps.mcpClients.get(action.server);
          if (!srv) warnings.push(`action "${action.name}": MCP server "${action.server}" is not configured.`);
          else if (srv.enabled === false) warnings.push(`action "${action.name}": MCP server "${action.server}" is disabled.`);
        }
      }

      // For `kind: "app"`, verify the app/page exists and store an immutable snapshot of its data.
      if (kind === "app" && payload.app) {
        const snapshotAt = new Date().toISOString();
        if (!deps.apps) throw new Error("Helm Apps are not available on this pod.");
        let loaded: ReturnType<AppsService["store"]["get"]>;
        try {
          loaded = deps.apps.store.get(payload.app.appId);
        } catch {
          throw new Error(`Unknown app "${payload.app.appId}"; check apps with helm_app_list or pick kind "blocks" or "html".`);
        }
        const doc = loaded.doc;
        const pageIds = Object.keys(doc.pages) as PageId[];
        const pageId = payload.app.pageId ?? doc.homePageId ?? pageIds[0];
        if (payload.app.pageId && !Object.prototype.hasOwnProperty.call(doc.pages, payload.app.pageId)) {
          throw new Error(`App "${doc.name}" has no page "${payload.app.pageId}" (pages: ${pageIds.join(", ") || "none"}).`);
        }
        if (pageId) {
          try {
            const live = await deps.apps.runtime.page(
              {
                appId: payload.app.appId,
                pageId,
                ...(payload.app.params ? { params: payload.app.params as Record<string, string | number | boolean> } : {}),
              },
              ctx.signal,
            );
            const candidate: ChatUiPayload = { ...payload, snapshot: live, snapshotAt };
            if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= CHAT_UI_MAX_PAYLOAD_BYTES) {
              payload.snapshot = live;
              payload.snapshotAt = snapshotAt;
            } else {
              payload.snapshot = { appName: doc.name, pageId, truncated: true };
              payload.snapshotAt = snapshotAt;
              warnings.push("live app snapshot exceeded the 2 MB UI limit and was omitted; the view will refresh live or show fallback.");
            }
          } catch (e) {
            payload.snapshot = { appName: doc.name, pageId, revision: doc.revision };
            payload.snapshotAt = snapshotAt;
            const msg = errorMessage(e);
            if (!/not available yet/i.test(msg)) {
              warnings.push(`could not capture live app snapshot (${msg}); fallback will show until refreshed.`);
            }
          }
        }
      }

      const storedPayload = storeChatUiPayload(payload, deps.attachments);
      const ui = deps.core.createChatUi({
        threadId: ctx.threadId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        title,
        fallback,
        kind,
        payload: storedPayload,
      });

      const line = `shown as ${ui.id}`;
      return warnings.length ? `${line}\nWarnings:\n${warnings.map((w) => `- ${w}`).join("\n")}` : line;
    },
  });
}

export type ChatUiActionOutcome =
  | {
      status: "confirm_required";
      summary: {
        action: string;
        server: string;
        tool: string;
        toolTitle?: string;
        description?: string;
        arguments: Record<string, unknown>;
        readOnly: false;
      };
    }
  | {
      status: "ok";
      result: unknown;
    };

/**
 * Execute an action declared on a stored `ChatUi` (or an app-visible tool on an `mcp_app`'s server).
 * Enforces:
 * 1. The UI exists and the action is explicitly declared (or app-visible on the same MCP server).
 * 2. The chat's role and worker scope are allowed to call that server/tool (never owner-only tools).
 * 3. Every action that is NOT authoritatively read-only (or has `confirm: true`) returns
 *    `confirm_required` with Helm's own summary until `confirmed: true` is sent by Helm's parent modal.
 */
export async function executeChatUiAction(
  params: { uiId: ChatUiId; action: string; arguments: Record<string, unknown>; confirmed: boolean },
  deps: { core: HelmCore; attachments: AttachmentStore; tools: ToolRegistry; mcpClients: McpClientManager },
): Promise<ChatUiActionOutcome> {
  const rawUi = deps.core.chatUis.get(params.uiId);
  if (!rawUi) throw new Error(`Unknown UI view "${params.uiId}".`);
  const ui = resolveChatUiPayload(rawUi, deps.attachments);

  const declared: ChatUiAction | undefined = ui.payload.actions?.find((a) => a.name === params.action);
  let targetServer: string;
  let targetTool: string;
  let declaredConfirm = false;

  if (declared) {
    targetServer = declared.server;
    targetTool = declared.tool;
    declaredConfirm = declared.confirm === true;
  } else if (ui.kind === "mcp_app" && ui.payload.mcpServer) {
    targetServer = ui.payload.mcpServer;
    targetTool = params.action;
    const discovered = deps.mcpClients.cachedTools(targetServer) ?? await deps.mcpClients.discoverTools(targetServer);
    const info = discovered.find((t) => t.name === targetTool);
    if (!info) throw new Error(`Action "${params.action}" is not exposed by "${targetServer}".`);
    if (!isToolCallableByApp(info)) {
      throw new Error(`Tool "${targetTool}" on "${targetServer}" cannot be called from a UI view.`);
    }
  } else {
    throw new Error(`Action "${params.action}" is not allowed on this view.`);
  }

  const thread = deps.core.getThread(ui.threadId);
  const roleId = thread?.roleId ?? deps.core.getDefaultRoleId();
  const role = roleId ? deps.core.getRole(roleId) : undefined;
  const scope = workerToolScope(deps.core, thread?.handoff);

  if (targetServer === "helm") {
    const helmTool = deps.tools.get(targetTool);
    if (!helmTool) throw new Error(`Helm tool "${targetTool}" is not available.`);
    if (helmTool.ownerOnly) throw new Error(`Helm tool "${targetTool}" is not allowed from a chat view.`);
    if (helmTool.enabled?.() === false) throw new Error(helmTool.disabledMessage ?? `Helm tool "${targetTool}" is disabled.`);
    if (scope && !scope.some((pattern) => skillToolMatch(pattern, targetTool))) {
      throw new Error(`This chat is not allowed to call "${targetTool}".`);
    }
    const isReadOnly = helmTool.readOnly === true;
    const needsConfirm = declaredConfirm || !isReadOnly;
    if (needsConfirm && !params.confirmed) {
      return {
        status: "confirm_required",
        summary: {
          action: params.action,
          server: "helm",
          tool: targetTool,
          toolTitle: helmTool.title,
          description: helmTool.description,
          arguments: params.arguments,
          readOnly: false,
        },
      };
    }
    const invoked = await deps.tools.invoke(targetTool, params.arguments, {
      ...(roleId ? { roleId } : {}),
      threadId: ui.threadId,
      ...(ui.runId ? { runId: ui.runId } : {}),
      requester: { type: "owner", id: "owner", name: "Owner" },
    });
    if (invoked.status === "denied") throw new Error(invoked.reason);
    if (invoked.status === "error") throw new Error(invoked.error);
    return { status: "ok", result: invoked.output };
  }

  // External MCP server
  const srv = deps.mcpClients.get(targetServer);
  if (!srv || srv.enabled === false) throw new Error(`Connection "${targetServer}" is not enabled.`);
  if (role && !roleAllowsMcpServer(role, targetServer)) {
    throw new Error(`This chat is not allowed to use "${targetServer}".`);
  }
  if (scope && !scope.some((pattern) => skillToolMatch(pattern, "mcp_call"))) {
    throw new Error(`This chat is not allowed to call external connections.`);
  }

  let toolInfo = deps.mcpClients.cachedTools(targetServer)?.find((t) => t.name === targetTool);
  if (!toolInfo) {
    try {
      toolInfo = (await deps.mcpClients.discoverTools(targetServer)).find((t) => t.name === targetTool);
    } catch {
      // Unknown tool annotations default to NOT read-only (must ask!).
    }
  }
  const annotations = toolInfo?.annotations;
  const isReadOnly = annotations?.readOnlyHint === true && annotations?.destructiveHint !== true;
  const needsConfirm = declaredConfirm || !isReadOnly;
  if (needsConfirm && !params.confirmed) {
    return {
      status: "confirm_required",
      summary: {
        action: params.action,
        server: targetServer,
        tool: targetTool,
        ...(toolInfo?.description ? { description: toolInfo.description } : {}),
        arguments: params.arguments,
        readOnly: false,
      },
    };
  }

  const raw = await deps.mcpClients.callTool(targetServer, targetTool, params.arguments);
  return { status: "ok", result: raw };
}
