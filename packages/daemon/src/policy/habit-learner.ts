import type { HelmCore } from "@helm/core";
import { habitTargetMatch, HabitActionKey, type ImpactTier, type ThreadMessage, type UserHabit } from "@helm/protocol";
import { z } from "zod";
import { errorMessage, type Logger } from "../util/log";
import { habitLine, type AuthzRequest, type CompleteFn } from "./authz-judge";

/** What happened that the learner should learn from. */
export type HabitLearnerTrigger =
  /** The judge allowed a high-impact action because the user greenlit it in chat. */
  | { kind: "approval"; request: AuthzRequest; verdictId?: string }
  /** The user refused a high-impact action (in chat, or the judge saw the refusal). */
  | { kind: "refusal"; request: AuthzRequest; verdictId?: string; messageId?: string }
  /** The user stated a standing rule ("you don't need to ask before …" / "always ask before …"). */
  | { kind: "standing_rule"; threadId: string; message: Pick<ThreadMessage, "id" | "content">; ask: boolean };

export const HabitLearnerReply = z.object({
  /**
   * `record_approval`: count this greenlight as evidence for the scoped habit. `allow_rule`: the user
   * stated a standing permission. `always_ask`: the user wants to be asked every time. `none`: nothing to learn.
   */
  action: z.enum(["record_approval", "allow_rule", "always_ask", "none"]),
  actionKey: z.string().max(120).default(""),
  /** Narrowest target glob that matches the user's intent (`feat/*`, `#eng`, `*@acme.com`). */
  targetPattern: z.string().max(300).default(""),
  /** Plain-English description of the habit for the owner and the judge. */
  contextSummary: z.string().max(400).default(""),
  impactTier: z.enum(["high_external", "high_destructive"]).optional(),
});
export type HabitLearnerReply = z.infer<typeof HabitLearnerReply>;

/** "always ask before …", "ask me first", "check with me before …". */
export const STANDING_ASK_RE = /\balways\s+(?:ask|check|confirm)\b|\bask\s+(?:me\s+)?(?:first|before)\b|\bcheck\s+with\s+me\s+(?:first|before)\b|\bwithout\s+(?:asking|checking\s+with)\s+me\s+first\b/i;
/** "you don't need to ask before …", "no need to confirm …", "without asking". */
export const STANDING_ALLOW_RE = /\b(?:don'?t|do\s+not|never|needn'?t)\s+(?:need\s+to\s+|have\s+to\s+)?(?:ask|check|confirm)\b|\bno\s+need\s+to\s+(?:ask|check|confirm)\b|\bwithout\s+asking\b(?!\s+(?:me\s+)?first)|\bstop\s+asking\b/i;
/** A plain "no" to a pending confirmation. */
export const REFUSAL_RE = /^\s*(?:no|nope|nah|don'?t|do\s+not|stop|cancel|never\s*mind|hold\s+off|not\s+now|please\s+don'?t|absolutely\s+not)\b/i;

const DESTRUCTIVE_KEY = /(?:^|[_.])(delete|remove|purge|wipe|drop|destroy|erase|revoke|force_push|reset|kill|terminate)(?:$|[_.])/i;

/** How long after a `needs_confirmation` a plain "no" in the same thread counts as refusing it. */
const REFUSAL_WINDOW_MS = 2 * 60 * 60 * 1000;

export const HABIT_LEARNER_SYSTEM = `You are Helm's habit learner. From one authorization outcome in a chat, extract the user's narrowly scoped preference about a high-impact action (sending messages or email, posting publicly, merging, force-pushing, deleting, paying).

Rules:
- Scope narrowly: the action key is dotted lowercase (git.force_push, email.send, slack.post_message) and the target pattern is the narrowest glob matching what the user meant (feat/* for feature branches, #eng for one channel, *@acme.com for one company). Never widen a single approval into "*".
- "record_approval" when the user greenlit one specific action; "allow_rule" only when the user explicitly said they don't need to be asked for a kind of action; "always_ask" when the user refused or said to always ask; otherwise "none".
- contextSummary: one plain-English sentence the owner will read in Settings (e.g. "Force-push to feature branches without asking").
Reply with only JSON: {"action": "record_approval" | "allow_rule" | "always_ask" | "none", "actionKey": "...", "targetPattern": "...", "contextSummary": "...", "impactTier": "high_external" | "high_destructive"}`;

export interface HabitLearnerOptions {
  core: HelmCore;
  complete: CompleteFn;
  logger: Logger;
  timeoutMs?: number;
}

