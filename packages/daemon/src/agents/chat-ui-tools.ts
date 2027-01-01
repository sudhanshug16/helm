import type { HelmCore } from "@helm/core";
import {
  CHAT_UI_INLINE_MAX_BYTES,
  CHAT_UI_MAX_PAYLOAD_BYTES,
  ChatUiPayload,
  HelmShowInput,
  validateHelmShowInput,
  type ChatUi,
  type PageId,
} from "@helm/protocol";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAttachmentId, type AttachmentStore } from "../attachments/store";
import type { AppsService } from "../apps";
import type { StudioService } from "../studio/service";
import type { McpClientManager } from "../tools/mcp-client";
import { errorMessage } from "../util/log";
import type { ToolRegistry } from "./tool-registry";

/** Two-sentence system prompt guidance for `helm_show`. */
export const HELM_SHOW_PROMPT_RULE =
  "Use `helm_show` when seeing beats reading (tables, charts, forms, small interactive views, or a live piece of a Helm app). Keep the words of your answer in the chat message itself, and always supply a clear plain-text or Markdown `fallback`.";

const UI_BLOB_PREFIX = "att_ui_";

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
  studio?: StudioService;
  mcpClients?: McpClientManager;
}

/** Register `helm_show` in the canonical ToolRegistry so every harness (direct API, Claude, Codex, ACP) can show inline UIs. */
export function registerChatUiTools(tools: ToolRegistry, deps: ChatUiToolDeps): void {
  tools.register({
    name: "helm_show",
    title: "Show inline UI",
    description: [
      "Render an inline view inside this chat turn (table, chart, metrics, form, self-contained HTML sandbox, or a live piece of a Helm app).",
      'Pass title, required plain-text/Markdown fallback, kind ("blocks" | "html" | "app"), and matching content (blocks, html + optional data, or app: { appId, pageId?, params? }).',
      "Keep the words of your answer in the chat reply itself; helm_show adds a visual view and returns `shown as ui_…` plus any warnings about what would look broken.",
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
        if (deps.apps) {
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
        } else {
          if (!deps.studio) throw new Error("Helm Apps are not available on this pod.");
          let record: ReturnType<StudioService["get"]>;
          try {
            record = deps.studio.get(payload.app.appId);
          } catch {
            throw new Error(`Unknown app "${payload.app.appId}"; check apps first or pick kind "blocks" or "html".`);
          }
          const doc = record.published ?? record.draft;
          const pageIds = Object.keys(doc.pages) as PageId[];
          const pageId = payload.app.pageId ?? doc.homePageId ?? pageIds[0];
          if (payload.app.pageId && !Object.prototype.hasOwnProperty.call(doc.pages, payload.app.pageId)) {
            throw new Error(`App "${doc.name}" has no page "${payload.app.pageId}" (pages: ${pageIds.join(", ") || "none"}).`);
          }
          if (record.published && pageId) {
            try {
              const live = await deps.studio.livePage(
                {
                  appId: payload.app.appId,
                  pageId,
                  ...(payload.app.params ? { params: payload.app.params } : {}),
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
              payload.snapshot = { appName: doc.name, pageId, unavailable: errorMessage(e) };
              payload.snapshotAt = snapshotAt;
              warnings.push(`could not capture live app snapshot (${errorMessage(e)}); fallback will show until refreshed.`);
            }
          } else {
            payload.snapshot = { appName: doc.name, pageId, draftOnly: true };
            payload.snapshotAt = snapshotAt;
            warnings.push(`app "${doc.name}" is not published yet; publish it so the view can refresh live.`);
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
