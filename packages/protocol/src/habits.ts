import { z } from "zod";
import { Timestamp } from "./common";
import { idSchema, ID_PREFIXES } from "./ids";

/**
 * User Habits: the owner's plain-English standing preferences ("Always open PRs without merging and
 * include test output", "Ask me in chat before posting to #general on Slack"). Every active habit is
 * added to every Helm agent's system prompt, so agents adapt contextually to how the owner works.
 * Habits are guidance, never a mechanical gate on tool calls.
 */

export const HabitId = idSchema(ID_PREFIXES.habit);
export type HabitId = z.infer<typeof HabitId>;

export const UserHabit = z.object({
  id: HabitId,
  /** The plain-English habit text (shown in Settings and injected into agent prompts). */
  contextSummary: z.string().default(""),
  archivedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type UserHabit = z.infer<typeof UserHabit>;

/** Create a habit, or with `id` update that one in place. */
export const HabitUpsertInput = z.object({
  id: HabitId.optional(),
  /** The plain-English habit text. */
  contextSummary: z.string().trim().min(1).max(1000),
});
export type HabitUpsertInput = z.infer<typeof HabitUpsertInput>;
