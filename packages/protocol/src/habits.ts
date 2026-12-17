import { z } from "zod";
import { Timestamp } from "./common";
import { idSchema, ID_PREFIXES, RunId, ThreadId } from "./ids";

/**
 * User Habits: the owner's plain-English standing preferences ("Always open PRs without merging and
 * include test output", "Ask me in chat before posting to #general on Slack"). Every active habit is
 * added to every Helm agent's system prompt, so agents adapt contextually to how the owner works.
 * Habits are guidance, never a mechanical gate on tool calls.
 *
 * `contextSummary` is the habit text. `actionKey` / `targetPattern` / `stance` are legacy structured
 * fields kept so rows replicate cleanly with older pods; new habits use `actionKey: "context"`.
 */

export const HabitId = idSchema(ID_PREFIXES.habit);
export type HabitId = z.infer<typeof HabitId>;

export const AuthzVerdictId = idSchema(ID_PREFIXES.authzVerdict);
export type AuthzVerdictId = z.infer<typeof AuthzVerdictId>;

/** Legacy: how consequential a tool call was (kept for parsing `authz_verdicts` audit rows). */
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
  /** The plain-English habit text (shown in Settings and injected into agent prompts). */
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

/** Action key of a plain contextual habit (new habits); legacy rows carry dotted keys like `git.force_push`. */
export const CONTEXT_HABIT_ACTION_KEY = "context";

/**
 * Create or update a habit. With `id`, updates that habit in place; without it, a plain contextual
 * habit (`actionKey: "context"`) is always a new row, and a legacy dotted key updates its
 * `(actionKey, targetPattern)` row.
 */
export const HabitUpsertInput = z.object({
  id: HabitId.optional(),
  /** The plain-English habit text. */
  contextSummary: z.string().trim().min(1).max(1000),
  actionKey: HabitActionKey.default(CONTEXT_HABIT_ACTION_KEY),
  targetPattern: HabitTargetPattern.default("*"),
  stance: HabitStance.default("allow"),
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

/** Legacy pod-local audit row (`authz_verdicts`) from the retired authorization judge; read-only. */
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
/* Display                                                                     */
/* -------------------------------------------------------------------------- */

const humanize = (s: string): string => s.replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * The habit as one plain-English line: its `contextSummary`, else a readable sentence built from a
 * legacy `actionKey` / `targetPattern` / `stance` so older structured habits never show blank.
 */
export function habitDisplayText(h: Pick<UserHabit, "contextSummary" | "actionKey" | "targetPattern" | "stance">): string {
  const text = h.contextSummary?.trim();
  if (text) return text;
  const key = h.actionKey && h.actionKey !== CONTEXT_HABIT_ACTION_KEY ? h.actionKey.trim() : "";
  const action = key === "*" ? "any action" : key.endsWith(".*") ? `${humanize(key.slice(0, -2))} actions` : humanize(key);
  if (!action) return "";
  const target = h.targetPattern && h.targetPattern.trim() !== "*" ? ` on ${h.targetPattern.trim()}` : "";
  return h.stance === "always_ask" ? `Always ask me in chat before ${action}${target}.` : `You don't need to ask before ${action}${target}.`;
}
