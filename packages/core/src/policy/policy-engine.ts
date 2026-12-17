import {
  allowanceCovers,
  DecisionResolution,
  evaluatePolicy,
  globMatch,
  isPRReadyToShip,
  isQuietTime,
  newId,
  QuietTimeConfig,
  TaskPRInfo,
  type AgentId,
  type AgentRole,
  type Allowance,
  type AllowanceId,
  type DecisionId,
  type DecisionRequest,
  type DecisionStatus,
  type PolicyVerdict,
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
import { canonicalJson, sha256Hex } from "../util/canonical";
import { utcDay, type Clock } from "../util/clock";
import { badRequest, conflict, notFound } from "../util/errors";
import { compact, decodeCursor, opt, pageResult, parseJson, placeholders, toJson } from "../util/rows";

/* -------------------------------------------------------------------------- */
/* PR risk classification                                                     */
/* -------------------------------------------------------------------------- */

export interface PRRiskClassification {
  riskClass: Extract<RiskClass, "payments_auth_secrets" | "ux_change" | "code_merge">;
  reasons: string[];
  /** Files that triggered each class. */
  sensitiveFiles: string[];
  uxFiles: string[];
}

const SENSITIVE_SEGMENT =
  /(^|[/._-])(auth|authn|authz|oauth|oidc|saml|sso|login|logout|session|sessions|passwords?|credentials?|secrets?|tokens?|api[_-]?keys?|keys|crypto|billing|payments?|stripe|checkout|invoices?|subscriptions?|pricing|paypal|braintree|wallet|refunds?|permissions?|rbac|acl)([/._-]|$)/i;
const SENSITIVE_FILE =
  /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|id_rsa.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|secrets?\.(json|ya?ml|toml)|credentials\.(json|ya?ml))$/i;
const MIGRATION = /(^|\/)(migrations?|migrate|db\/schema|schema\.(sql|prisma)|prisma\/schema)([/._-]|$)|\.sql$/i;
const UX_EXT = /\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|styl|html|hbs|ejs|mdx|svg|xib|storyboard)$/i;
const UX_DIR =
  /(^|\/)(components?|screens?|pages|views?|layouts?|ui|styles?|theme|templates|emails?|email-templates|sms|notifications?|copy|i18n|locales?|translations?|public|assets)(\/|$)/i;

/**
 * Classify a pull request by the files it touches.
 * - `payments_auth_secrets`: auth, billing/payments/Stripe, secrets/.env, DB migrations.
 * - `ux_change`: UI components/screens/styles, email/SMS templates and copy.
 * - `code_merge`: everything else (backend/infra code).
 * `prInfo.hasUxChanges` forces at least `ux_change`.
 */
export function classifyPRRisk(files: readonly string[], prInfo?: Partial<TaskPRInfo>): PRRiskClassification {
  const sensitiveFiles: string[] = [];
  const uxFiles: string[] = [];
  const reasons: string[] = [];
  for (const raw of files) {
    const f = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (SENSITIVE_FILE.test(f) || SENSITIVE_SEGMENT.test(f) || MIGRATION.test(f)) sensitiveFiles.push(raw);
    else if (UX_EXT.test(f) || UX_DIR.test(f)) uxFiles.push(raw);
  }
  if (sensitiveFiles.length) {
    reasons.push(`touches auth/payments/secrets/migrations: ${sensitiveFiles.slice(0, 5).join(", ")}`);
    return { riskClass: "payments_auth_secrets", reasons, sensitiveFiles, uxFiles };
  }
  if (uxFiles.length || prInfo?.hasUxChanges) {
    if (uxFiles.length) reasons.push(`user-facing changes: ${uxFiles.slice(0, 5).join(", ")}`);
    if (prInfo?.hasUxChanges) reasons.push("PR is flagged hasUxChanges");
    return { riskClass: "ux_change", reasons, sensitiveFiles, uxFiles };
  }
  reasons.push("backend / non-user-facing code");
  return { riskClass: "code_merge", reasons, sensitiveFiles, uxFiles };
}

