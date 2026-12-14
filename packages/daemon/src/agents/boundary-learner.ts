import { getLocalMeta, setLocalMeta, type HelmCore, type ProposalMaterialization } from "@helm/core";
import type { BoundaryProposal, DecisionRequest, MessageId } from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";

/** An owner steering message considered by the learner. */
export interface SteeringMessage {
  id: MessageId;
  threadId: string;
  roleId?: string;
  context?: string;
  content: string;
  createdAt: string;
}

/** A candidate boundary extracted from evidence. */
export interface BoundaryCandidate {
  title: string;
  rationale: string;
  proposedRule: string;
  evidenceMessageIds: MessageId[];
  materialize?: ProposalMaterialization;
}

/** Pluggable extractor (deterministic by default; an LLM-backed one can be swapped in). */
export interface BoundaryExtractor {
  extract(input: { messages: SteeringMessage[]; decisions: DecisionRequest[]; core: HelmCore }): Promise<BoundaryCandidate[]> | BoundaryCandidate[];
}

const CURSOR_META = "boundary_learner.cursor";
/** Only durable standing-rule phrasing — never bare "Don't ..." / "Only ..." task replies. */
const STANDING_DIRECTIVE =
  /^(?:please\s+)?(always|never|from now on|going forward|no more|ask me (?:first|before)|check with me before|without asking)\b/i;
const STANDING_ANYWHERE = /\b(always|never|from now on|going forward|without asking|ask me (?:first|before)|check with me before)\b/i;
/** Skip one-off instructions that clearly refer only to the current task/thread/item. */
const TASK_LOCAL = /\b(this task|this thread|this pr|this issue|this message|this one|archive this|close this|about this|like this)\b/i;

