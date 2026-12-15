import { describe, expect, test } from "bun:test";
import {
  BUILTIN_SKILLS,
  HelmStreamEvent,
  isIdOf,
  parseRpcParams,
  RpcMethods,
  Skill,
  SkillUpsertInput,
  skillIdForSlug,
  skillToolMatch,
  slugifySkillName,
  Thread,
  newId,
} from "../index";

const at = "2026-01-01T00:00:00.000Z";

describe("skills contract", () => {
  test("ids derive from the slug: stable, valid, distinct", () => {
    expect(skillIdForSlug("browser")).toBe(skillIdForSlug("browser"));
    expect(skillIdForSlug("browser")).not.toBe(skillIdForSlug("builder"));
    expect(isIdOf("skill", skillIdForSlug("vendor-payments"))).toBe(true);
    expect(skillIdForSlug("x").startsWith("skl_")).toBe(true);
  });

  test("built-in worker skills: general, builder, browser with effort and browser tool scope", () => {
    expect(BUILTIN_SKILLS.map((s) => s.slug)).toEqual(["general", "builder", "browser"]);
    const browser = BUILTIN_SKILLS.find((s) => s.slug === "browser")!;
    expect(browser).toMatchObject({ defaultEffort: "low", scopeTools: ["helm_browser_*", "skill_read"] });
    expect(BUILTIN_SKILLS.find((s) => s.slug === "builder")?.defaultEffort).toBe("high");
    expect(BUILTIN_SKILLS.find((s) => s.slug === "general")?.defaultEffort).toBe("high");
    for (const b of BUILTIN_SKILLS) {
      expect(Skill.safeParse({ ...b, id: skillIdForSlug(b.slug), builtin: true, createdAt: at, updatedAt: at }).success).toBe(true);
    }
  });

  test("slugs, upsert input and tool globs", () => {
    expect(slugifySkillName("Vendor Payments (S2B)!")).toBe("vendor-payments-s2b");
    expect(slugifySkillName("***")).toBe("skill");
    expect(SkillUpsertInput.safeParse({ slug: "Bad Slug" }).success).toBe(false);
    expect(SkillUpsertInput.safeParse({ slug: "ok", scopeTools: null, defaultEffort: null }).success).toBe(true);
    expect(SkillUpsertInput.safeParse({ slug: "ok", defaultEffort: "max" }).success).toBe(false);
    expect(skillToolMatch("helm_browser_*", "helm_browser_action")).toBe(true);
    expect(skillToolMatch("helm_browser_*", "helm_task_list")).toBe(false);
    expect(skillToolMatch("skill_read", "skill_read")).toBe(true);
    expect(skillToolMatch("skill_?ead", "skill_read")).toBe(true);
  });

  test("skills.* RPCs, skill.updated event and slug-based handoffs", () => {
    for (const m of ["skills.list", "skills.get", "skills.upsert", "skills.archive"] as const) expect(RpcMethods[m]).toBeDefined();
    expect(parseRpcParams("skills.list", undefined)).toEqual({ includeArchived: false });
    expect(parseRpcParams("skills.get", { slug: "browser" })).toEqual({ slug: "browser" });
    expect(parseRpcParams("skills.archive", { id: skillIdForSlug("x") })).toEqual({ id: skillIdForSlug("x"), archived: true });
    const skill = { id: skillIdForSlug("x"), slug: "x", title: "X", description: "", body: "", builtin: false, createdAt: at, updatedAt: at };
    expect(HelmStreamEvent.safeParse({ type: "skill.updated", skill }).success).toBe(true);
    const base = { id: newId("thread"), roleId: newId("agent"), title: "t", kind: "side_chat", createdAt: at, updatedAt: at };
    expect(Thread.safeParse({ ...base, handoff: { originRunId: newId("run"), skill: "vendor-payments", effort: "medium" } }).success).toBe(true);
    expect(Thread.safeParse({ ...base, handoff: { originRunId: newId("run"), skill: "Not A Slug", effort: "medium" } }).success).toBe(false);
  });
});
