import { expect, test } from "bun:test";
import { HabitUpsertInput } from "../index";

test("a habit needs plain-English text of at most 1000 characters, and anything else is left out", () => {
  expect(HabitUpsertInput.parse({ contextSummary: "  Ask me before posting to #general " })).toEqual({ contextSummary: "Ask me before posting to #general" });
  expect(HabitUpsertInput.parse({ contextSummary: "Force-push feature branches", actionKey: "git.force_push", stance: "always_ask" })).toEqual({ contextSummary: "Force-push feature branches" });
  expect(HabitUpsertInput.safeParse({ contextSummary: "   " }).success).toBe(false);
  expect(HabitUpsertInput.safeParse({}).success).toBe(false);
  expect(HabitUpsertInput.safeParse({ contextSummary: "x".repeat(1001) }).success).toBe(false);
});