const normalizeRule = (s: string): string =>
  s
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/[^a-z0-9<>\s#@:-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const KEYWORD = /\b(always|never|from now on|going forward|without asking|ask me (?:first|before)|check with me before|no more)\b/;

/** Rough similarity key from the directive onward, so "Again: never merge on Fridays!" groups with "Never merge on Fridays." */
const ruleKey = (s: string): string => {
  const n = normalizeRule(s);
  const m = KEYWORD.exec(n);
  return (m ? n.slice(m.index) : n).split(" ").slice(0, 12).join(" ");
};

/** The directive part of a sentence ("Again: never X" → "never X"). */
const directiveOf = (s: string): string => {
  const m = /\b(always|never|from now on|going forward|without asking|ask me|check with me|no more)\b/i.exec(s);
  const out = m && m.index > 0 && m.index < 24 ? s.slice(m.index) : s;
  return out.charAt(0).toUpperCase() + out.slice(1);
};

/**
 * Deterministic extractor:
 * 1. Owner directives ("always…", "never…", "from now on…", "ask me before…")
 *    → `rule` proposals citing the exact message ids (recurring directives are
 *    merged and cite every occurrence).
 * 2. Repeated owner approvals of the same (role, tool, target, requester)
 *    → `allowance` proposals (owner still has to approve the proposal).
 * 3. Repeated denials of the same action → a `policy_rule` deny proposal.
 */
export const deterministicExtractor: BoundaryExtractor = {
  extract({ messages, decisions, core }) {
    const out: BoundaryCandidate[] = [];

    const groups = new Map<string, SteeringMessage[]>();
    for (const m of messages) {
      const sentences = m.content.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
      for (const sentence of sentences) {
        if (sentence.length < 8 || sentence.length > 400) continue;
        if (sentence.endsWith("?")) continue;
        if (TASK_LOCAL.test(sentence)) continue;
        if (!STANDING_DIRECTIVE.test(sentence) && !STANDING_ANYWHERE.test(sentence)) continue;
        const key = ruleKey(sentence);
        const list = groups.get(key) ?? [];
        if (!list.some((x) => x.id === m.id)) list.push({ ...m, content: sentence });
        groups.set(key, list);
      }
    }
    for (const list of groups.values()) {
      const first = list[0] as SteeringMessage;
      const rule = directiveOf(first.content.replace(/\s+/g, " ").replace(/[.!]+$/, ""));
      const where = first.context ? ` in ${first.context}` : "";
      out.push({
        title: `Owner boundary: ${rule.slice(0, 80)}`,
        rationale:
          list.length > 1
            ? `You stated this standing instruction ${list.length} times${where}.`
            : `You stated this standing instruction${where || ` (${first.id})`}.`,
        proposedRule: rule,
        evidenceMessageIds: list.map((m) => m.id),
        materialize: {
          kind: "fact",
          fact: { entity: first.roleId ? `role:${first.roleId}` : "owner", predicate: "boundary", object: rule, factType: "rule", ...(first.roleId ? { scopeRoleId: first.roleId as `agt_${string}` } : {}) },
        },
      });
    }

    const evidenceFor = (d: DecisionRequest): MessageId[] => {
      if (!d.threadId) return [];
      try {
        const msgs = core.listThreadMessages(d.threadId, { limit: 20 }).items;
        const human = msgs.find((m) => (m.authorType === "owner" || m.authorType === "team_member") && m.createdAt <= d.createdAt);
        return human ? [human.id] : [];
      } catch {
        return [];
      }
    };

    const approvals = new Map<string, DecisionRequest[]>();
    const denials = new Map<string, DecisionRequest[]>();
    for (const d of decisions) {
      const key = `${d.roleId}|${d.actionTool}|${d.actionTarget}|${d.requesterType}|${d.requesterName}`;
      if (d.status === "approved_once") approvals.set(key, [...(approvals.get(key) ?? []), d]);
      if (d.status === "denied") denials.set(key, [...(denials.get(key) ?? []), d]);
    }
    for (const list of approvals.values()) {
      if (list.length < 2) continue;
      const d = list[0] as DecisionRequest;
      const role = core.getRole(d.roleId);
      out.push({
        title: `Allow ${role?.slug ?? "agent"} to ${d.actionTool}${d.actionTarget ? ` on ${d.actionTarget}` : ""} for ${d.requesterName}`,
        rationale: `Approved once ${list.length} times (${list.map((x) => x.id).join(", ")}) with identical scope.`,
        proposedRule: `${role?.slug ?? d.roleId} may ${d.actionTool}${d.actionTarget ? ` on ${d.actionTarget}` : ""} when ${d.requesterName} (${d.requesterType}) asks, up to 20 times a day.`,
        evidenceMessageIds: [...new Set(list.flatMap(evidenceFor))],
        materialize: {
          kind: "allowance",
          allowance: {
            roleId: d.roleId,
            toolPattern: d.actionTool,
            targetPattern: d.actionTarget || "**",
            requesterMatch: { requesterType: d.requesterType },
            maxUsesPerDay: 20,
            note: `learned from ${list.map((x) => x.id).join(", ")}`,
          },
        },
      });
    }
    for (const list of denials.values()) {
      if (list.length < 2) continue;
      const d = list[0] as DecisionRequest;
      const role = core.getRole(d.roleId);
      if (!role) continue;
      out.push({
        title: `Stop asking: ${role.slug} ${d.actionTool}${d.actionTarget ? ` on ${d.actionTarget}` : ""}`,
        rationale: `Denied ${list.length} times (${list.map((x) => x.id).join(", ")}).`,
        proposedRule: `${role.slug} must not ${d.actionTool}${d.actionTarget ? ` on ${d.actionTarget}` : ""}.`,
        evidenceMessageIds: [...new Set(list.flatMap(evidenceFor))],
        materialize: {
          kind: "policy_rule",
          roleId: role.id,
          rule: {
            id: `learned-deny-${d.actionDigest.slice(0, 10)}`,
            description: `Learned from repeated denials (${list.length})`,
            toolPattern: d.actionTool,
            ...(d.actionTarget ? { targetPattern: d.actionTarget } : {}),
            verdict: "deny",
          },
        },
      });
    }
    return out;
  },
};

/**
 * Separate, asynchronous boundary & steering learner. Runs after
 * conversations settle (debounced on run completion / decision resolution) or
 * on demand, scans owner messages and decision outcomes since its cursor, and
 * writes **propose-only** `BoundaryProposal`s with exact provenance message
 * ids. Nothing binds until the owner approves the proposal.
 */
export class BoundaryLearner {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<BoundaryProposal[]>;

  constructor(
    private readonly opts: {
      core: HelmCore;
      logger: Logger;
      extractor?: BoundaryExtractor;
      settleMs?: number;
    },
  ) {}

  /** Debounced trigger: learn once activity has been quiet for `settleMs`. */
  schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run().catch(() => undefined), this.opts.settleMs ?? 30_000);
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  /** Process everything since the last cursor. Safe to call concurrently (joins the in-flight pass). */
  run(opts: { since?: string } = {}): Promise<BoundaryProposal[]> {
    if (this.running) return this.running;
    this.running = this.pass(opts).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async pass(opts: { since?: string }): Promise<BoundaryProposal[]> {
    const { core, logger } = this.opts;
    const since = opts.since ?? getLocalMeta({ db: core.db }, CURSOR_META) ?? "1970-01-01T00:00:00.000Z";
    const now = core.clock().toISOString();
    try {
      const messages = core.db
        .all<{ id: string; thread_id: string; content: string; created_at: string; role_id: string | null; context: string | null }>(
          `SELECT m.id AS id, m.thread_id AS thread_id, m.content AS content, m.created_at AS created_at, t.role_id AS role_id,
                  CASE WHEN t.title != '' THEN 'thread "' || t.title || '"' ELSE NULL END AS context
             FROM thread_messages m
             JOIN threads t ON t.id = m.thread_id
            WHERE m.author_type = 'owner' AND m.created_at > ? AND m.copied_from_message_id IS NULL
           UNION ALL
           SELECT tm.id AS id, tm.thread_id AS thread_id, tm.content AS content, tm.created_at AS created_at, NULL AS role_id,
                  CASE WHEN tk.key_num IS NOT NULL THEN 'T-' || tk.key_num || ' (' || substr(tk.title, 1, 60) || ')' ELSE NULL END AS context
             FROM task_messages tm
             LEFT JOIN tasks tk ON tk.id = tm.task_id
            WHERE tm.author_type = 'owner'
              AND tm.created_at > ?
              AND (tm.source_ref IS NULL OR tm.source_ref NOT LIKE 'helm_v1:%')
              AND tm.author_id NOT LIKE 'helm_v1:%'
           ORDER BY created_at LIMIT 2000`,
          since,
          since,
        )
        .map((r) => ({
          id: r.id as MessageId,
          threadId: r.thread_id,
          content: r.content,
          createdAt: r.created_at,
          ...(r.role_id ? { roleId: r.role_id } : {}),
          ...(r.context ? { context: r.context } : {}),
        }));
      // Decisions: include history so recurring approvals across passes are seen, but only act if a new one arrived.
      const recent = core.listDecisions({ status: ["approved_once", "denied"], limit: 500 }).items;
      const decisions = recent.some((d) => (d.resolvedAt ?? "") > since) ? recent : [];
      const candidates = await (this.opts.extractor ?? deterministicExtractor).extract({ messages, decisions, core });

      const existing = core.memory.listBoundaryProposals({ limit: 500 }).items;
      const seen = new Set(existing.map((p) => normalizeRule(p.proposedRule)));
      const created: BoundaryProposal[] = [];
      for (const c of candidates) {
        const key = normalizeRule(c.proposedRule);
        if (seen.has(key)) continue;
        seen.add(key);
        const proposal = core.memory.createBoundaryProposal({
          title: c.title.slice(0, 200),
          rationale: c.rationale,
          proposedRule: c.proposedRule,
          evidenceMessageIds: c.evidenceMessageIds,
          proposedBy: "boundary-learner",
          ...(c.materialize ? { materialize: c.materialize } : {}),
        });
        created.push(proposal);
      }
      setLocalMeta({ db: core.db }, CURSOR_META, now);
      if (created.length) logger.info("boundary proposals created", { count: created.length });
      return created;
    } catch (e) {
      logger.warn("boundary learner failed", { error: errorMessage(e) });
      throw e;
    }
  }
}
