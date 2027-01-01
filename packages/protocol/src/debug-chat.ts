import { z } from "zod";
import { MessageOrder } from "./agents";
import { ChatUiKind, type ChatUi } from "./chat-ui";
import { messageParts } from "./chat-view";
import type { ToolCall } from "./common";
import { DiagLogEntry, formatDiagEntry } from "./diag-log";
import type { ChatUiId, MessageId, RunId, ThreadId } from "./ids";
import { CHAT_DEBUG_SENSITIVE_KEY, redactChatDebugText, redactChatDebugValue } from "./redact";

export { CHAT_DEBUG_SENSITIVE_KEY, redactChatDebugText, redactChatDebugValue };

/**
 * Chat debug links: one canonical URI per Helm chat and a redacted, self-contained
 * snapshot of what happened in it, so another coding agent (on this machine or
 * another one) can inspect a chat from a single link.
 *
 *   helm://chat/thread/<threadId>[?run=<runId>]            Agent thread (Agents, drawer, Board tasks)
 *   helm://chat/studio/<appId>[?page=<pageId>&turn=<id>]   Studio App Editor chat
 *
 * Pure: no I/O. helmd builds snapshots (`debug.inspectChat`), Helm Hub stores
 * them behind unguessable share tokens (`/d/<token>`), and both run
 * {@link redactChatDebugSnapshot} on every snapshot they touch.
 */

export const CHAT_DEBUG_SNAPSHOT_VERSION = 1;
/** Largest snapshot (JSON + Markdown) a Hub accepts. */
export const CHAT_DEBUG_MAX_BYTES = 2 * 1024 * 1024;
/** Default lifetime of a Hub debug link. */
export const CHAT_DEBUG_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Ids in a debug URI: Helm ids (`thr_…`, `run_…`, `app_…`) are a subset; nothing that could escape a path. */
const DebugRefId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "invalid id");

export const ChatDebugTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), threadId: DebugRefId, runId: DebugRefId.optional() }),
  z.object({ kind: z.literal("studio"), appId: DebugRefId, pageId: DebugRefId.optional(), turnId: DebugRefId.optional() }),
]);
export type ChatDebugTarget = z.infer<typeof ChatDebugTargetSchema>;

/** `helm://chat/thread/<threadId>?run=<runId>` or `helm://chat/studio/<appId>?page=<pageId>&turn=<turnId>`. */
export function formatChatDebugUri(target: ChatDebugTarget): string {
  const t = ChatDebugTargetSchema.parse(target);
  const query = new URLSearchParams();
  if (t.kind === "thread") {
    if (t.runId) query.set("run", t.runId);
  } else {
    if (t.pageId) query.set("page", t.pageId);
    if (t.turnId) query.set("turn", t.turnId);
  }
  const qs = query.toString();
  return `helm://chat/${t.kind}/${t.kind === "thread" ? t.threadId : t.appId}${qs ? `?${qs}` : ""}`;
}

