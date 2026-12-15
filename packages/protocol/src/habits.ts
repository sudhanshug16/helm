import { z } from "zod";
import { Timestamp } from "./common";
import { idSchema, ID_PREFIXES, RunId, ThreadId } from "./ids";

/**
 * User Habits: narrowly scoped, replicated standing preferences about high-impact actions
 * (`git.force_push` on `feat/*`, `slack.post` to `#eng`). The Authorization Judge consults them
 * before asking the user in chat:
 *
 * - an `allow` habit that matches the action and target lets the call run without asking;
 * - an `always_ask` habit (a veto) always wins over any `allow` and makes the agent ask in chat.
 *
 * Habits are learned only from high-impact authorization outcomes in chat (the Habit Learner) or
 * created by the owner in Settings. Promotion to `allow` is gated in code (`habitPromotionAllowed`),
 * never by a model alone.
 */

export const HabitId = idSchema(ID_PREFIXES.habit);
export type HabitId = z.infer<typeof HabitId>;

export const AuthzVerdictId = idSchema(ID_PREFIXES.authzVerdict);
export type AuthzVerdictId = z.infer<typeof AuthzVerdictId>;

/** How consequential a tool call is: ordinary work, a send that leaves the pod, or a hard-to-undo change. */
export const ImpactTier = z.enum(["normal", "high_external", "high_destructive"]);
export type ImpactTier = z.infer<typeof ImpactTier>;

export const HabitStance = z.enum(["allow", "always_ask"]);
export type HabitStance = z.infer<typeof HabitStance>;

/** Dotted action key, lowercase: `git.force_push`, `email.send`, `slack.post`; `*` allowed as a wildcard. */
export const HabitActionKey = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_*-]+(\.[a-z0-9_*-]+)*$/, "action key: dotted lowercase words, e.g. git.force_push")
  .max(120);

/** Target glob (`feat/*`, `#eng`, `*`): `*` matches any run of characters, `?` one character. */
export const HabitTargetPattern = z.string().trim().min(1).max(300);

