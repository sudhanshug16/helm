import { z } from "zod";
import { Attachment, AuthorType, JsonObject, Timestamp, ToolCall } from "./common";
import { EventSource } from "./events";
import { AgentId, BreadcrumbId, ConnectorId, EventId, MessageId, ProjectId, TaskId, TaskKey, ThreadId } from "./ids";

export const TaskStatus = z.enum(["backlog", "working", "needs_decision", "parked", "ready", "shipped", "archived", "blocked", "in_review"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const TaskDomain = z.enum(["engineering", "ops", "hybrid"]);
export type TaskDomain = z.infer<typeof TaskDomain>;

export const TaskPriority = z.enum(["urgent", "high", "normal", "low"]);
export type TaskPriority = z.infer<typeof TaskPriority>;

/**
 * Allowed status transitions. `archived` is terminal except for explicit
 * restore to `backlog`. Core enforces this; UIs use it to grey out actions.
 */
export const TASK_STATUS_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  backlog: ["working", "needs_decision", "blocked", "in_review", "shipped", "parked", "archived"],
  working: ["needs_decision", "blocked", "in_review", "parked", "ready", "shipped", "backlog", "archived"],
  needs_decision: ["working", "in_review", "ready", "shipped", "parked", "archived"],
  parked: ["backlog", "working", "needs_decision", "shipped", "archived"],
  ready: ["working", "needs_decision", "shipped", "parked", "archived"],
  shipped: ["working", "archived"],
  archived: ["backlog"],
  blocked: ["working", "backlog", "needs_decision", "in_review", "shipped", "parked", "archived"],
  in_review: ["working", "needs_decision", "backlog", "blocked", "ready", "shipped", "parked", "archived"],
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return from === to || TASK_STATUS_TRANSITIONS[from].includes(to);
}

export const CiStatus = z.enum(["none", "pending", "running", "passed", "failed", "cancelled"]);
export type CiStatus = z.infer<typeof CiStatus>;

export const DeployStatus = z.enum(["none", "pending", "deploying", "deployed", "failed", "rolled_back"]);
export type DeployStatus = z.infer<typeof DeployStatus>;

export const TaskPRInfo = z.object({
  /** `owner/name` */
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  number: z.number().int().positive(),
  url: z.url(),
  headSha: z.string().min(7).optional(),
  ciStatus: CiStatus.default("none"),
  /** Head SHA last reviewed by the automated code reviewer. */
  codexReviewSha: z.string().optional(),
  /** Whether the latest automated review on `codexReviewSha` had no blocking findings. */
  codexClean: z.boolean().default(false),
  hasUxChanges: z.boolean().default(false),
  screenshotsAttached: z.boolean().default(false),
  deployStatus: DeployStatus.default("none"),
});
export type TaskPRInfo = z.infer<typeof TaskPRInfo>;

/** True when the PR is mergeable by Helm's bar: green CI, clean review on head, UX evidence if needed. */
export function isPRReadyToShip(pr: TaskPRInfo): boolean {
  return (
    pr.ciStatus === "passed" &&
    pr.codexClean &&
    Boolean(pr.headSha && pr.headSha !== "unknown" && pr.codexReviewSha === pr.headSha) &&
    (!pr.hasUxChanges || pr.screenshotsAttached)
  );
}

export const BreadcrumbKind = z.enum([
  "task_created",
  "status_changed",
  "priority_changed",
  "assigned",
  "comment",
  "agent_run_started",
  "agent_run_finished",
  "decision_requested",
  "decision_resolved",
  "pr_opened",
  "pr_updated",
  "ci_status_changed",
  "review_completed",
  "deploy_status_changed",
  "memory_updated",
  "event_linked",
  "note",
]);
export type BreadcrumbKind = z.infer<typeof BreadcrumbKind>;

/** Deterministic, append-only timeline entry on a task. */
export const Breadcrumb = z.object({
  id: BreadcrumbId,
  taskId: TaskId,
  kind: BreadcrumbKind,
  label: z.string().min(1),
  /** Agent role id, owner/team member id, or `"system"`. */
  actorId: z.string().min(1),
  payload: JsonObject.default({}),
  createdAt: Timestamp,
});
export type Breadcrumb = z.infer<typeof Breadcrumb>;

export const TaskOrigin = z.object({
  source: EventSource,
  connectorId: ConnectorId.optional(),
  eventId: EventId.optional(),
  channelOrRepo: z.string().optional(),
  /** Reply target on the origin platform, such as a Slack thread_ts or GitHub issue number. */
  threadRef: z.string().optional(),
  actorId: z.string().optional(),
  actorName: z.string().optional(),
});
export type TaskOrigin = z.infer<typeof TaskOrigin>;

export const Task = z.object({
  id: TaskId,
  origin: TaskOrigin.optional(),
  key: TaskKey,
  title: z.string().min(1).max(300),
  description: z.string().default(""),
  status: TaskStatus,
  /** Legacy lens kept for compatibility; projects replace it in the UI. */
  domain: TaskDomain,
  priority: TaskPriority,
  /** Unset = Global (not in any project). */
  projectId: ProjectId.optional(),
  /** Role currently accountable for driving the task. */
  ownerRoleId: AgentId.optional(),
  assigneeRoleIds: z.array(AgentId).default([]),
  /** Dedicated task thread, created lazily. */
  threadId: ThreadId.optional(),
  parentTaskId: TaskId.optional(),
  labels: z.array(z.string()).default([]),
  pr: TaskPRInfo.optional(),
  dueAt: Timestamp.optional(),
  createdBy: z.string().min(1),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  shippedAt: Timestamp.optional(),
  archivedAt: Timestamp.optional(),
});
export type Task = z.infer<typeof Task>;

export const TaskThreadMessage = z.object({
  id: MessageId,
  taskId: TaskId,
  threadId: ThreadId,
  authorType: AuthorType,
  authorId: z.string().min(1),
  authorName: z.string(),
  content: z.string(),
  attachments: z.array(Attachment).default([]),
  toolCalls: z.array(ToolCall).default([]),
  createdAt: Timestamp,
});
export type TaskThreadMessage = z.infer<typeof TaskThreadMessage>;

export const TaskCreateInput = z.object({
  origin: TaskOrigin.optional(),
  title: z.string().min(1).max(300),
  description: z.string().optional(),
  domain: TaskDomain.default("engineering"),
  priority: TaskPriority.default("normal"),
  status: TaskStatus.extract(["backlog", "working"]).default("backlog"),
  /** Omit for a Global task. */
  projectId: ProjectId.optional(),
  ownerRoleId: AgentId.optional(),
  assigneeRoleIds: z.array(AgentId).optional(),
  parentTaskId: TaskId.optional(),
  labels: z.array(z.string()).optional(),
  dueAt: Timestamp.optional(),
});
export type TaskCreateInput = z.input<typeof TaskCreateInput>;

export const TaskUpdateInput = z
  .object({
    origin: TaskOrigin.optional(),
    title: z.string().min(1).max(300),
    description: z.string(),
    status: TaskStatus,
    domain: TaskDomain,
    priority: TaskPriority,
    /** `null` moves the task back to Global. */
    projectId: ProjectId.nullable(),
    ownerRoleId: AgentId.nullable(),
    assigneeRoleIds: z.array(AgentId),
    labels: z.array(z.string()),
    pr: TaskPRInfo.nullable(),
    dueAt: Timestamp.nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: "update must change at least one field" });
export type TaskUpdateInput = z.input<typeof TaskUpdateInput>;