/** Parse a `helm://chat/...` link (surrounding whitespace / `<>` tolerated). `null` for anything else. */
export function parseChatDebugUri(raw: unknown): ChatDebugTarget | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().replace(/^<|>$/g, "");
  const m = /^helm:\/\/chat\/(thread|studio)\/([^/?#]+)\/?(?:\?([^#]*))?(?:#.*)?$/i.exec(text);
  if (!m) return null;
  const kind = (m[1] as string).toLowerCase();
  let id: string;
  try {
    id = decodeURIComponent(m[2] as string);
  } catch {
    return null;
  }
  const q = new URLSearchParams(m[3] ?? "");
  const opt = (key: string) => {
    const v = q.get(key)?.trim();
    return v ? v : undefined;
  };
  const candidate = kind === "thread"
    ? { kind, threadId: id, ...(opt("run") ? { runId: opt("run") } : {}) }
    : { kind, appId: id, ...(opt("page") ? { pageId: opt("page") } : {}), ...(opt("turn") ? { turnId: opt("turn") } : {}) };
  const parsed = ChatDebugTargetSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/* ------------------------------ snapshot ------------------------------ */

/**
 * Where a Studio App Editor request is right now. `loading_sources` covers MCP
 * metadata discovery before the model is asked; the ACP phases cover the bare
 * App Builder session; `waiting_llm` a direct-API completion.
 */
export const StudioLivePhaseSchema = z.enum([
  "queued",
  "loading_sources",
  "launching_acp",
  "initializing_acp",
  "creating_session",
  "prompting_acp",
  "waiting_llm",
  "validating",
  "applying",
]);
export type StudioLivePhase = z.infer<typeof StudioLivePhaseSchema>;

export const StudioLiveTraceSchema = z.object({
  appId: z.string(),
  turnId: z.string().optional(),
  phase: StudioLivePhaseSchema,
  /** `running` while in flight; the last trace per App is kept after it ends. */
  outcome: z.enum(["running", "applied", "failed", "cancelled"]),
  startedAt: z.string(),
  phaseStartedAt: z.string(),
  finishedAt: z.string().optional(),
  provider: z.string().optional(),
  harness: z.string().optional(),
  model: z.string().optional(),
  charsReceived: z.number().int().nonnegative().default(0),
  /** The bare App Builder session tried to use this tool (and was torn down). */
  rejectedToolUse: z.string().optional(),
  /** The underlying (redacted) error, not the author-facing message. */
  rawError: z.string().optional(),
  phases: z.array(z.object({ phase: StudioLivePhaseSchema, at: z.string() })).default([]),
});
export type StudioLiveTrace = z.infer<typeof StudioLiveTraceSchema>;

export const ChatDebugToolCallSchema = z.object({
  id: z.string(),
  tool: z.string(),
  status: z.string(),
  label: z.string().optional(),
  inputLine: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.string().optional(),
  exitCode: z.number().int().optional(),
  background: z.boolean().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
});
export type ChatDebugToolCall = z.infer<typeof ChatDebugToolCallSchema>;

export const ChatDebugAttachmentSchema = z.object({
  id: z.string(),
  kind: z.string().default("file"),
  name: z.string(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export type ChatDebugAttachment = z.infer<typeof ChatDebugAttachmentSchema>;

export const ChatDebugUiSchema = z.object({
  id: z.string(),
  runId: z.string().optional(),
  toolCallId: z.string().optional(),
  title: z.string(),
  fallback: z.string(),
  kind: ChatUiKind.default("blocks"),
  createdAt: z.string().optional(),
});
export type ChatDebugUi = z.infer<typeof ChatDebugUiSchema>;

export const ChatDebugMessageSchema = z.object({
  id: z.string(),
  at: z.string(),
  authorType: z.string(),
  authorName: z.string(),
  content: z.string(),
  runId: z.string().optional(),
  podId: z.string().optional(),
  podName: z.string().optional(),
  toolCalls: z.array(ChatDebugToolCallSchema).default([]),
  order: MessageOrder.optional(),
  attachments: z.array(ChatDebugAttachmentSchema).optional(),
  /** Studio turns: status / summary / error. */
  status: z.string().optional(),
  error: z.string().optional(),
});
export type ChatDebugMessage = z.infer<typeof ChatDebugMessageSchema>;

export const ChatDebugRunSchema = z.object({
  id: z.string(),
  status: z.string(),
  model: z.string().optional(),
  podId: z.string().optional(),
  podName: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  /** Prompt tokens served from the provider's prompt cache (subset of `inputTokens` where the harness reports it). */
  cachedTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});
export type ChatDebugRun = z.infer<typeof ChatDebugRunSchema>;

export const ChatDebugLiveRunSchema = z.object({
  run: ChatDebugRunSchema,
  elapsedMs: z.number().nonnegative(),
  /** Streamed text of the current turn so far (tail-bounded). */
  text: z.string().default(""),
  /** Tool calls streamed during the current run, including the one currently in flight. */
  toolCalls: z.array(ChatDebugToolCallSchema).default([]),
  order: MessageOrder.optional(),
  /** The live run summary (`Running git status`), as shown in the run bar. */
  summary: z.string().optional(),
  harness: z.string().optional(),
  session: z.object({ sessionId: z.string().optional(), pid: z.number().int().optional() }).optional(),
  lastEventAt: z.string().optional(),
});
export type ChatDebugLiveRun = z.infer<typeof ChatDebugLiveRunSchema>;

export const ChatDebugSnapshotSchema = z.object({
  version: z.literal(CHAT_DEBUG_SNAPSHOT_VERSION),
  uri: z.string(),
  target: ChatDebugTargetSchema,
  title: z.string(),
  generatedAt: z.string(),
  helm: z.object({ version: z.string(), podId: z.string(), podName: z.string().optional(), platform: z.string().optional() }),
  /** Model / harness configuration of the agent behind the chat (credential references only, never keys). */
  model: z.object({
    roleId: z.string().optional(),
    roleSlug: z.string().optional(),
    roleName: z.string().optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
    harness: z.string().optional(),
    effort: z.string().optional(),
    acpPreset: z.string().optional(),
    acpCommand: z.string().optional(),
  }).optional(),
  thread: z.object({
    id: z.string(),
    kind: z.string(),
    status: z.string(),
    title: z.string(),
    taskId: z.string().optional(),
    taskKey: z.string().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  }).optional(),
  studio: z.object({
    appId: z.string(),
    name: z.string(),
    revision: z.number().int().nonnegative(),
    pageId: z.string().optional(),
    pageName: z.string().optional(),
    live: StudioLiveTraceSchema.optional(),
  }).optional(),
  activeRun: ChatDebugLiveRunSchema.optional(),
  runs: z.array(ChatDebugRunSchema).default([]),
  messages: z.array(ChatDebugMessageSchema).default([]),
  uis: z.array(ChatDebugUiSchema).default([]),
  secretRequests: z.array(z.object({ id: z.string(), status: z.string(), title: z.string(), createdAt: z.string().optional() })).default([]),
  logs: z.array(DiagLogEntry).default([]),
  /** Truncation and other notes for the reader. */
  notes: z.array(z.string()).default([]),
});
export type ChatDebugSnapshot = z.infer<typeof ChatDebugSnapshotSchema>;

export const ChatDebugInspectResultSchema = z.object({ uri: z.string(), snapshot: ChatDebugSnapshotSchema, markdown: z.string() });
export type ChatDebugInspectResult = z.infer<typeof ChatDebugInspectResultSchema>;

export const ChatDebugPublishResultSchema = z.object({
  uri: z.string(),
  /** Shareable viewer: `<hub>/d/<token>`. */
  hubUrl: z.string(),
  mdUrl: z.string(),
  jsonUrl: z.string(),
  token: z.string(),
  expiresAt: z.string(),
});
export type ChatDebugPublishResult = z.infer<typeof ChatDebugPublishResultSchema>;

/** `POST <hub>/api/debug-snapshots` body. */
export const HubDebugSnapshotUploadSchema = z.object({
  uri: z.string().min(1).max(512),
  title: z.string().max(300).default(""),
  kind: z.enum(["thread", "studio"]),
  snapshot: ChatDebugSnapshotSchema,
  markdown: z.string(),
  /** Requested lifetime; the Hub caps it. */
  ttlMs: z.number().int().positive().optional(),
});
export type HubDebugSnapshotUpload = z.input<typeof HubDebugSnapshotUploadSchema>;

export const HubDebugSnapshotCreatedSchema = z.object({
  token: z.string(),
  url: z.string(),
  mdUrl: z.string(),
  jsonUrl: z.string(),
  expiresAt: z.string(),
});
export type HubDebugSnapshotCreated = z.infer<typeof HubDebugSnapshotCreatedSchema>;

/* ------------------------------ redaction ------------------------------ */

/** Redact a whole snapshot (idempotent; used by helmd before returning and by the Hub before storing). */
export function redactChatDebugSnapshot(snapshot: ChatDebugSnapshot): ChatDebugSnapshot {
  const { target, uri, version, ...rest } = snapshot;
  // Ids in `target` / `uri` are validated identifiers: keep them verbatim so links still resolve.
  const cleaned = redactChatDebugValue(rest) as Omit<ChatDebugSnapshot, "target" | "uri" | "version">;
  return ChatDebugSnapshotSchema.parse({ ...cleaned, version, target, uri });
}

/* ------------------------------ Markdown ------------------------------ */

const MD_FIELD_CHARS = 4_000;

function fmtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  if (m < 60) return `${m}m ${rest}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function asText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function clip(text: string, max = MD_FIELD_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}\n… [${text.length - max} more chars]` : text;
}

/** A fenced block whose fence is longer than any backtick run inside it. */
function fence(text: string, lang = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = "`".repeat(longest + 1);
  return `${f}${lang}\n${text}\n${f}`;
}

const oneLine = (text: string | undefined, max = 300) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function toolCallMarkdown(call: ChatDebugToolCall, live = false): string {
  const bits = [`\`${call.tool}\``, `**${call.status}**`];
  if (call.durationMs !== undefined) bits.push(fmtDuration(call.durationMs));
  else if (call.startedAt && !call.finishedAt) bits.push(`started ${call.startedAt}`);
  const lines = [`- ${live && (call.status === "running" || call.status === "pending") ? "⏳ " : ""}${bits.join(" · ")} (id \`${call.id}\`)`];
  const input = asText(call.input);
  if (input && input !== "{}") lines.push(indent(`Input:\n${fence(clip(input), "json")}`));
  const output = asText(call.output);
  if (output) lines.push(indent(`Output:\n${fence(clip(output))}`));
  if (call.error) lines.push(indent(`Error: ${fence(clip(call.error))}`));
  return lines.join("\n");
}

const indent = (text: string, pad = "  ") => text.split("\n").map((l) => (l ? pad + l : l)).join("\n");

/** Adapt `ChatDebugSnapshot` UI summaries into `ChatUi[]` for `messageParts` / `timeline`. */
export function debugSnapshotUis(snapshot: ChatDebugSnapshot): ChatUi[] {
  const threadId = (snapshot.thread?.id ?? (snapshot.target.kind === "thread" ? snapshot.target.threadId : "thr_00000000000000000000000000")) as ThreadId;
  return (snapshot.uis ?? []).map((u) => ({
    id: u.id as ChatUiId,
    threadId,
    ...(u.runId ? { runId: u.runId as RunId } : {}),
    ...(u.toolCallId ? { toolCallId: u.toolCallId } : {}),
    title: u.title,
    fallback: u.fallback,
    kind: u.kind,
    payload: {},
    createdAt: u.createdAt ?? snapshot.generatedAt,
  }));
}

function debugToolCallToProtocol(c: ChatDebugToolCall): ToolCall {
  return {
    id: c.id,
    tool: c.tool,
    status: (["pending", "running", "succeeded", "failed", "blocked", "stopped"].includes(c.status) ? c.status : "succeeded") as ToolCall["status"],
    input: c.input,
    ...(c.label ? { label: c.label } : {}),
    ...(c.inputLine ? { inputLine: c.inputLine } : {}),
    ...(c.output !== undefined ? { output: c.output } : {}),
    ...(c.error ? { error: c.error } : {}),
    ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
    ...(c.background !== undefined ? { background: c.background } : {}),
    ...(c.startedAt ? { startedAt: c.startedAt } : {}),
    ...(c.finishedAt ? { finishedAt: c.finishedAt } : {}),
  };
}

/** Adapt one `ChatDebugMessage` into a `messageParts` input. */
export function debugMessageToPartsInput(m: ChatDebugMessage) {
  const toolCalls: ToolCall[] = m.toolCalls.map(debugToolCallToProtocol);
  const attachments = (m.attachments ?? []).map((a) => ({
    id: a.id,
    kind: (["image", "file", "screenshot", "link", "snippet"].includes(a.kind) ? a.kind : "file") as "image" | "file" | "screenshot" | "link" | "snippet",
    name: a.name,
    ...(a.mimeType ? { mimeType: a.mimeType } : {}),
    ...(a.sizeBytes !== undefined ? { sizeBytes: a.sizeBytes } : {}),
  }));
  const authorType = (["owner", "team_member", "agent", "system"].includes(m.authorType) ? m.authorType : "system") as "owner" | "team_member" | "agent" | "system";
  return {
    id: m.id as MessageId,
    authorType,
    authorId: m.authorName || m.authorType,
    authorName: m.authorName || m.authorType,
    content: m.content,
    attachments,
    toolCalls,
    ...(m.order?.length ? { order: m.order } : {}),
  };
}

/** Adapt a `ChatDebugLiveRun` into a `messageParts` input so live text, tools, and UIs keep their order. */
export function debugLiveRunToPartsInput(live: ChatDebugLiveRun) {
  return {
    id: `live_${live.run.id}` as MessageId,
    authorType: "agent" as const,
    authorId: "agent",
    authorName: "Helm",
    content: live.text,
    attachments: [],
    toolCalls: live.toolCalls.map(debugToolCallToProtocol),
    ...(live.order?.length ? { order: live.order } : {}),
  };
}

/**
 * A concise Markdown report another coding agent can read top to bottom: what the chat is, how its
 * agent is configured, what is running right now (and the exact tool call or Studio phase it is
 * stuck in), the chronological transcript with tool calls, secret cards, and the
 * matching redacted helmd log lines.
 */
export function formatChatDebugMarkdown(snapshot: ChatDebugSnapshot): string {
  const s = snapshot;
  const out: string[] = [];
  out.push(`# Helm chat debug: ${oneLine(s.title, 160) || (s.target.kind === "thread" ? "Agent thread" : "Studio chat")}`);
  out.push("");
  out.push(`- **Link:** \`${s.uri}\``);
  out.push(`- **Kind:** ${s.target.kind === "thread" ? "Agent thread" : "Studio App Editor chat"}`);
  out.push(`- **Captured:** ${s.generatedAt}`);
  const podTag = (podName?: string, podId?: string) => (podName && podId ? `${oneLine(podName, 80)} (\`${podId}\`)` : podName ? oneLine(podName, 80) : podId ? `\`${podId}\`` : undefined);
  out.push(`- **Helm:** helmd ${s.helm.version} · pod ${podTag(s.helm.podName, s.helm.podId)}${s.helm.platform ? ` · ${s.helm.platform}` : ""}`);
  if (s.thread) {
    out.push(`- **Thread:** \`${s.thread.id}\` (${s.thread.kind}, ${s.thread.status})${s.thread.taskKey ? ` · task ${s.thread.taskKey}` : s.thread.taskId ? ` · task \`${s.thread.taskId}\`` : ""}`);
  }
  if (s.studio) {
    out.push(`- **App:** ${oneLine(s.studio.name, 120)} (\`${s.studio.appId}\`, draft r${s.studio.revision})${s.studio.pageId ? ` · page ${oneLine(s.studio.pageName, 80) || ""} \`${s.studio.pageId}\`` : ""}`);
  }
  if (s.model) {
    const m = s.model;
    const parts = [m.provider, m.model, m.harness && `harness ${m.harness}`, m.effort && `effort ${m.effort}`, m.acpPreset && `preset ${m.acpPreset}`, m.acpCommand && `command \`${m.acpCommand}\``].filter(Boolean);
    out.push(`- **Agent:** ${m.roleName ?? "?"}${m.roleSlug ? ` (@${m.roleSlug})` : ""}${parts.length ? ` · ${parts.join(" · ")}` : ""}`);
  }
  out.push("");

  // What is happening right now.
  out.push("## Status");
  out.push("");
  if (s.activeRun) {
    const a = s.activeRun;
    const runPod = a.run.podName || a.run.podId;
    out.push(`**Run \`${a.run.id}\` is ${a.run.status}** for ${fmtDuration(a.elapsedMs)}${runPod ? ` on ${oneLine(runPod, 80)}` : ""}${a.harness ? ` via ${a.harness}` : ""}${a.session?.pid ? ` (pid ${a.session.pid})` : ""}.`);
    if (a.summary) out.push(`Live summary: ${oneLine(a.summary)}`);
    if (a.lastEventAt) out.push(`Last streamed event: ${a.lastEventAt}`);
    const inflight = a.toolCalls.filter((c) => c.status === "running" || c.status === "pending");
    if (inflight.length) {
      out.push("");
      out.push(`**In-flight tool call${inflight.length > 1 ? "s" : ""}:**`);
      for (const c of inflight) out.push(toolCallMarkdown(c, true));
    }
    if (a.toolCalls.length > inflight.length) {
      out.push("");
      out.push("Tool calls finished earlier in this run:");
      for (const c of a.toolCalls.filter((c) => !inflight.includes(c))) out.push(toolCallMarkdown(c));
    }
    if (a.text.trim()) {
      out.push("");
      out.push("Streamed text so far:");
      out.push(fence(clip(a.text)));
    }
  } else if (s.studio?.live) {
    const l = s.studio.live;
    const end = l.finishedAt ? Date.parse(l.finishedAt) : Date.parse(s.generatedAt);
    const elapsed = end - Date.parse(l.startedAt);
    const inPhase = end - Date.parse(l.phaseStartedAt);
    out.push(l.outcome === "running"
      ? `**Studio request${l.turnId ? ` \`${l.turnId}\`` : ""} is in phase \`${l.phase}\`** for ${fmtDuration(inPhase)} (total ${fmtDuration(elapsed)}).`
      : `**Last Studio request${l.turnId ? ` \`${l.turnId}\`` : ""} ${l.outcome}** in phase \`${l.phase}\` after ${fmtDuration(elapsed)}.`);
    const cfg = [l.provider && `provider ${l.provider}`, l.harness && `harness ${l.harness}`, l.model && `model ${l.model}`].filter(Boolean);
    if (cfg.length) out.push(`Model: ${cfg.join(" · ")}`);
    out.push(`Characters received from the model: ${l.charsReceived}`);
    if (l.rejectedToolUse) out.push(`Rejected tool use: ${oneLine(l.rejectedToolUse)}`);
    if (l.rawError) {
      out.push("Underlying error:");
      out.push(fence(clip(l.rawError)));
    }
    if (l.phases.length) out.push(`Phases: ${l.phases.map((p) => `${p.phase} @ ${p.at.slice(11, 23)}`).join(" → ")}`);
  } else {
    const last = s.runs.at(-1);
    const lastPod = last ? (last.podName || last.podId) : undefined;
    out.push(last ? `Idle. Last run \`${last.id}\` ${last.status}${lastPod ? ` on ${oneLine(lastPod, 80)}` : ""}${last.durationMs !== undefined ? ` after ${fmtDuration(last.durationMs)}` : ""}.` : "Idle. No runs recorded.");
    if (last?.error) out.push(`Error: ${fence(clip(last.error))}`);
  }
  out.push("");

  if (s.runs.length) {
    out.push("## Recent runs");
    out.push("");
    out.push("| Run | Pod | Status | Started | Duration | Tokens in/out | Cost | Summary / error |");
    out.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const r of s.runs) {
      const pod = oneLine(r.podName || r.podId || "", 60).replace(/\|/g, "\\|");
      const note = oneLine(r.error ? `⚠ ${r.error}` : r.summary, 160).replace(/\|/g, "\\|");
      out.push(`| \`${r.id}\` | ${pod} | ${r.status} | ${r.startedAt ?? ""} | ${fmtDuration(r.durationMs)} | ${r.inputTokens ?? 0}/${r.outputTokens ?? 0}${r.cachedTokens ? ` (${r.cachedTokens} cached)` : ""} | ${r.costUsd !== undefined ? `$${r.costUsd.toFixed(4)}` : ""} | ${note} |`);
    }
    out.push("");
  }

  if (s.secretRequests.length) {
    out.push("## Secret requests");
    out.push("");
    for (const r of s.secretRequests) out.push(`- Secret card \`${r.id}\` **${r.status}**: ${oneLine(r.title)}`);
    out.push("");
  }

  out.push(`## Transcript (${s.messages.length} message${s.messages.length === 1 ? "" : "s"}, oldest first)`);
  out.push("");
  if (!s.messages.length) out.push("_No messages._");
  const uis = debugSnapshotUis(s);
  for (const m of s.messages) {
    const msgPod = m.podName ? oneLine(m.podName, 80) : m.podId ? `\`${m.podId}\`` : undefined;
    const head = [`### ${m.authorName || m.authorType} (${m.authorType})`, m.at, msgPod && `pod ${msgPod}`, `\`${m.id}\``, m.runId && `run \`${m.runId}\``, m.status && `**${m.status}**`].filter(Boolean);
    out.push(head.join(" · "));
    out.push("");
    const debugById = new Map(m.toolCalls.map((c) => [c.id, c]));
    const parts = messageParts(debugMessageToPartsInput(m), { uis });
    let pendingTools: ChatDebugToolCall[] = [];
    const flushTools = () => {
      if (!pendingTools.length) return;
      out.push(`Tool calls (${pendingTools.length}):`);
      for (const c of pendingTools) out.push(toolCallMarkdown(c));
      out.push("");
      pendingTools = [];
    };
    for (const part of parts) {
      if (part.kind === "tool") {
        const orig = debugById.get(part.call.id);
        if (orig) pendingTools.push(orig);
        continue;
      }
      flushTools();
      if (part.kind === "text") {
        if (part.markdown.trim()) out.push(clip(part.markdown), "");
      } else if (part.kind === "ui") {
        out.push(`> **View: ${oneLine(part.ui.title, 160)}** (\`${part.ui.id}\`, ${part.ui.kind})`, "", clip(part.ui.fallback), "");
      } else if (part.kind === "attachment") {
        const meta = [part.attachment.mimeType, part.attachment.sizeBytes !== undefined ? `${part.attachment.sizeBytes} B` : ""].filter(Boolean).join(", ");
        out.push(`- Attachment: **${oneLine(part.attachment.name, 160)}**${meta ? ` (${meta})` : ""}`, "");
      } else if (part.kind === "context") {
        out.push(`_Context (${part.source}): ${oneLine(part.label, 160)}${part.url ? ` — ${oneLine(part.url, 200)}` : ""}_`, "");
      } else if (part.kind === "citation") {
        const quote = part.quote.split(/\r?\n/).map((l) => `> ${l}`).join("\n");
        out.push(part.comment ? `${quote}\n${clip(part.comment, 1000)}` : quote, "");
      } else if (part.kind === "event") {
        out.push(`_${oneLine(part.summary, 240)}_`, "");
      }
    }
    flushTools();
    if (m.error) out.push(`Error: ${oneLine(m.error, 1000)}`, "");
  }

  out.push(`## helmd log (${s.logs.length} matching line${s.logs.length === 1 ? "" : "s"}, redacted)`);
  out.push("");
  out.push(s.logs.length ? fence(s.logs.map(formatDiagEntry).join("\n")) : "_No matching log lines in the local ring buffer._");
  if (s.notes.length) {
    out.push("", "## Notes", "", ...s.notes.map((n) => `- ${n}`));
  }
  out.push("");
  return out.join("\n");
}