/** Best-effort risk class from a tool name when the caller does not supply one. */
export function inferRiskClass(tool: string): RiskClass {
  const t = tool.toLowerCase();
  // This tool opens an owner-controlled form and returns references.
  if (t === "helm.secrets.request") return "read";
  const verb = t.slice(t.lastIndexOf(".") + 1);
  if (/(secret|credential|token|password|payment|charge|refund|billing|transfer|payout)/.test(t) ||
      /(^|[._-])(auth|authn|authz|login|logout|oauth)([._-]|$)/.test(t)) return "payments_auth_secrets";
  if (/merge/.test(verb)) return "code_merge";
  if (/^(read|get|list|search|fetch|view|query|snapshot|describe|show)/.test(verb)) return "read";
  if (/^(send|post|publish|reply|email|sms|tweet|dm|notify|invite|message)/.test(verb)) return "external_comms";
  if (/^(android|device|sms_send|inline_reply)/.test(t)) return "device_private";
  return "low_write";
}

/** Stable digest of an action — approvals bind to this exact (tool, target, args) tuple. */
export function computeActionDigest(tool: string, target: string, args?: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({ tool, target, args: args ?? {} }));
}

/** Why a PR is not ready, mirroring `isPRReadyToShip`. */
export function prReadinessGaps(pr: TaskPRInfo): string[] {
  const gaps: string[] = [];
  if (pr.ciStatus !== "passed") gaps.push(`CI is ${pr.ciStatus}`);
  if (!pr.codexClean) gaps.push("automated review is not clean");
  if (!pr.headSha || pr.headSha === "unknown" || pr.codexReviewSha !== pr.headSha) gaps.push("automated review is not on the current head SHA");
  if (pr.hasUxChanges && !pr.screenshotsAttached) gaps.push("UX change without screenshots");
  return gaps;
}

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
/* Policy engine                                                              */
/* -------------------------------------------------------------------------- */

export interface ToolCallInput {
  roleId: string;
  runId?: string;
  threadId?: string;
  requesterType: RequesterType;
  /** Requester identity matched against allowance `requesterPattern` (e.g. Slack user id). */
  requesterId: string;
  tool: string;
  target?: string;
  args?: Record<string, unknown>;
  /** Explicit risk class; otherwise derived from `files` (PR) or the tool name. */
  riskClass?: RiskClass;
  /** Files changed by the PR this action concerns (merges / PR updates). */
  files?: string[];
  /** PR state; required for merges, which must satisfy `isPRReadyToShip`. */
  pr?: TaskPRInfo;
  /** This action notifies the owner (push / DM): subject to quiet time. */
  notification?: { kind?: string; urgent?: boolean };
  /** Consume an allowance use / one-time approval when it grants the call (default true). */
  consume?: boolean;
}

export interface ToolCallEvaluation {
  verdict: PolicyVerdict;
  riskClass: RiskClass;
  reason: string;
  actionDigest: string;
  matchedRuleId?: string;
  allowanceId?: string;
  /** One-time approval (`approved_once` decision) consumed by this call. */
  decisionId?: string;
  prRisk?: PRRiskClassification;
  /** Held by quiet time: queue it and deliver after quiet hours. */
  deferred?: boolean;
}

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
const MERGE_TOOL = /(^|[._])merge/i;
/** Risk classes that generic (riskClass-less) allow rules cannot unlock. */
export const SENSITIVE_RISK_CLASSES: ReadonlySet<RiskClass> = new Set<RiskClass>(["payments_auth_secrets"]);

export class PolicyEngine {
  constructor(
    private readonly db: HelmDatabase,
    private readonly oplog: OpLogEngine,
    private readonly clock: Clock,
    private readonly getRole: (id: string) => AgentRole | undefined,
  ) {}

  classifyPRRisk(files: readonly string[], prInfo?: Partial<TaskPRInfo>): PRRiskClassification {
    return classifyPRRisk(files, prInfo);
  }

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

  isQuietNow(at: Date = this.clock()): boolean {
    return isQuietTime(this.getQuietTime(), at);
  }

  /** Should an owner notification go out now? Muted kinds never break quiet time; urgent ones may. */
  shouldNotify(input: { kind?: string; urgent?: boolean; at?: Date } = {}): { notify: boolean; reason: string } {
    const cfg = this.getQuietTime();
    const at = input.at ?? this.clock();
    if (!isQuietTime(cfg, at)) return { notify: true, reason: "outside quiet hours" };
    if (input.kind && cfg.mutedEventKinds.includes(input.kind)) {
      return { notify: false, reason: `quiet time: ${input.kind} is muted` };
    }
    if (input.urgent && cfg.allowUrgentBypass) return { notify: true, reason: "urgent bypass during quiet time" };
    return { notify: false, reason: "quiet time: deliver after quiet hours" };
  }

