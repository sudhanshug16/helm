import { z } from "zod";
import { SkillEffort, SkillSlug } from "./skills";
import { Attachment, AuthorType, JsonObject, Timestamp, ToolCall } from "./common";
import { AcpPreset } from "./acp";
import { AgentId, ProjectId, MessageId, PodId, RunId, TaskId, ThreadId, TriggerId } from "./ids";
import { TaskDomain } from "./work-graph";

/** Direct API providers plus `acp`: a local ACP agent harness (no API key; it brings its own login). */
export const ModelProvider = z.enum(["anthropic", "openai", "gemini", "openrouter", "openai-compatible", "acp"]);
export type ModelProvider = z.infer<typeof ModelProvider>;

/** `none` disables thinking / reasoning entirely (fast, cheap judge calls). */
export const ReasoningEffort = z.enum(["none", "low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

/**
 * Where to find a credential: `env:VAR_NAME` or `secret:<ref>` (OS keychain / vault ref).
 * Raw keys never travel over the protocol.
 */
export const ApiKeyRef = z.string().regex(/^(env|secret):[\w./-]+$/, "use env:VAR or secret:ref, never a raw key");

export const ModelConfig = z
  .object({
    provider: ModelProvider,
    model: z.string().min(1),
    /** Required for `openai-compatible`; optional override elsewhere. */
    baseUrl: z.url().optional(),
    apiKeyEnvOrRef: ApiKeyRef.optional(),
    effort: ReasoningEffort.optional(),
    fast: z.boolean().optional(),
    /** Ignored by providers/models that reject sampling params. */
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().positive().optional(),
    /* ---- `acp` provider (model = "default" keeps the agent's own model) ---- */
    /** Binary or full path to spawn, e.g. `opencode`, `claude-agent-acp`, `/opt/bin/codex-acp`. */
    acpCommand: z.string().min(1).optional(),
    /** Arguments, e.g. `["acp"]` or `["--acp"]`. Defaults to the preset's. */
    acpArgs: z.array(z.string()).optional(),
    /** Working directory for the agent process and its sessions. Defaults to the daemon's cwd. */
    acpCwd: z.string().min(1).optional(),
    acpPreset: AcpPreset.optional(),
  })
  .refine((m) => m.provider !== "openai-compatible" || !!m.baseUrl, {
    message: "openai-compatible provider requires baseUrl",
    path: ["baseUrl"],
  })
  .refine((m) => m.provider !== "acp" || !!m.acpCommand || (!!m.acpPreset && m.acpPreset !== "custom"), {
    message: "acp provider requires acpCommand or a non-custom acpPreset",
    path: ["acpCommand"],
  });
export type ModelConfig = z.infer<typeof ModelConfig>;

/** Deterministic id of the Main agent seeded on a fresh pod (identical on every pod, so the mesh never duplicates it). */
export const DEFAULT_MAIN_AGENT_ID = "agt_00000000000000000000000001" as AgentId;
/** Synced setting holding the default agent's id (`AgentId | null`). */
export const DEFAULT_AGENT_SETTING_KEY = "agents.defaultRoleId";

export const AgentKind = z.enum(["permanent", "ephemeral"]);
export type AgentKind = z.infer<typeof AgentKind>;

export const AgentRole = z.object({
  id: AgentId,
  /** URL/mention-safe handle, e.g. `builder` → `@builder`. */
  slug: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  name: z.string().min(1),
  description: z.string(),
  kind: AgentKind,
  defaultDomain: TaskDomain.default("hybrid"),
  systemInstructions: z.string().min(1),
  modelConfig: ModelConfig,
  podOverrides: z.record(z.string(), z.object({
    acpCwd: z.string().optional(),
    acpCommand: z.string().optional(),
    acpArgs: z.array(z.string()).optional(),
  })).optional(),
  /** Glob patterns over tool names. Empty = no tools. */
  allowedTools: z.array(z.string()).default([]),
  allowedMcpServers: z.array(z.string()).default([]),
  /** What the role row stores for older Helm versions. Phones up to v0.2.6 reject a role without it; nothing evaluates it. */
  policyProfile: JsonObject.optional(),
  /** Archive side chats spawned by this role once their task lands. */
  autoArchiveSideChats: z.boolean().default(true),
  isDefaultPack: z.boolean().default(false),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type AgentRole = z.infer<typeof AgentRole>;

/** Role definition without identity/timestamps — what role packs ship and what `agents.upsert` accepts. */
export const AgentRoleTemplate = AgentRole.omit({ id: true, createdAt: true, updatedAt: true });
export type AgentRoleTemplate = z.infer<typeof AgentRoleTemplate>;

export const AgentRoleUpsertInput = z.object({ id: AgentId.optional(), role: AgentRoleTemplate });
export type AgentRoleUpsertInput = z.infer<typeof AgentRoleUpsertInput>;

/** `system_internal`: hidden per-purpose threads for `AgentRuntime.complete()` (never listed, unread or notified). */
export const ThreadKind = z.enum(["role_main", "side_chat", "task_thread", "system_internal"]);
export type ThreadKind = z.infer<typeof ThreadKind>;

export const ThreadStatus = z.enum(["active", "archived"]);
export type ThreadStatus = z.infer<typeof ThreadStatus>;

/** Mass action over many chats at once (`threads.bulk`). */
export const ThreadBulkAction = z.enum(["mark_read", "archive", "unarchive"]);
export type ThreadBulkAction = z.infer<typeof ThreadBulkAction>;

/** Finished display/notification copy computed by helmd from `chatPreview` (never persisted). */
export const ThreadNotices = z.object({
  shortTitle: z.string(),
  replyReady: z.string(),
  waiting: z.string(),
  handoffFailed: z.string(),
});
export type ThreadNotices = z.infer<typeof ThreadNotices>;

/** One-line redacted preview of a thread's newest message (derived on read, never persisted). */
export const ThreadLastMessage = z.object({
  text: z.string(),
  authorType: AuthorType,
  authorName: z.string().optional(),
});
export type ThreadLastMessage = z.infer<typeof ThreadLastMessage>;

export const Thread = z
  .object({
    id: ThreadId,
    roleId: AgentId,
    taskId: TaskId.optional(),
    projectId: ProjectId.optional(),
    title: z.string(),
    kind: ThreadKind,
    /** Optional redacted list preview for automatically titled chats. Never persisted. */
    firstQuestion: z.string().optional(),
    /** Optional redacted one-line preview of the newest message for lists. Never persisted. */
    lastMessage: ThreadLastMessage.optional(),
    /** Optional finished display & notification texts from helmd (`chatPreview`). Never persisted. */
    notices: ThreadNotices.optional(),
    parentThreadId: ThreadId.optional(),
    /** Only the runtime can mark a background handoff. Ordinary forks remain independent. */
    handoff: z.object({
      originRunId: RunId,
      projectId: ProjectId.optional(),
      /** Skill slug whose body instructs the worker (built-ins: general, builder, browser). */
      skill: SkillSlug,
      effort: SkillEffort,
    }).optional(),
    branchFromMessageId: MessageId.optional(),
    /** The only computer that may run this chat. Without it the owner's order decides (`RunPlacement`). */
    pinnedPodId: PodId.optional(),
    /** The computer that runs this chat while it is there; else the owner's order decides. Never together with `pinnedPodId`. */
    firstPodId: PodId.optional(),
    status: ThreadStatus.default("active"),
    autoArchiveOnTaskLand: z.boolean().default(false),
    unreadCount: z.number().int().nonnegative().default(0),
    lastReadAt: Timestamp.optional(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .refine((t) => t.kind !== "task_thread" || !!t.taskId, {
    message: "task_thread requires taskId",
    path: ["taskId"],
  })
  .refine((t) => !t.branchFromMessageId || !!t.parentThreadId, {
    message: "branchFromMessageId requires parentThreadId",
    path: ["parentThreadId"],
  });
export type Thread = z.infer<typeof Thread>;

/** Where a chat runs. `only`: it waits for that computer. Else that one first, then the owner's order. */
export const RunOn = z.object({ podId: PodId, only: z.boolean() });
export type RunOn = z.infer<typeof RunOn>;
/** Undefined: the owner's order. */
export const runOnOf = ({ pinnedPodId, firstPodId }: Pick<Thread, "pinnedPodId" | "firstPodId">): RunOn | undefined =>
  pinnedPodId ? { podId: pinnedPodId, only: true } : firstPodId && { podId: firstPodId, only: false };

/**
 * How a message sent while the thread's agent is running reaches it: `steer` delivers it as soon as that ends nothing
 * the agent has going (into the live turn, or by interrupting a turn that only writes its reply; else it waits, see
 * `waitsFor` of `threads.send`); `followup` queues a run that starts after the active one finishes, or once that one has
 * answered and only has commands in the background, where its harness can pass those on (Claude Code).
 */
export const MessageDelivery = z.enum(["steer", "followup"]);
export type MessageDelivery = z.infer<typeof MessageDelivery>;

/**
 * Interleaved order of text slices and tool calls within a `ThreadMessage`:
 * `{ text: n }` is the next `n` UTF-16 characters of `content`; `{ tool: id }` is the call with that id in `toolCalls`.
 * Leftover characters are text at the end; unmentioned calls come first (matching older messages without `order`).
 */
export const MessageOrderEntry = z.union([
  z.object({ text: z.number().int().nonnegative() }),
  z.object({ tool: z.string().min(1) }),
]);
export type MessageOrderEntry = z.infer<typeof MessageOrderEntry>;

export const MessageOrder = z.array(MessageOrderEntry);
export type MessageOrder = z.infer<typeof MessageOrder>;

export const MessageVersion = z.object({
  content: z.string(),
  editedAt: Timestamp,
});
export type MessageVersion = z.infer<typeof MessageVersion>;

export const ThreadMessage = z.object({
  id: MessageId,
  threadId: ThreadId,
  authorType: AuthorType,
  authorId: z.string().min(1),
  authorName: z.string(),
  content: z.string(),
  attachments: z.array(Attachment).default([]),
  toolCalls: z.array(ToolCall).default([]),
  /** Interleaved order of `content` and `toolCalls`, as streamed. Absent on messages written before schema v22. */
  order: MessageOrder.optional(),
  /** Run that produced this message, for agent-authored messages. */
  runId: RunId.optional(),
  /** True when this message carries work started by an outside event. */
  fromOutside: z.boolean().optional(),
  /** Pod on which this message originated (owner send or agent reply). */
  podId: PodId.optional(),
  /** When the owner last edited this message (keeps `previousVersions` readable). */
  editedAt: Timestamp.optional(),
  /** Earlier versions of this message before edits, oldest first. */
  previousVersions: z.array(MessageVersion).optional(),
  createdAt: Timestamp,
});
export type ThreadMessage = z.infer<typeof ThreadMessage>;

export const AgentRunStatus = z.enum([
  "queued",
  "running",
  "waiting_input",
  "completed",
  "failed",
  "cancelled",
  /** It never began. With `error` it was missed, which the owner hears of; with `summary` it was called off. */
  "skipped",
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatus>;

export const TERMINAL_RUN_STATUSES: readonly AgentRunStatus[] = ["completed", "failed", "cancelled", "skipped"];
export const isTerminalRunStatus = (s: AgentRunStatus): boolean => TERMINAL_RUN_STATUSES.includes(s);

export const AgentRun = z.object({
  id: RunId,
  agentId: AgentId,
  threadId: ThreadId,
  taskId: TaskId.optional(),
  /** The pod that works on it now, or `NOBODY`. A run can move to another one, or start again on the same one: then `epoch` grows. */
  podId: PodId,
  epoch: z.number().int().positive().default(1),
  /** The agent said that it can only go on on `podId`: it waits for that computer, and nobody else takes it. */
  stays: z.boolean().optional(),
  /** Consecutive restarts or handovers without finishing a step. Resets to 0 when progress is made. */
  stalls: z.number().int().nonnegative().optional(),
  status: AgentRunStatus,
  model: z.string(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedTokens: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().default(0),
  /** What started it. Without `dueAt` and `topic` somebody asked for it ("run now"). */
  triggerId: TriggerId.optional(),
  /** For a trigger that is a time: when it was due. It begins at most `LATE_MS` after that. */
  dueAt: Timestamp.optional(),
  /** For an event: what it was, as in `helm.run.failed`. Also without `triggerId`, in a chat that is linked to the thing. */
  topic: z.string().optional(),
  startedAt: Timestamp.optional(),
  finishedAt: Timestamp.optional(),
  createdAt: Timestamp.optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  /** The messages it is to answer, the one it was queued for first: those left for it, and those that came into it since it began. */
  waiting: z.array(MessageId).optional(),
  /** `${podId}:${harnessKey}` pairs already tried for this turn and unable to start (replicated with handovers so no pair is tried twice). */
  tried: z.array(z.string()).optional(),
});
export type AgentRun = z.infer<typeof AgentRun>;

/** Author of the message that brings the result of a background chat. */
export const HANDOFF_RESULT_AUTHOR_ID = "helm-handoff";

/** Summary of a cancelled run that a new message cut short, as opposed to Stop. */
export const RUN_INTERRUPTED_SUMMARY = "Interrupted by a steering message";

/** Summary of a queued run that was called off because the run before it took its messages up. */
export const RUN_TAKEN_UP_SUMMARY = "The run before it took the message up";

/** The messages of a thread that wait for its queued runs. They stand below the reply of the run that is going. */
export const waitingMessages = (runs: readonly Pick<AgentRun, "threadId" | "status" | "waiting">[], threadId: string): Set<string> =>
  new Set(runs.flatMap((run) => run.threadId === threadId && run.status === "queued" ? run.waiting ?? [] : []));