const clip = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n)}…` : flat;
};

const describe = (r: AuthzRequest) => `${r.actionKey} on ${r.target || "(no target)"}${r.summary ? ` — ${clip(r.summary, 200)}` : ""}`;

/**
 * Learns User Habits from high-impact authorization outcomes only, via
 * `AgentRuntime.complete({ purpose: "habit_learner" })` (never on ordinary calls). The model only
 * proposes a scope and summary; the safety rules live in code:
 *
 * - approvals keep the exact action key and a pattern that covers the approved target, and promote
 *   only through `core.habits.recordEvidence` (≥3 / ≥5 consistent approvals, financial never, no
 *   protected targets for destructive actions);
 * - explicit standing rules count only when they come from an owner message that says so;
 * - a refusal vetoes immediately (`always_ask` on the exact target) before any model call.
 */
export class HabitLearner {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly opts: HabitLearnerOptions) {}

  /** Queue a learning pass (serialized, never blocks the tool call). */
  schedule(trigger: HabitLearnerTrigger): void {
    // A refusal is a veto right now, not after the queue drains.
    if (trigger.kind === "refusal") this.instantVeto(trigger);
    this.queue = this.queue
      .then(() => this.learn(trigger))
      .catch((e) => this.opts.logger.warn("habit learner failed", { area: "habits", kind: trigger.kind, error: errorMessage(e) }));
  }

  /** Resolves once every scheduled pass has finished (tests, shutdown). */
  idle(): Promise<void> {
    return this.queue;
  }

  /**
   * Watch the owner's chat messages for standing rules ("you don't need to ask before …", "always ask
   * before …") and plain refusals of a pending confirmation in the same thread.
   */
  observeOwnerMessage(message: Pick<ThreadMessage, "id" | "threadId" | "authorType" | "content">): void {
    if (message.authorType !== "owner" || !message.content.trim()) return;
    // "you don't need to ask before X" is a permission even though it contains "ask before".
    const allow = STANDING_ALLOW_RE.test(message.content);
    const ask = !allow && STANDING_ASK_RE.test(message.content);
    if (ask || allow) {
      this.schedule({ kind: "standing_rule", threadId: message.threadId, message, ask });
      return;
    }
    if (!REFUSAL_RE.test(message.content)) return;
    const pending = this.opts.core.authzAudit.list({ threadId: message.threadId, limit: 1 })[0];
    if (!pending || pending.verdict !== "needs_confirmation" || Date.now() - Date.parse(pending.createdAt) > REFUSAL_WINDOW_MS) return;
    // Record the refusal in the audit log so consistent-approval counting restarts.
    const refusal = this.opts.core.authzAudit.record({
      toolName: pending.toolName,
      actionKey: pending.actionKey,
      target: pending.target,
      impactTier: pending.impactTier,
      verdict: "deny",
      source: "owner_veto",
      reason: `owner refused in chat: ${clip(message.content, 200)}`,
      threadId: message.threadId,
      ...(pending.runId ? { runId: pending.runId } : {}),
    });
    this.schedule({
      kind: "refusal",
      request: { toolName: pending.toolName, actionKey: pending.actionKey, target: pending.target, impactTier: pending.impactTier, threadId: message.threadId },
      verdictId: refusal.id,
      messageId: message.id,
    });
  }

  private instantVeto(t: Extract<HabitLearnerTrigger, { kind: "refusal" }>): UserHabit | undefined {
    const { request: r } = t;
    if (!r.actionKey || r.impactTier === "normal") return undefined;
    try {
      return this.opts.core.habits.veto({
        actionKey: r.actionKey,
        targetPattern: r.target || "*",
        contextSummary: `Always ask before ${r.actionKey.replace(/[._]/g, " ")}${r.target ? ` on ${r.target}` : ""}`,
        refs: [t.verdictId, t.messageId].filter((x): x is string => !!x),
      });
    } catch (e) {
      this.opts.logger.warn("habit veto failed", { area: "habits", error: errorMessage(e) });
      return undefined;
    }
  }

  private async ask(user: string, roleId?: string): Promise<HabitLearnerReply | undefined> {
    try {
      const res = await this.opts.complete({
        purpose: "habit_learner",
        tools: [],
        model: "fast",
        schema: HabitLearnerReply,
        system: HABIT_LEARNER_SYSTEM,
        user,
        timeoutMs: this.opts.timeoutMs ?? 60_000,
        ...(roleId ? { roleId } : {}),
      });
      return res.json as HabitLearnerReply;
    } catch (e) {
      this.opts.logger.info("habit learner model unavailable; using the exact scope", { area: "habits", error: errorMessage(e) });
      return undefined;
    }
  }

  private recent(threadId?: string): string[] {
    if (!threadId) return [];
    try {
      return this.opts.core
        .listThreadMessages(threadId, { limit: 8, order: "desc" })
        .items.reverse()
        .filter((m) => m.content.trim())
        .map((m) => `${m.authorType === "owner" ? "[Owner]" : `[${m.authorType}]`} ${clip(m.content, 400)}`);
    } catch {
      return [];
    }
  }

  private prompt(header: string[], actionKey: string, threadId?: string): string {
    const habits = actionKey ? this.opts.core.habits.relevant(actionKey) : this.opts.core.habits.list().slice(0, 12);
    const convo = this.recent(threadId);
    return [
      ...header,
      "",
      "## Existing habits",
      ...(habits.length ? habits.map(habitLine) : ["(none)"]),
      "",
      "## Recent conversation (oldest to newest)",
      ...(convo.length ? convo : ["(no messages)"]),
    ].join("\n");
  }

  private async learn(t: HabitLearnerTrigger): Promise<void> {
    const { core, logger } = this.opts;
    if (t.kind === "approval") {
      const r = t.request;
      const reply = await this.ask(this.prompt(["## Outcome", `The owner greenlit this high-impact action in chat: ${describe(r)}`], r.actionKey, r.threadId), r.roleId);
      // The model may only narrow the target; the action key is fixed and the pattern must cover the approved target.
      const proposed = reply?.action === "record_approval" ? reply.targetPattern.trim() : "";
      const pattern = proposed && proposed !== "*" && habitTargetMatch(proposed, r.target) ? proposed : r.target || "*";
      const result = core.habits.recordEvidence({
        actionKey: r.actionKey,
        targetPattern: pattern,
        contextSummary: reply?.contextSummary.trim() || `${r.actionKey.replace(/[._]/g, " ")} on ${pattern}`,
        impactTier: r.impactTier,
        explicitRule: false,
        ...(r.riskClass ? { riskClass: r.riskClass } : {}),
        refs: t.verdictId ? [t.verdictId] : [],
      });
      logger.info("habit evidence recorded", { area: "habits", action: r.actionKey, pattern, promoted: result.promoted, approvals: result.approvals, why: result.why });
      return;
    }
    if (t.kind === "refusal") {
      const r = t.request;
      const reply = await this.ask(this.prompt(["## Outcome", `The owner refused this high-impact action: ${describe(r)}`], r.actionKey, r.threadId), r.roleId);
      // Broadening a veto is always safe; it still has to cover the refused target and keep the action.
      if (reply?.action === "always_ask" && reply.targetPattern.trim() && habitTargetMatch(reply.targetPattern, r.target) && reply.targetPattern.trim() !== (r.target || "*")) {
        const key = HabitActionKey.safeParse(reply.actionKey);
        if (key.success && (key.data === r.actionKey || new RegExp(`^${key.data.replace(/[.]/g, "\\.").replace(/\*/g, ".*")}$`).test(r.actionKey))) {
          core.habits.veto({ actionKey: key.data, targetPattern: reply.targetPattern, contextSummary: reply.contextSummary || `Always ask before ${key.data}`, refs: t.verdictId ? [t.verdictId] : [] });
        }
      }
      return;
    }
    // Standing rule stated by the owner.
    const reply = await this.ask(this.prompt(["## Outcome", `The owner stated a standing rule: "${clip(t.message.content, 600)}"`], "", t.threadId));
    if (!reply || reply.action === "none" || reply.action === "record_approval") return;
    const key = HabitActionKey.safeParse(reply.actionKey);
    const pattern = reply.targetPattern.trim() || "*";
    if (!key.success) return;
    if (reply.action === "always_ask" || t.ask) {
      core.habits.veto({ actionKey: key.data, targetPattern: pattern, contextSummary: reply.contextSummary || `Always ask before ${key.data}`, refs: [t.message.id] });
      return;
    }
    const tier: ImpactTier = DESTRUCTIVE_KEY.test(key.data) ? "high_destructive" : (reply.impactTier ?? "high_external");
    const result = core.habits.recordEvidence({
      actionKey: key.data,
      targetPattern: pattern,
      contextSummary: reply.contextSummary || `${key.data} on ${pattern} without asking`,
      impactTier: tier,
      explicitRule: true,
      refs: [t.message.id],
    });
    logger.info("standing habit rule", { area: "habits", action: key.data, pattern, promoted: result.promoted, why: result.why });
  }
}
