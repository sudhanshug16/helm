import { describe, expect, test } from "bun:test";
import { DaemonSystemMethods, habitDisplayText, HabitUpsertInput, INTERNAL_PURPOSES, RpcMethods, UserHabit } from "../index";

describe("habitDisplayText", () => {
  test("plain-English contextSummary is the habit text", () => {
    expect(habitDisplayText({ contextSummary: "  Always open PRs without merging and include test output ", actionKey: "context", targetPattern: "*", stance: "allow" })).toBe(
      "Always open PRs without merging and include test output",
    );
  });

  test("legacy structured habits without a summary still read as a sentence", () => {
    expect(habitDisplayText({ contextSummary: "", actionKey: "git.force_push", targetPattern: "feat/*", stance: "allow" })).toBe("You don't need to ask before git force push on feat/*.");
    expect(habitDisplayText({ contextSummary: "", actionKey: "slack.*", targetPattern: "*", stance: "always_ask" })).toBe("Always ask me in chat before slack actions.");
    expect(habitDisplayText({ contextSummary: "", actionKey: "context", targetPattern: "*", stance: "allow" })).toBe("");
  });
});

describe("habit schemas + RPCs", () => {
  test("upsert input: required plain-English text, contextual defaults, legacy keys still accepted", () => {
    expect(HabitUpsertInput.parse({ contextSummary: "  Ask me before posting to #general " })).toEqual({
      contextSummary: "Ask me before posting to #general",
      actionKey: "context",
      targetPattern: "*",
      stance: "allow",
    });
    expect(HabitUpsertInput.safeParse({ contextSummary: "   " }).success).toBe(false);
    expect(HabitUpsertInput.safeParse({}).success).toBe(false);
    expect(HabitUpsertInput.safeParse({ contextSummary: "x".repeat(1001) }).success).toBe(false);
    expect(HabitUpsertInput.parse({ contextSummary: "Force-push feature branches", actionKey: " Git.Force_Push ", targetPattern: "feat/*", stance: "always_ask" })).toMatchObject({
      actionKey: "git.force_push",
      targetPattern: "feat/*",
      stance: "always_ask",
    });
    expect(HabitUpsertInput.safeParse({ contextSummary: "x", actionKey: "bad key" }).success).toBe(false);
    expect(UserHabit.shape.stance.options).toEqual(["allow", "always_ask"]);
  });

  test("habits.* RPCs remain; the retired judge / learner purposes and approval-mode methods are gone", () => {
    for (const m of ["habits.list", "habits.upsert", "habits.setStance", "habits.delete", "authz.verdicts.list"]) expect(m in RpcMethods).toBe(true);
    for (const m of ["policy.approval.get", "policy.approval.set", "policy.approval.test"]) {
      expect(m in RpcMethods).toBe(false);
      expect(m in DaemonSystemMethods).toBe(false);
    }
    expect(INTERNAL_PURPOSES as readonly string[]).not.toContain("authz_judge");
    expect(INTERNAL_PURPOSES as readonly string[]).not.toContain("habit_learner");
  });
});
