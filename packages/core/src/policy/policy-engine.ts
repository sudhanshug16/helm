import {
  DecisionResolution,
  newId,
  QuietTimeConfig,
  type AgentId,
  type Allowance,
  type AllowanceId,
  type DecisionId,
  type DecisionRequest,
  type DecisionStatus,
  type ProjectId,
  type RequesterMatch,
  type RequesterType,
  type RiskClass,
  type RunId,
  type TaskId,
  type ThreadId,
} from "@helm/protocol";
import type { HelmDatabase, SqlParam } from "../db/database";
import { settingEntityId, type OpLogEngine } from "../oplog/sync";
import { utcDay, type Clock } from "../util/clock";
import { badRequest, conflict, notFound } from "../util/errors";
import { compact, decodeCursor, opt, pageResult, parseJson, placeholders, toJson } from "../util/rows";

/* -------------------------------------------------------------------------- */
/* Rows                                                                       */
/* -------------------------------------------------------------------------- */

interface AllowanceRow {
  id: string;
  granted_by: string;
  requester_match_json: string;
  role_id: string | null;
  tool_pattern: string;
  target_pattern: string;
  arg_constraints_json: string | null;
  max_uses_per_day: number | null;
  uses_today: number;
  uses_day: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  source_decision_id: string | null;
  created_at: string;
  note: string;
  synced_uses?: number;
}

interface DecisionRow {
  id: string;
  task_id: string | null;
  project_id: string | null;
  thread_id: string | null;
  run_id: string | null;
  role_id: string;
  requester_type: string;
  requester_name: string;
  action_tool: string;
  action_target: string;
  action_digest: string;
  risk_class: string;
  summary: string;
  preview_payload_json: string;
  urgent_bypass: number;
  status: string;
  created_at: string;
  expires_at: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_note: string | null;
  allowance_id: string | null;
  consumed_at: string | null;
}

const SELECT_WITH_ALLOWANCE_USES = `SELECT a.*,
  (SELECT COUNT(*) FROM allowance_uses AS u WHERE u.allowance_id = a.id AND u.used_day = ?) AS synced_uses
  FROM allowances AS a`;

function allowanceFromRow(r: AllowanceRow, today: string): Allowance {
  return compact({
    id: r.id as AllowanceId,
    grantedBy: r.granted_by,
    requesterMatch: parseJson<RequesterMatch>(r.requester_match_json, {}),
    roleId: opt(r.role_id) as AgentId | undefined,
    toolPattern: r.tool_pattern,
    targetPattern: r.target_pattern,
    argConstraints: r.arg_constraints_json ? parseJson(r.arg_constraints_json, undefined) : undefined,
    maxUsesPerDay: opt(r.max_uses_per_day),
    // Usage counts reset at UTC midnight.
    usesToday: (r.synced_uses ?? 0) + (r.uses_day === today ? r.uses_today : 0),
    expiresAt: opt(r.expires_at),
    revokedAt: opt(r.revoked_at),
    createdAt: r.created_at,
    note: r.note,
  });
}

export function decisionFromRow(r: DecisionRow): DecisionRequest {
  return compact({
    id: r.id as DecisionId,
    taskId: opt(r.task_id) as TaskId | undefined,
    projectId: opt(r.project_id) as ProjectId | undefined,
    threadId: opt(r.thread_id) as ThreadId | undefined,
    runId: opt(r.run_id) as RunId | undefined,
    roleId: r.role_id as AgentId,
    requesterType: r.requester_type as RequesterType,
    requesterName: r.requester_name,
    actionTool: r.action_tool,
    actionTarget: r.action_target,
    actionDigest: r.action_digest,
    riskClass: r.risk_class as RiskClass,
    summary: r.summary,
    previewPayload: parseJson<Record<string, unknown>>(r.preview_payload_json, {}),
    urgentBypass: r.urgent_bypass === 1,
    status: r.status as DecisionStatus,
    createdAt: r.created_at,
    expiresAt: opt(r.expires_at),
    resolvedAt: opt(r.resolved_at),
    resolvedBy: opt(r.resolved_by),
  });
}

/* -------------------------------------------------------------------------- */
/* Quiet time and allowances                                                  */
/* -------------------------------------------------------------------------- */

export interface CreateAllowanceInput {
  grantedBy: string;
  roleId?: string;
  toolPattern: string;
  targetPattern?: string;
  requesterMatch?: RequesterMatch;
  argConstraints?: Record<string, string | number | boolean>;
  maxUsesPerDay?: number;
  expiresAt?: string;
  note?: string;
  sourceDecisionId?: string;
}

export const QUIET_TIME_SETTING = "quiet_time";

/** Quiet-time settings, plus the allowances created when a decision from an older pod is resolved. */
export class PolicyEngine {
  constructor(
    private readonly db: HelmDatabase,
    private readonly oplog: OpLogEngine,
    private readonly clock: Clock,
  ) {}

  /* ------------------------------ quiet time ------------------------------ */

  getQuietTime(): QuietTimeConfig {
    const row = this.db.get<{ value_json: string }>("SELECT value_json FROM settings WHERE key = ?", QUIET_TIME_SETTING);
    return QuietTimeConfig.parse(parseJson(row?.value_json, {}));
  }

