import { HelmError } from "@helm/core";
import {
  chatPreview,
  formatChatDebugMarkdown,
  formatChatDebugUri,
  parseChatDebugUri,
  redactChatDebugSnapshot,
  studioAttachedIds,
  type AgentRole,
  type AgentRun,
  type ChatDebugInspectResult,
  type ChatDebugMessage,
  type ChatDebugPublishResult,
  type ChatDebugRun,
  type ChatDebugSnapshot,
  type ChatDebugTarget,
  type ChatDebugToolCall,
  type DiagLogEntry,
  type ToolCall,
} from "@helm/protocol";
import { z } from "zod";
import type { ToolRegistry } from "../agents/tool-registry";
import { HELMD_VERSION } from "../config";
import type { HelmDaemon } from "../server";
import { builderRole } from "../studio/suggest";

/**
 * Chat debug links (`helm://chat/...`): assemble a redacted, self-contained
 * snapshot of one chat — Agent thread or Studio App Editor chat — with its live
 * run (streamed text, the exact in-flight tool call) or Studio phase, recent
 * runs, transcript with tool calls, pending secret cards and the
 * matching lines of helmd's local diagnostic ring buffer. Served by RPC
 * (`debug.inspectChat` / `debug.publishChat`), `GET /v1/debug/chat`, and the
 * read-only `helm_debug_chat` tool (MCP and agents).
 */

/** Newest transcript messages / Studio turns kept in one snapshot. */
export const CHAT_DEBUG_MAX_MESSAGES = 120;
export const CHAT_DEBUG_MAX_RUNS = 10;
export const CHAT_DEBUG_MAX_LOG_LINES = 80;
/** How far back in the ring buffer to search for matching log lines. */
const LOG_SCAN_LINES = 4_000;

/** Resolve a `helm://chat/...` link, a thread id, a run id, or a Studio App id. */
export function resolveChatRef(d: HelmDaemon, ref: string): ChatDebugTarget {
  const raw = ref.trim();
  const parsed = parseChatDebugUri(raw);
  if (parsed) return parsed;
  if (/^helm:/i.test(raw)) throw new HelmError("bad_request", `Not a chat debug link: ${raw.slice(0, 120)}. Use helm://chat/thread/<threadId> or helm://chat/studio/<appId>.`);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(raw)) throw new HelmError("bad_request", "ref must be a helm://chat/... link, a thread id, a run id, or a Studio App id");
  if (d.core.getThread(raw)) return { kind: "thread", threadId: raw };
  const run = raw.startsWith("run_") ? d.core.runs.get(raw) : undefined;
  if (run) return { kind: "thread", threadId: run.threadId, runId: run.id };
  if (d.studio.store.get(raw)) return { kind: "studio", appId: raw };
  throw new HelmError("not_found", `No chat found for ${raw}`);
}

const durationOf = (start?: string, end?: string): number | undefined => {
  if (!start || !end) return undefined;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
};