export const UserHabit = z.object({
  id: HabitId,
  actionKey: HabitActionKey,
  targetPattern: HabitTargetPattern,
  /** Plain-English description for the UI and the judge. */
  contextSummary: z.string().default(""),
  stance: HabitStance,
  evidenceCount: z.number().int().nonnegative().default(0),
  /** Audit references (authz verdict ids, message ids) that justified the stance. */
  evidenceRefs: z.array(z.string()).default([]),
  lastConfirmedAt: Timestamp.optional(),
  archivedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type UserHabit = z.infer<typeof UserHabit>;

/** Create or update a habit (by `id`, else by `(actionKey, targetPattern)`). */
export const HabitUpsertInput = z.object({
  id: HabitId.optional(),
  actionKey: HabitActionKey,
  targetPattern: HabitTargetPattern.default("*"),
  contextSummary: z.string().trim().max(500).default(""),
  stance: HabitStance,
  evidenceRefs: z.array(z.string().max(200)).max(50).optional(),
});
export type HabitUpsertInput = z.input<typeof HabitUpsertInput>;

export const AuthzVerdictKind = z.enum(["allow", "needs_confirmation", "deny"]);
export type AuthzVerdictKind = z.infer<typeof AuthzVerdictKind>;

/**
 * Why a call got its verdict: an ordinary (`normal`) tool, a matching `allow` habit, an explicit
 * go-ahead in the chat, a judge block (unsafe / not requested), or the user's own refusal / veto.
 */
export const AuthzSource = z.enum(["normal_tier", "habit", "chat_explicit", "judge_block", "owner_veto"]);
export type AuthzSource = z.infer<typeof AuthzSource>;

/** Pod-local audit row (`authz_verdicts`): every high-impact authorization outcome. */
export const AuthzVerdictRecord = z.object({
  id: AuthzVerdictId,
  runId: RunId.optional(),
  threadId: ThreadId.optional(),
  toolName: z.string(),
  actionKey: z.string().default(""),
  target: z.string().default(""),
  impactTier: ImpactTier,
  verdict: AuthzVerdictKind,
  source: AuthzSource,
  reason: z.string().default(""),
  habitId: HabitId.optional(),
  createdAt: Timestamp,
});
export type AuthzVerdictRecord = z.infer<typeof AuthzVerdictRecord>;

/* -------------------------------------------------------------------------- */
/* Matching                                                                    */
/* -------------------------------------------------------------------------- */

const globRe = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");

/** Anchored, case-insensitive glob: `feat/*` matches `feat/login` but never `main`. */
export function habitTargetMatch(pattern: string, target: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p === "*") return true;
  return globRe(p).test(target.trim());
}

/** `git.*` matches `git.force_push`; `email.send` matches only itself. */
export function habitActionMatch(pattern: string, actionKey: string): boolean {
  return globRe(pattern.trim()).test(actionKey.trim());
}

export const habitMatches = (h: Pick<UserHabit, "actionKey" | "targetPattern">, actionKey: string, target: string): boolean =>
  habitActionMatch(h.actionKey, actionKey) && habitTargetMatch(h.targetPattern, target);

/** Specificity rank for picking the most specific matching habit (fewer wildcards, longer literal). */
export function habitSpecificity(h: Pick<UserHabit, "actionKey" | "targetPattern">): number {
  const score = (s: string) => (s === "*" ? 0 : s.replace(/[*?]/g, "").length * 2 - (s.match(/[*?]/g)?.length ?? 0));
  return score(h.actionKey) * 1000 + score(h.targetPattern);
}

/* -------------------------------------------------------------------------- */
/* Safety rules (enforced in code, never only in prompts)                      */
/* -------------------------------------------------------------------------- */

/** Targets that repetition alone never unlocks for destructive actions. */
export const PROTECTED_TARGETS: readonly string[] = ["main", "master", "trunk", "production", "prod", "release", "live", "/", "~"];

const PROTECTED_TARGET_RE = /^(?:(?:origin|upstream)\/)?(main|master|trunk|prod|production|release(?:[/-].*)?|live)$|^\/$|^~\/?$/i;

/** True when `target` itself is protected (`main`, `origin/master`, `production`, `/`, `~`). */
export function isProtectedTarget(target: string): boolean {
  return PROTECTED_TARGET_RE.test(target.trim());
}

/** True when a target pattern would cover any protected target (`*`, `ma*`, `origin/ma*`). */
export function patternCoversProtected(pattern: string): boolean {
  return PROTECTED_TARGETS.some((t) => habitTargetMatch(pattern, t)) || isProtectedTarget(pattern);
}

const FINANCIAL_RE = /(^|[._-])(pay|payment|payments|purchase|buy|checkout|charge|refund|transfer|wire|invoice_pay|spend|billing|subscribe|subscription|order|donate|tip|stripe|paypal|card|bank|crypto|wallet|secret|secrets|credential|credentials|password|token|apikey|api_key)($|[._-])/i;

/** Money-moving or credential actions: repetition never promotes them, only an explicit standing rule. */
export function isFinancialAction(actionKey: string, riskClass?: string): boolean {
  return riskClass === "payments_auth_secrets" || FINANCIAL_RE.test(actionKey);
}

/** Consistent approvals needed before repetition promotes a habit to `allow`. */
export const HABIT_APPROVAL_THRESHOLD: Readonly<Record<Exclude<ImpactTier, "normal">, number>> = {
  high_external: 3,
  high_destructive: 5,
};

export interface HabitPromotionInput {
  impactTier: ImpactTier;
  actionKey: string;
  targetPattern: string;
  /** Consistent chat approvals (no denial since) covered by the candidate pattern. */
  approvals: number;
  /** The user explicitly stated a standing rule ("you don't need to ask before …"). */
  explicitRule: boolean;
  riskClass?: string;
}

/**
 * Whether a candidate `(actionKey, targetPattern)` may become an `allow` habit:
 *
 * - action keys must be concrete (no wildcard) and the pattern non-empty;
 * - destructive habits never cover a protected target (`main`, `production`, `/`), even by explicit rule;
 * - an explicit standing rule promotes immediately (financial included);
 * - financial / credential actions never promote by repetition;
 * - repetition needs a narrow pattern (not `*`) and ≥3 (`high_external`) or ≥5 (`high_destructive`) approvals.
 */
export function habitPromotionAllowed(i: HabitPromotionInput): { ok: boolean; why: string } {
  if (i.impactTier === "normal") return { ok: false, why: "normal-tier actions never need habits" };
  if (/[*?]/.test(i.actionKey) || !i.actionKey.trim()) return { ok: false, why: "allow habits need a concrete action key" };
  if (!i.targetPattern.trim()) return { ok: false, why: "empty target pattern" };
  if (i.impactTier === "high_destructive" && patternCoversProtected(i.targetPattern)) {
    return { ok: false, why: `destructive habits may not cover protected targets (${i.targetPattern})` };
  }
  if (i.explicitRule) return { ok: true, why: "explicit standing rule from the user" };
  if (isFinancialAction(i.actionKey, i.riskClass)) return { ok: false, why: "financial / credential actions only change by an explicit standing rule" };
  if (i.targetPattern.trim() === "*") return { ok: false, why: "repetition never learns an unscoped (*) target" };
  const need = HABIT_APPROVAL_THRESHOLD[i.impactTier];
  if (i.approvals < need) return { ok: false, why: `${i.approvals}/${need} consistent approvals` };
  return { ok: true, why: `${i.approvals} consistent approvals (≥${need})` };
}

/** Structured tool result returned to the agent when a high-impact call needs a plain go-ahead in chat. */
export const NeedsChatConfirmation = z.object({
  status: z.literal("needs_chat_confirmation"),
  tool: z.string(),
  action: z.string(),
  target: z.string(),
  reason: z.string(),
  /** What the agent should do next. */
  instruction: z.string(),
});
export type NeedsChatConfirmation = z.infer<typeof NeedsChatConfirmation>;
