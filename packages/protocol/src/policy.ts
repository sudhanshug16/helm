import { z } from "zod";
import { JsonObject, Timestamp } from "./common";
import { AgentId, AllowanceId, DecisionId, ProjectId, RunId, TaskId, ThreadId } from "./ids";

export const PolicyVerdict = z.enum(["allow", "needs_approval", "deny"]);
export type PolicyVerdict = z.infer<typeof PolicyVerdict>;

export const RiskClass = z.enum([
  "read",
  "low_write",
  "external_comms",
  "code_merge",
  "ux_change",
  "payments_auth_secrets",
  "device_private",
]);
export type RiskClass = z.infer<typeof RiskClass>;

export const RequesterType = z.enum(["owner", "team_member", "agent"]);
export type RequesterType = z.infer<typeof RequesterType>;

/** Stored on every role and read by pods before v0.1.75. This version does not evaluate it. */
export const PolicyRule = z.object({
  id: z.string().min(1),
  description: z.string(),
  /** Glob over tool name, e.g. `github.*`, `slack.post_message`. */
  toolPattern: z.string().min(1),
  /** Optional glob over the action target (repo, channel, URL, ...). */
  targetPattern: z.string().optional(),
  /** Restrict the rule to actions classified with this risk. */
  riskClass: RiskClass.optional(),
  verdict: PolicyVerdict,
});
export type PolicyRule = z.infer<typeof PolicyRule>;

export const PolicyProfile = z.object({
  name: z.string().min(1),
  /** Fallback verdict for each risk class when no rule matches. Must be exhaustive. */
  defaults: z.record(RiskClass, PolicyVerdict),
  rules: z.array(PolicyRule).default([]),
});
export type PolicyProfile = z.infer<typeof PolicyProfile>;

/** Defaults written into new roles for pods before v0.1.75. This version does not evaluate them. */
export const DEFAULT_RISK_VERDICTS: Readonly<Record<RiskClass, PolicyVerdict>> = {
  read: "allow",
  low_write: "allow",
  external_comms: "needs_approval",
  code_merge: "needs_approval",
  ux_change: "needs_approval",
  payments_auth_secrets: "deny",
  device_private: "needs_approval",
};

export const DecisionStatus = z.enum(["pending", "approved_once", "approved_allowance", "denied", "expired"]);
export type DecisionStatus = z.infer<typeof DecisionStatus>;

export const DecisionRequest = z.object({
  id: DecisionId,
  taskId: TaskId.optional(),
  /** Inherited from the linked task when unset; unset = Global. */
  projectId: ProjectId.optional(),
  threadId: ThreadId.optional(),
  runId: RunId.optional(),
  roleId: AgentId,
  requesterType: RequesterType,
  requesterName: z.string(),
  actionTool: z.string().min(1),
  actionTarget: z.string(),
  /** Stable hash of (tool, target, normalized args) — approvals bind to this exact digest. */
  actionDigest: z.string().min(8),
  riskClass: RiskClass,
  summary: z.string().min(1),
  previewPayload: JsonObject.default({}),
  /** Requester flagged this as urgent enough to break through quiet time. */
  urgentBypass: z.boolean().default(false),
  status: DecisionStatus.default("pending"),
  createdAt: Timestamp,
  expiresAt: Timestamp.optional(),
  resolvedAt: Timestamp.optional(),
  resolvedBy: z.string().optional(),
});
export type DecisionRequest = z.infer<typeof DecisionRequest>;

/** Who an allowance applies to. Omitted fields match anything. */
export const RequesterMatch = z.object({
  requesterType: RequesterType.optional(),
  /** Glob over requester id / name (e.g. Slack user id). */
  requesterPattern: z.string().optional(),
});
export type RequesterMatch = z.infer<typeof RequesterMatch>;

export const Allowance = z.object({
  id: AllowanceId,
  grantedBy: z.string().min(1),
  requesterMatch: RequesterMatch.default({}),
  roleId: AgentId.optional(),
  toolPattern: z.string().min(1),
  targetPattern: z.string().default("**"),
  /** Top-level arg name → required exact value or glob string. */
  argConstraints: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  maxUsesPerDay: z.number().int().positive().optional(),
  usesToday: z.number().int().nonnegative().default(0),
  expiresAt: Timestamp.optional(),
  revokedAt: Timestamp.optional(),
  createdAt: Timestamp,
  note: z.string().default(""),
});
export type Allowance = z.infer<typeof Allowance>;

export const DecisionResolution = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approve_once"), note: z.string().optional() }),
  z.object({
    kind: z.literal("approve_allowance"),
    note: z.string().optional(),
    allowance: Allowance.pick({
      requesterMatch: true,
      toolPattern: true,
      targetPattern: true,
      argConstraints: true,
      maxUsesPerDay: true,
      expiresAt: true,
    }).partial(),
  }),
  z.object({ kind: z.literal("deny"), note: z.string().optional() }),
]);
export type DecisionResolution = z.infer<typeof DecisionResolution>;

export const QuietTimeConfig = z
  .object({
    enabled: z.boolean().default(false),
    /** IANA timezone, e.g. `America/New_York`. */
    timezone: z.string().min(1).default("UTC"),
    startHour: z.number().int().min(0).max(23).default(22),
    endHour: z.number().int().min(0).max(23).default(8),
    allowUrgentBypass: z.boolean().default(true),
    /** Event kinds (stream event `type`s or breadcrumb kinds) that never notify during quiet time. */
    mutedEventKinds: z.array(z.string()).default([]),
  })
  .refine((v) => v.startHour !== v.endHour || !v.enabled, {
    message: "startHour and endHour must differ when quiet time is enabled",
  });
export type QuietTimeConfig = z.infer<typeof QuietTimeConfig>;

/** Whether `at` falls within quiet hours. Handles windows that wrap midnight. */
export function isQuietTime(cfg: QuietTimeConfig, at: Date = new Date()): boolean {
  if (!cfg.enabled) return false;
  const hourStr = new Intl.DateTimeFormat("en-US", {
    timeZone: cfg.timezone,
    hour: "numeric",
    hourCycle: "h23",
  }).format(at);
  const hour = Number(hourStr);
  return cfg.startHour < cfg.endHour
    ? hour >= cfg.startHour && hour < cfg.endHour
    : hour >= cfg.startHour || hour < cfg.endHour;
}