function toolCallOf(c: ToolCall): ChatDebugToolCall {
  const durationMs = durationOf(c.startedAt, c.finishedAt);
  return {
    id: c.id,
    tool: c.tool,
    status: c.status,
    ...(c.label ? { label: c.label } : {}),
    ...(c.inputLine ? { inputLine: c.inputLine } : {}),
    ...(c.input !== undefined ? { input: c.input } : {}),
    ...(c.output !== undefined ? { output: c.output } : {}),
    ...(c.error ? { error: c.error } : {}),
    ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
    ...(c.background !== undefined ? { background: c.background } : {}),
    ...(c.startedAt ? { startedAt: c.startedAt } : {}),
    ...(c.finishedAt ? { finishedAt: c.finishedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function podNameOf(d: HelmDaemon, podId: string | undefined): string | undefined {
  if (!podId) return undefined;
  return d.core.podName(podId) ?? (podId === d.core.podId ? d.config.podName : undefined);
}

function runOf(d: HelmDaemon, r: AgentRun): ChatDebugRun {
  const durationMs = durationOf(r.startedAt, r.finishedAt);
  const podName = podNameOf(d, r.podId);
  return {
    id: r.id,
    status: r.status,
    model: r.model,
    podId: r.podId,
    ...(podName ? { podName } : {}),
    ...(r.startedAt ? { startedAt: r.startedAt } : {}),
    ...(r.finishedAt ? { finishedAt: r.finishedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(r.summary ? { summary: r.summary } : {}),
    ...(r.error ? { error: r.error } : {}),
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cachedTokens: r.cachedTokens,
    costUsd: r.estimatedCostUsd,
  };
}

/** Credential *references* are configuration, never keys; still, only non-secret fields are copied. */
function modelOf(d: HelmDaemon, role: AgentRole | undefined, harness?: string): ChatDebugSnapshot["model"] {
  if (!role) return undefined;
  const m = role.modelConfig;
  return {
    roleId: role.id,
    roleSlug: role.slug,
    roleName: role.name,
    provider: m.provider,
    model: m.model,
    harness: harness ?? d.runtime.harnessFor(role),
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.acpPreset ? { acpPreset: m.acpPreset } : {}),
    ...(m.acpCommand ? { acpCommand: m.acpCommand } : {}),
  };
}

/** Newest `max` ring-buffer lines mentioning any of `needles` (ids), plus untagged lines of `area`. */
export function matchingLogLines(entries: DiagLogEntry[], needles: string[], opts: { area?: string; untaggedKey?: string } = {}): DiagLogEntry[] {
  const ids = needles.filter((n) => n.length >= 4);
  const out: DiagLogEntry[] = [];
  for (const entry of entries) {
    const text = `${entry.msg} ${entry.data ? JSON.stringify(entry.data) : ""}`;
    const byId = ids.some((id) => text.includes(id));
    const byArea = !!opts.area && entry.area === opts.area && !!opts.untaggedKey && !(entry.data && opts.untaggedKey in entry.data);
    if (byId || byArea) out.push(entry);
  }
  return out.slice(-CHAT_DEBUG_MAX_LOG_LINES);
}

function base(d: HelmDaemon, target: ChatDebugTarget, title: string): Pick<ChatDebugSnapshot, "version" | "uri" | "target" | "title" | "generatedAt" | "helm"> {
  const podName = podNameOf(d, d.core.podId);
  return {
    version: 1,
    uri: formatChatDebugUri(target),
    target,
    title,
    generatedAt: new Date().toISOString(),
    helm: {
      version: HELMD_VERSION,
      podId: d.core.podId,
      ...(podName ? { podName } : {}),
      platform: `${process.platform}-${process.arch}`,
    },
  };
}

function threadSnapshot(d: HelmDaemon, target: Extract<ChatDebugTarget, { kind: "thread" }>): ChatDebugSnapshot {
  const thread = d.core.getThread(target.threadId);
  if (!thread) throw new HelmError("not_found", `thread not found: ${target.threadId}`);
  const role = d.core.getRole(thread.roleId);
  const notes: string[] = [];
  let taskKey: string | undefined;
  let task: ReturnType<HelmDaemon["core"]["getTask"]>["task"] | undefined;
  if (thread.taskId) {
    try {
      task = d.core.getTask(thread.taskId).task;
      taskKey = task.key;
    } catch {
      notes.push(`Task ${thread.taskId} no longer exists.`);
    }
  }
  const runs = d.core.runs.list({ threadId: thread.id, limit: CHAT_DEBUG_MAX_RUNS }).items.reverse();
  if (target.runId && !runs.some((r) => r.id === target.runId)) {
    const focused = d.core.runs.get(target.runId);
    if (focused?.threadId === thread.id) runs.unshift(focused);
    else notes.push(`Run ${target.runId} is not part of this thread.`);
  }
  if (target.runId) notes.push(`Link focuses on run ${target.runId}.`);
  const runIds = new Set(runs.map((r) => r.id));
  const runPodById = new Map<string, string>(runs.map((r) => [r.id, r.podId]));

  const transcript = d.core.threads.transcript(thread.id);
  const threadUis = d.core.chatUis.listByThread(thread.id);
  if (transcript.length > CHAT_DEBUG_MAX_MESSAGES) notes.push(`Transcript truncated: showing the newest ${CHAT_DEBUG_MAX_MESSAGES} of ${transcript.length} messages.`);
  const messages: ChatDebugMessage[] = transcript.slice(-CHAT_DEBUG_MAX_MESSAGES).map((m) => {
    const podId = m.podId ?? (m.runId ? (runPodById.get(m.runId) ?? d.core.runs.get(m.runId)?.podId) : undefined);
    const podName = podNameOf(d, podId);
    return {
      id: m.id,
      at: m.createdAt,
      authorType: m.authorType,
      authorName: m.authorName || m.authorId,
      content: m.content,
      ...(m.runId ? { runId: m.runId } : {}),
      ...(podId ? { podId } : {}),
      ...(podName ? { podName } : {}),
      toolCalls: m.toolCalls.map(toolCallOf),
      ...(m.order?.length ? { order: m.order } : {}),
      attachments: m.attachments.map((a) => ({
        id: a.id,
        kind: a.kind,
        name: a.name,
        ...(a.mimeType ? { mimeType: a.mimeType } : {}),
        ...(a.sizeBytes !== undefined ? { sizeBytes: a.sizeBytes } : {}),
      })),
    };
  });
  const uis = threadUis.map((u) => ({
    id: u.id,
    ...(u.runId ? { runId: u.runId } : {}),
    ...(u.toolCallId ? { toolCallId: u.toolCallId } : {}),
    title: u.title,
    fallback: u.fallback,
    kind: u.kind,
    createdAt: u.createdAt,
  }));

  const live = d.runtime.liveRunSnapshot(thread.id);
  const activeRun: ChatDebugSnapshot["activeRun"] = live && {
    run: runOf(d, live.run),
    elapsedMs: Math.max(0, Date.now() - Date.parse(live.run.startedAt ?? new Date().toISOString())),
    text: live.text,
    toolCalls: live.toolCalls.map(toolCallOf),
    ...(live.order?.length ? { order: live.order } : {}),
    ...(live.summary ? { summary: live.summary } : {}),
    harness: live.harness,
    ...(live.session ? { session: live.session } : {}),
    ...(live.lastEventAt ? { lastEventAt: live.lastEventAt } : {}),
  };
  if (live) runIds.add(live.run.id);

  const secretRequests = d.secretRequests.list({ threadId: thread.id }).slice(-20)
    .map((r) => ({ id: r.id, status: r.status, title: r.title, createdAt: r.createdAt }));

  const logs = matchingLogLines(d.diag.tail(LOG_SCAN_LINES), [thread.id, ...runIds, ...(thread.taskId ? [thread.taskId] : [])]);

  const previewTitle = chatPreview({ thread, ...(task && { task }), messages: transcript, uis: threadUis }).title;
  return {
    ...base(d, target, previewTitle || (role ? `${role.name} · ${thread.kind === "role_main" ? "main thread" : thread.kind.replace("_", " ")}` : "Agent thread")),
    model: modelOf(d, role, live?.harness),
    thread: {
      id: thread.id,
      kind: thread.kind,
      status: thread.status,
      title: thread.title,
      ...(thread.taskId ? { taskId: thread.taskId } : {}),
      ...(taskKey ? { taskKey } : {}),
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    },
    ...(activeRun ? { activeRun } : {}),
    runs: runs.map((r) => runOf(d, r)),
    messages,
    uis,
    secretRequests,
    logs,
    notes,
  };
}

function studioSnapshot(d: HelmDaemon, target: Extract<ChatDebugTarget, { kind: "studio" }>): ChatDebugSnapshot {
  const record = d.studio.store.get(target.appId);
  if (!record) throw new HelmError("not_found", `App not found: ${target.appId}`);
  const notes: string[] = [];
  const draft = record.draft;
  const pageTurns = record.turns.filter((t) => !target.pageId || t.pageId === target.pageId);
  if (target.pageId && !draft.pages[target.pageId as keyof typeof draft.pages]) notes.push(`Page ${target.pageId} no longer exists in the draft.`);
  const turns = pageTurns.slice(-Math.floor(CHAT_DEBUG_MAX_MESSAGES / 2));
  if (pageTurns.length > turns.length) notes.push(`Showing the newest ${turns.length} of ${pageTurns.length} requests.`);
  const messages: ChatDebugMessage[] = [];
  for (const t of turns) {
    const anchor = t.anchor.kind === "component" ? `components ${studioAttachedIds(t.anchor).join(", ")}`
      : t.anchor.kind === "page" ? `page ${t.anchor.pageId}` : "whole app";
    messages.push({ id: `${t.id}:ask`, at: t.createdAt, authorType: "owner", authorName: "Owner", content: `${t.prompt}\n\n_(anchor: ${anchor}; base revision r${t.baseRevision})_`, toolCalls: [], attachments: [] });
    messages.push({
      id: t.id,
      at: t.updatedAt,
      authorType: "agent",
      authorName: "App Builder",
      content: t.summary ?? (t.status === "applied" ? `Applied${t.revision ? ` as r${t.revision}` : ""}.` : ""),
      status: t.status,
      ...(t.error ? { error: t.error } : {}),
      toolCalls: [],
      attachments: [],
    });
  }
  const live = d.studio.live.get(target.appId, target.turnId);
  const role = builderRole(d);
  const harness = role?.modelConfig.provider === "acp" ? role.modelConfig.acpPreset ?? role.modelConfig.acpCommand ?? "acp (bare session)" : role ? `direct-api:${role.modelConfig.provider}` : undefined;
  const pageId = target.pageId ?? (live?.turnId ? record.turns.find((t) => t.id === live.turnId)?.pageId : undefined);
  const pageName = pageId ? draft.pages[pageId as keyof typeof draft.pages]?.name : undefined;
  const turnIds = turns.map((t) => t.id);
  const logs = matchingLogLines(d.diag.tail(LOG_SCAN_LINES), [target.appId, ...turnIds], { area: "studio", untaggedKey: "appId" });
  notes.push("Studio App Builder requests run outside AgentRuntime (legacy path); there is no AgentRun or per-call tool transcript.");
  return {
    ...base(d, target, `${draft.name} · App Editor chat`),
    ...(role ? { model: { ...modelOf(d, role, harness) } } : {}),
    studio: {
      appId: target.appId,
      name: draft.name,
      revision: draft.revision,
      ...(pageId ? { pageId } : {}),
      ...(pageName ? { pageName } : {}),
      ...(live ? { live } : {}),
    },
    runs: [],
    messages,
    uis: [],
    secretRequests: [],
    logs,
    notes,
  };
}

/** `debug.inspectChat`: the redacted snapshot and its Markdown report. */
export function inspectChat(d: HelmDaemon, ref: string): ChatDebugInspectResult {
  const target = resolveChatRef(d, ref);
  const raw = target.kind === "thread" ? threadSnapshot(d, target) : studioSnapshot(d, target);
  const snapshot = redactChatDebugSnapshot(raw);
  return { uri: snapshot.uri, snapshot, markdown: formatChatDebugMarkdown(snapshot) };
}

/** `debug.publishChat`: inspect, then upload the redacted snapshot to the configured Helm Hub. */
export async function publishChatDebug(d: HelmDaemon, ref: string): Promise<ChatDebugPublishResult> {
  const { uri, snapshot, markdown } = inspectChat(d, ref);
  const created = await d.hubClient.publishDebugSnapshot({ uri, title: snapshot.title, kind: snapshot.target.kind, snapshot, markdown });
  d.logger.info("chat debug snapshot published", { area: "hub", uri, kind: snapshot.target.kind, expiresAt: created.expiresAt });
  return { uri, hubUrl: created.url, mdUrl: created.mdUrl, jsonUrl: created.jsonUrl, token: created.token, expiresAt: created.expiresAt };
}

/** Read-only `helm_debug_chat`: any MCP-connected agent given a `helm://chat/...` link can inspect that chat. */
export function registerDebugTools(registry: ToolRegistry, d: HelmDaemon): void {
  registry.register({
    name: "helm_debug_chat",
    title: "Inspect a Helm chat (debug link)",
    description:
      "Inspect exactly what happened in one Helm chat from its debug link: helm://chat/thread/<threadId> (Agent thread / task in Work) or helm://chat/studio/<appId> (Studio App Editor chat); a raw thread id, run id or App id also works. Returns a redacted report: agent model / harness, the active run with streamed text and the tool call currently in flight (or Studio's live phase, elapsed time and underlying error), recent runs, the transcript with tool inputs / outputs / errors / durations, pending secret cards, and matching helmd log lines. Read-only.",
    input: z.object({
      ref: z.string().trim().min(1).max(512).describe("helm://chat/... link, thread id, run id, or Studio App id"),
      format: z.enum(["markdown", "json"]).default("markdown").describe("markdown (default, best for reading) or json (the structured snapshot)"),
    }),
    readOnly: true,
    run: async (i) => {
      const result = inspectChat(d, i.ref);
      return i.format === "json" ? { uri: result.uri, snapshot: result.snapshot } : result.markdown;
    },
  });
}