  /* ----------------------------- evaluation ------------------------------ */

  /**
   * The code-enforced gate every agent tool call passes through:
   * role tool allowlist → merge readiness (`isPRReadyToShip`) → role policy
   * (`evaluatePolicy`: first matching rule, else risk default; for
   * `payments_auth_secrets` only risk-specific rules can allow) → one-time
   * approvals / standing allowances (daily budgets consumed atomically) →
   * quiet time for owner notifications. Allowances can upgrade
   * `needs_approval` to `allow`, never override `deny`.
   */
  evaluateToolCall(input: ToolCallInput): ToolCallEvaluation {
    const target = input.target ?? "";
    const actionDigest = computeActionDigest(input.tool, target, input.args);
    const prRisk = input.files ? classifyPRRisk(input.files, input.pr) : undefined;
    const inferred = inferRiskClass(input.tool);
    const riskClass: RiskClass = inferred === "payments_auth_secrets" || prRisk?.riskClass === "payments_auth_secrets"
      ? "payments_auth_secrets" : input.riskClass ?? prRisk?.riskClass ?? inferred;
    const base = compact({ riskClass, actionDigest, prRisk });
    const deny = (reason: string, matchedRuleId?: string): ToolCallEvaluation =>
      compact({ ...base, verdict: "deny" as const, reason, matchedRuleId });

    const role = this.getRole(input.roleId);
    if (!role) return deny(`unknown role ${input.roleId}`);
    if (!role.allowedTools.some((p) => globMatch(p, input.tool))) {
      return deny(`tool ${input.tool} is not in ${role.slug}'s allowed tools`);
    }

    if (MERGE_TOOL.test(input.tool)) {
      if (!input.pr) return deny("merge requires PR info to verify readiness");
      const pr = TaskPRInfo.parse(input.pr);
      if (!isPRReadyToShip(pr)) return deny(`PR not ready to ship: ${prReadinessGaps(pr).join("; ")}`);
    }

    const profile = role.policyProfile;
    const policy = evaluatePolicy(SENSITIVE_RISK_CLASSES.has(riskClass)
      ? { ...profile, rules: profile.rules.filter((rule) => rule.riskClass || rule.verdict === "deny") }
      : profile, { tool: input.tool, target, riskClass });
    if (policy.verdict === "deny") {
      return deny(
        policy.matchedRuleId ? `denied by rule ${policy.matchedRuleId}` : `${riskClass} is denied by default`,
        policy.matchedRuleId,
      );
    }
    const notification = input.notification && this.shouldNotify(input.notification);
    const grantInput = notification?.notify === false ? { ...input, consume: false } : input;
    let result: ToolCallEvaluation;
    if (policy.verdict === "allow") {
      // Honor explicit owner grants (standing allowances or unconsumed one-time approvals)
      // even when the role policy already allows the call, so downstream gates (e.g. a
      // decision model) never re-judge or re-prompt an action the owner explicitly approved.
      const granted = this.tryGrant(grantInput, role, target, actionDigest, base, policy.matchedRuleId);
      result = granted.verdict === "allow"
        ? granted
        : compact({
          ...base,
          verdict: "allow" as const,
          reason: policy.matchedRuleId ? `allowed by rule ${policy.matchedRuleId}` : `${riskClass} is allowed by default`,
          matchedRuleId: policy.matchedRuleId,
        });
    } else {
      result = this.tryGrant(grantInput, role, target, actionDigest, base, policy.matchedRuleId);
    }

    if (result.verdict === "allow" && notification?.notify === false) {
      return { ...result, verdict: "deny", deferred: true, reason: notification.reason };
    }
    return result;
  }