  setQuietTime(config: unknown): QuietTimeConfig {
    const parsed = QuietTimeConfig.parse(config);
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: parsed.timezone });
    } catch {
      throw badRequest("quiet time requires a valid timezone");
    }
    this.oplog.commit("settings", settingEntityId(QUIET_TIME_SETTING), "upsert", {
      key: QUIET_TIME_SETTING,
      value_json: toJson(parsed),
      updated_at: this.clock().toISOString(),
    });
    return parsed;
  }

  /* ------------------------------ allowances ----------------------------- */

  createAllowance(input: CreateAllowanceInput): Allowance {
    if (!input.toolPattern) throw badRequest("toolPattern is required");
    if (input.maxUsesPerDay !== undefined && (!Number.isInteger(input.maxUsesPerDay) || input.maxUsesPerDay < 1)) {
      throw badRequest("maxUsesPerDay must be a positive integer");
    }
    const id = newId("allowance");
    this.oplog.commit("allowances", id, "upsert", {
      id,
      granted_by: input.grantedBy,
      requester_match_json: toJson(input.requesterMatch ?? {}),
      role_id: input.roleId ?? null,
      tool_pattern: input.toolPattern,
      target_pattern: input.targetPattern ?? "**",
      arg_constraints_json: input.argConstraints ? toJson(input.argConstraints) : null,
      max_uses_per_day: input.maxUsesPerDay ?? null,
      uses_today: 0,
      uses_day: null,
      expires_at: input.expiresAt ?? null,
      revoked_at: null,
      source_decision_id: input.sourceDecisionId ?? null,
      created_at: this.clock().toISOString(),
      note: input.note ?? "",
    });
    return this.getAllowance(id) as Allowance;
  }

  getAllowance(id: string): Allowance | undefined {
    const today = utcDay(this.clock());
    const r = this.db.get<AllowanceRow>(`${SELECT_WITH_ALLOWANCE_USES} WHERE id = ?`, today, id);
    return r ? allowanceFromRow(r, today) : undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Decision inbox                                                             */
/* -------------------------------------------------------------------------- */

/** Decisions replicated from pods that still ask for approval (before v0.1.75). This version never opens one. */
export class DecisionInbox {
  constructor(
    private readonly db: HelmDatabase,
    private readonly oplog: OpLogEngine,
    private readonly clock: Clock,
    private readonly policy: PolicyEngine,
  ) {}

  getDecision(id: string): DecisionRequest | undefined {
    const r = this.db.get<DecisionRow>("SELECT * FROM decisions WHERE id = ?", id);
    return r ? decisionFromRow(r) : undefined;
  }

  listDecisions(
    q: { status?: DecisionStatus[]; taskId?: string; projectId?: string | null; limit?: number; cursor?: string } = {},
  ): { items: DecisionRequest[]; nextCursor?: string } {
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.status?.length) (where.push(`status IN (${placeholders(q.status.length)})`), params.push(...q.status));
    if (q.taskId) (where.push("task_id = ?"), params.push(q.taskId));
    if (q.projectId === null) {
      where.push("project_id IS NULL AND (task_id IS NULL OR task_id NOT IN (SELECT id FROM tasks WHERE project_id IS NOT NULL))");
    } else if (q.projectId) {
      where.push("(project_id = ? OR task_id IN (SELECT id FROM tasks WHERE project_id = ?))");
      params.push(q.projectId, q.projectId);
    }
    const rows = this.db.all<DecisionRow>(
      `SELECT * FROM decisions ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY (status = 'pending') DESC, urgent_bypass DESC, created_at ASC, id ASC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    );
    return pageResult(rows.map(decisionFromRow), limit, offset);
  }

  /**
   * `decisions.resolve`. `approve_allowance` atomically creates the standing
   * allowance (defaults: this decision's role, tool, target and requester type).
   */
  resolveDecision(
    id: string,
    resolution: DecisionResolution,
    resolvedBy = "owner",
  ): { decision: DecisionRequest; allowance?: Allowance } {
    const res = DecisionResolution.parse(resolution);
    return this.db.tx(() => {
      const row = this.db.get<DecisionRow>("SELECT * FROM decisions WHERE id = ?", id);
      if (!row) throw notFound("decision", id);
      const now = this.clock().toISOString();
      if (row.status === "pending" && row.expires_at && row.expires_at <= now) {
        this.oplog.commit("decisions", id, "patch", { status: "expired", resolved_at: now });
        throw conflict("decision has expired");
      }
      if (row.status !== "pending") throw conflict(`decision already ${row.status}`);

      let allowance: Allowance | undefined;
      let status: DecisionStatus;
      if (res.kind === "approve_once") status = "approved_once";
      else if (res.kind === "deny") status = "denied";
      else {
        status = "approved_allowance";
        const a = res.allowance;
        allowance = this.policy.createAllowance({
          grantedBy: resolvedBy,
          roleId: row.role_id,
          toolPattern: a.toolPattern ?? row.action_tool,
          targetPattern: a.targetPattern ?? (row.action_target || "**"),
          requesterMatch: a.requesterMatch ?? { requesterType: row.requester_type as RequesterType },
          argConstraints: a.argConstraints,
          maxUsesPerDay: a.maxUsesPerDay,
          expiresAt: a.expiresAt,
          note: res.note ?? `from decision ${row.id}: ${row.summary}`,
          sourceDecisionId: row.id,
        });
      }
      this.oplog.commit("decisions", id, "patch", {
        status,
        resolved_at: now,
        resolved_by: resolvedBy,
        resolution_note: res.note ?? null,
        allowance_id: allowance?.id ?? null,
      });
      return compact({ decision: this.getDecision(id) as DecisionRequest, allowance });
    });
  }
}
