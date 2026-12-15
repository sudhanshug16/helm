import { describe, expect, test } from "bun:test";
import {
  habitActionMatch,
  habitPromotionAllowed,
  habitSpecificity,
  habitTargetMatch,
  HabitUpsertInput,
  isFinancialAction,
  isProtectedTarget,
  patternCoversProtected,
  DaemonSystemMethods,
  RpcMethods,
  UserHabit,
} from "../index";

describe("habit matching", () => {
  test("anchored globs: feat/* matches feature branches only", () => {
    expect(habitTargetMatch("feat/*", "feat/login")).toBe(true);
    expect(habitTargetMatch("feat/*", "main")).toBe(false);
    expect(habitTargetMatch("feat/*", "release/feat/x")).toBe(false);
    expect(habitTargetMatch("#eng", "#eng")).toBe(true);
    expect(habitTargetMatch("#eng", "#eng-private")).toBe(false);
    expect(habitTargetMatch("*@acme.com", "Bob@Acme.com")).toBe(true);
    expect(habitTargetMatch("*", "anything")).toBe(true);
    expect(habitTargetMatch("", "anything")).toBe(false);
    expect(habitActionMatch("git.*", "git.force_push")).toBe(true);
    expect(habitActionMatch("email.send", "email.send_bulk")).toBe(false);
  });

  test("specificity prefers concrete patterns", () => {
    expect(habitSpecificity({ actionKey: "email.send", targetPattern: "bob@acme.com" })).toBeGreaterThan(habitSpecificity({ actionKey: "email.send", targetPattern: "*@acme.com" }));
    expect(habitSpecificity({ actionKey: "email.send", targetPattern: "*" })).toBeGreaterThan(habitSpecificity({ actionKey: "*", targetPattern: "*" }));
  });

  test("protected targets and financial actions", () => {
    for (const t of ["main", "origin/master", "production", "release/2026.12", "/", "~"]) expect(isProtectedTarget(t)).toBe(true);
    expect(isProtectedTarget("feat/main-menu")).toBe(false);
    expect(patternCoversProtected("*")).toBe(true);
    expect(patternCoversProtected("ma*")).toBe(true);
    expect(patternCoversProtected("feat/*")).toBe(false);
    expect(isFinancialAction("stripe.payment")).toBe(true);
    expect(isFinancialAction("shop.checkout")).toBe(true);
    expect(isFinancialAction("vendor.anything", "payments_auth_secrets")).toBe(true);
    expect(isFinancialAction("slack.post_message")).toBe(false);
  });
});

describe("habitPromotionAllowed (code-enforced thresholds)", () => {
  const base = { actionKey: "slack.post_message", targetPattern: "#eng", explicitRule: false } as const;
  test("high_external: 3 approvals on a narrow pattern", () => {
    expect(habitPromotionAllowed({ ...base, impactTier: "high_external", approvals: 2 }).ok).toBe(false);
    expect(habitPromotionAllowed({ ...base, impactTier: "high_external", approvals: 3 }).ok).toBe(true);
    expect(habitPromotionAllowed({ ...base, targetPattern: "*", impactTier: "high_external", approvals: 30 }).ok).toBe(false);
  });
  test("high_destructive: 5 approvals, never over protected targets", () => {
    const d = { actionKey: "git.force_push", explicitRule: false, impactTier: "high_destructive" } as const;
    expect(habitPromotionAllowed({ ...d, targetPattern: "feat/*", approvals: 4 }).ok).toBe(false);
    expect(habitPromotionAllowed({ ...d, targetPattern: "feat/*", approvals: 5 }).ok).toBe(true);
    expect(habitPromotionAllowed({ ...d, targetPattern: "main", approvals: 50 }).ok).toBe(false);
    expect(habitPromotionAllowed({ ...d, targetPattern: "main", approvals: 0, explicitRule: true }).ok).toBe(false);
    expect(habitPromotionAllowed({ ...d, targetPattern: "feat/*", approvals: 0, explicitRule: true }).ok).toBe(true);
  });
  test("financial: explicit standing rule only; wildcard actions and normal tier never", () => {
    const f = { actionKey: "stripe.payment", targetPattern: "acct_1", impactTier: "high_destructive" } as const;
    expect(habitPromotionAllowed({ ...f, approvals: 100, explicitRule: false }).ok).toBe(false);
    expect(habitPromotionAllowed({ ...f, approvals: 0, explicitRule: true }).ok).toBe(true);
    expect(habitPromotionAllowed({ ...base, actionKey: "slack.*", impactTier: "high_external", approvals: 9, explicitRule: true }).ok).toBe(false);
    expect(habitPromotionAllowed({ ...base, impactTier: "normal", approvals: 9, explicitRule: true }).ok).toBe(false);
  });
});

describe("habit schemas + RPCs", () => {
  test("upsert input normalizes the action key and defaults the target", () => {
    expect(HabitUpsertInput.parse({ actionKey: " Git.Force_Push ", stance: "allow" })).toMatchObject({ actionKey: "git.force_push", targetPattern: "*", contextSummary: "" });
    expect(HabitUpsertInput.safeParse({ actionKey: "bad key", stance: "allow" }).success).toBe(false);
    expect(HabitUpsertInput.safeParse({ actionKey: "x.y", stance: "maybe" }).success).toBe(false);
    expect(UserHabit.shape.stance.options).toEqual(["allow", "always_ask"]);
  });
  test("habits.* and authz.verdicts.list are RPC methods; the old approval-mode methods are gone", () => {
    for (const m of ["habits.list", "habits.upsert", "habits.setStance", "habits.delete", "authz.verdicts.list"]) expect(m in RpcMethods).toBe(true);
    for (const m of ["policy.approval.get", "policy.approval.set", "policy.approval.test"]) {
      expect(m in RpcMethods).toBe(false);
      expect(m in DaemonSystemMethods).toBe(false);
    }
  });
});