  /** needs_approval path: a matching one-time approval or allowance (budget permitting) grants it. */
  private tryGrant(
    input: ToolCallInput,
    role: AgentRole,
    target: string,
    actionDigest: string,
    base: Pick<ToolCallEvaluation, "riskClass" | "actionDigest" | "prRisk">,
    matchedRuleId: string | undefined,
  ): ToolCallEvaluation {
    const consume = input.consume !== false;
    return this.db.tx(() => {
      const now = this.clock();
      const nowIso = now.toISOString();
      const once = this.db.get<DecisionRow>(
        `SELECT * FROM decisions d WHERE action_digest = ? AND role_id = ? AND requester_type = ?
           AND risk_class = ? AND status = 'approved_once'
           AND (run_id IS NULL OR run_id = ? OR (thread_id IS NOT NULL AND thread_id = ?))
           AND EXISTS (SELECT 1 FROM op_log WHERE entity_id = d.id AND kind = 'upsert' AND pod_id = ?)
           AND consumed_at IS NULL ORDER BY resolved_at LIMIT 1`,
        actionDigest,
        role.id,
        input.requesterType,
        base.riskClass,
        input.runId ?? null,
        input.threadId ?? null,
        this.oplog.podId,
      );
      if (once) {
        if (consume) this.oplog.commit("decisions", once.id, "patch", { consumed_at: nowIso });
        return compact({
          ...base,
          verdict: "allow" as const,
          reason: `approved once by decision ${once.id}`,
          decisionId: once.id,
          matchedRuleId,
        });
      }

      const action = {
        roleId: role.id,
        requesterType: input.requesterType,
        requesterId: input.requesterId,
        tool: input.tool,
        target,
        args: input.args,
        now,
      };
      const today = utcDay(now);
      const rows = this.db.all<AllowanceRow>(
        `${SELECT_WITH_ALLOWANCE_USES} WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           AND (role_id IS NULL OR role_id = ?) ORDER BY created_at, id`,
        today,
        nowIso,
        role.id,
      );
      for (const row of rows) {
        const allowance = allowanceFromRow(row, today);
        if (!allowanceCovers(allowance, action)) continue;
        if (SENSITIVE_RISK_CLASSES.has(base.riskClass) && !this.db.get(
          "SELECT 1 FROM decisions WHERE allowance_id = ? AND risk_class = ? AND status = 'approved_allowance' LIMIT 1",
          row.id, base.riskClass,
        )) continue;
        if (consume) {
          // Each spend has its own identity so concurrent writes add up after sync.
          // The cap is checked against the uses this pod has observed.
          this.oplog.commit("allowance_uses", newId("op"), "append", { allowance_id: row.id, used_day: today });
        }
        return compact({
          ...base,
          verdict: "allow" as const,
          reason: `granted by allowance ${row.id}`,
          allowanceId: row.id,
          matchedRuleId,
        });
      }
      return compact({
        ...base,
        verdict: "needs_approval" as const,
        reason: matchedRuleId ? `rule ${matchedRuleId} requires approval` : `${base.riskClass} requires approval`,
        matchedRuleId,
      });
    });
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

  listAllowances(q: { roleId?: string; includeRevoked?: boolean; limit?: number; cursor?: string } = {}): {
    items: Allowance[];
    nextCursor?: string;
  } {
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.roleId) (where.push("role_id = ?"), params.push(q.roleId));
    if (!q.includeRevoked) where.push("revoked_at IS NULL");
    const today = utcDay(this.clock());
    const rows = this.db.all<AllowanceRow>(
      `${SELECT_WITH_ALLOWANCE_USES} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      today,
      ...params,
      limit + 1,
      offset,
    );
    return pageResult(
      rows.map((r) => allowanceFromRow(r, today)),
      limit,
      offset,
    );
  }

  revokeAllowance(id: string): { allowance: Allowance } {
    return this.db.tx(() => {
      const a = this.getAllowance(id);
      if (!a) throw notFound("allowance", id);
      if (!a.revokedAt) this.oplog.commit("allowances", id, "patch", { revoked_at: this.clock().toISOString() });
      return { allowance: this.getAllowance(id) as Allowance };
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Decision inbox                                                             */
/* -------------------------------------------------------------------------- */

export interface RequestDecisionInput {
  roleId: AgentId;
  requesterType: RequesterType;
  requesterName: string;
  actionTool: string;
  actionTarget?: string;
  args?: Record<string, unknown>;
  riskClass?: RiskClass;
  summary: string;
  previewPayload?: Record<string, unknown>;
  urgentBypass?: boolean;
  taskId?: TaskId;
  /** Explicit project; when omitted the decision inherits its task's project (else Global). */
  projectId?: ProjectId;
  threadId?: ThreadId;
  runId?: RunId;
  expiresAt?: string;
}

export interface NextDecision {
  decision?: DecisionRequest;
  pendingCount: number;
  /** Non-urgent decisions are being held because it is quiet time. */
  heldByQuietTime: boolean;
}

/**
 * The owner's approval inbox. Presents one decision at a time: urgent-bypass
 * requests first, then FIFO. Approvals bind to the exact action digest.
 */
export class DecisionInbox {
  constructor(
    private readonly db: HelmDatabase,
    private readonly oplog: OpLogEngine,
    private readonly clock: Clock,
    private readonly policy: PolicyEngine,
  ) {}

  /** Open a decision (or return the identical pending one). */
  requestDecision(input: RequestDecisionInput): { decision: DecisionRequest; created: boolean } {
    if (!input.summary.trim()) throw badRequest("summary is required");
    const target = input.actionTarget ?? "";
    const digest = computeActionDigest(input.actionTool, target, input.args);
    return this.db.tx(() => {
      const existing = this.db.get<DecisionRow>(
        `SELECT * FROM decisions WHERE action_digest = ? AND role_id = ? AND status = 'pending'
           AND run_id IS ? LIMIT 1`,
        digest,
        input.roleId,
        input.runId ?? null,
      );
      if (existing) return { decision: decisionFromRow(existing), created: false };
      const id = newId("decision");
      const projectId =
        input.projectId ??
        (input.taskId
          ? this.db.get<{ project_id: string | null }>("SELECT project_id FROM tasks WHERE id = ?", input.taskId)?.project_id
          : undefined) ??
        null;
      this.oplog.commit("decisions", id, "upsert", {
        id,
        task_id: input.taskId ?? null,
        project_id: projectId,
        thread_id: input.threadId ?? null,
        run_id: input.runId ?? null,
        role_id: input.roleId,
        requester_type: input.requesterType,
        requester_name: input.requesterName,
        action_tool: input.actionTool,
        action_target: target,
        action_digest: digest,
        risk_class: input.riskClass ?? inferRiskClass(input.actionTool),
        summary: input.summary,
        preview_payload_json: toJson({ ...(input.previewPayload ?? {}), ...(input.args ? { args: input.args } : {}) }),
        urgent_bypass: input.urgentBypass ? 1 : 0,
        status: "pending",
        created_at: this.clock().toISOString(),
        expires_at: input.expiresAt ?? null,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
        allowance_id: null,
        consumed_at: null,
      });
      return { decision: this.getDecision(id) as DecisionRequest, created: true };
    });
  }

  getDecision(id: string): DecisionRequest | undefined {
    const r = this.db.get<DecisionRow>("SELECT * FROM decisions WHERE id = ?", id);
    return r ? decisionFromRow(r) : undefined;
  }

  latestForRun(runId: string): DecisionRequest | undefined {
    const r = this.db.get<DecisionRow>(
      "SELECT * FROM decisions WHERE run_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      runId,
    );
    return r ? decisionFromRow(r) : undefined;
  }

  /** Mark pending decisions past `expiresAt` as expired. Returns how many. */
  expireStale(): number {
    const now = this.clock().toISOString();
    const stale = this.db.all<{ id: string }>(
      "SELECT id FROM decisions WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
      now,
    );
    this.db.tx(() => {
      for (const s of stale) this.oplog.commit("decisions", s.id, "patch", { status: "expired", resolved_at: now });
    });
    return stale.length;
  }

  /**
   * One-at-a-time: the single decision the owner should see next. Urgent
   * (`urgentBypass`) first, then oldest pending. During quiet time only urgent
   * decisions surface (when the config allows urgent bypass).
   */
  getNextOwnerDecision(opts: { respectQuietTime?: boolean } = {}): NextDecision {
    this.expireStale();
    const pendingCount =
      this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM decisions WHERE status = 'pending'")?.n ?? 0;
    const at = this.clock();
    const quiet = opts.respectQuietTime !== false && this.policy.isQuietNow(at);
    let urgentOnly = "";
    if (quiet) {
      const urgent = this.policy.shouldNotify({ kind: "decision.requested", urgent: true, at });
      urgentOnly = urgent.notify ? "AND urgent_bypass = 1" : "AND 0";
    }
    const row = this.db.get<DecisionRow>(
      `SELECT * FROM decisions WHERE status = 'pending' ${urgentOnly}
       ORDER BY urgent_bypass DESC, created_at ASC, id ASC LIMIT 1`,
    );
    return compact({
      decision: row ? decisionFromRow(row) : undefined,
      pendingCount,
      heldByQuietTime: quiet && !row && pendingCount > 0,
    });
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

  revokeAllowance(id: string): { allowance: Allowance } {
    return this.policy.revokeAllowance(id);
  }
}
