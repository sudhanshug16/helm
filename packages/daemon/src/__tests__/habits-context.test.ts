import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { helmAgentTemplate, type UserHabit } from "@helm/protocol";
import { habitsPromptSection } from "../agents/runtime";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

let t: TestDaemon;

beforeAll(async () => {
  t = await startDaemon();
});

afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

const habit = (over: Partial<UserHabit>): UserHabit => ({
  id: "hab_00000000000000000000000001" as UserHabit["id"],
  actionKey: "context",
  targetPattern: "*",
  contextSummary: "",
  stance: "allow",
  evidenceCount: 0,
  evidenceRefs: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

describe("habitsPromptSection", () => {
  test("formats active habits as plain-English bullets; skips archived / blank ones; empty → undefined", () => {
    expect(habitsPromptSection([])).toBeUndefined();
    expect(
      habitsPromptSection([
        habit({ contextSummary: "Always open PRs without merging\nand include test output" }),
        habit({ contextSummary: "Old one", archivedAt: "2026-02-01T00:00:00.000Z" }),
        habit({ contextSummary: "" }),
        habit({ actionKey: "git.force_push", targetPattern: "main", stance: "always_ask" }),
      ]),
    ).toBe(
      [
        "## Owner Habits & Preferences",
        "Follow these standing preferences from the owner contextually when deciding how to act, communicate, or when to check in first:",
        "- Always open PRs without merging and include test output",
        "- Always ask me in chat before git force push on main.",
      ].join("\n"),
    );
  });
});

describe("habits in agent context", () => {
  test("systemPrompt puts habits in the volatile part; edits and deletes apply on the next call; stable stays put", () => {
    const { core, runtime } = t.daemon;
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const thread = core.ensureRoleMainThread(role.id);
    const before = runtime.systemPrompt(role, thread);
    expect(before.volatile).not.toContain("## Owner Habits & Preferences");
    expect(before.stable).toContain("Follow the owner's Habits & Preferences");
    expect(before.stable).not.toContain("run pauses until the owner decides");

    const h = core.habits.upsert({ contextSummary: "Ask me in chat before posting to #general on Slack" });
    const withHabit = runtime.systemPrompt(role, thread);
    expect(withHabit.stable).toBe(before.stable);
    expect(withHabit.volatile).toContain("## Owner Habits & Preferences\n");
    expect(withHabit.volatile).toContain("- Ask me in chat before posting to #general on Slack");

    core.habits.upsert({ id: h.id, contextSummary: "Never post to #general on Slack" });
    const edited = runtime.systemPrompt(role, thread);
    expect(edited.volatile).toContain("- Never post to #general on Slack");
    expect(edited.volatile).not.toContain("Ask me in chat before posting");

    core.habits.delete(h.id);
    expect(runtime.systemPrompt(role, thread).volatile).not.toContain("## Owner Habits & Preferences");
  });

  test("the direct API run sends habits in its system prompt", async () => {
    const h = t.daemon.core.habits.upsert({ contextSummary: "Sign off messages with -- Helm" });
    try {
      const { runId } = await t.rpc("run.dispatch", { agent: "helm", content: "hello" });
      expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
      const req = t.llm.requests.findLast((r) => r.system.includes("## Helm runtime"));
      expect(req?.system).toContain("- Sign off messages with -- Helm");
    } finally {
      t.daemon.core.habits.delete(h.id);
    }
  });
});

describe("helm_habit_* tools", () => {
  test("an agent can list, save (create + edit) and delete habits; helm.* roles see them", async () => {
    const { core, tools } = t.daemon;
    const role = core.upsertRole({ role: { ...helmAgentTemplate(), slug: "habit-agent" } }).role;
    const names = new Set(tools.forRole(role).map((x) => x.name));
    for (const n of ["helm_habit_list", "helm_habit_save", "helm_habit_delete"]) expect(names.has(n)).toBe(true);
    expect(tools.get("helm_habit_list")).toMatchObject({ policyName: "helm.habit.list", readOnly: true });
    expect(tools.get("helm_habit_save")).toMatchObject({ policyName: "helm.habit.save", readOnly: false });
    expect(tools.get("helm_habit_delete")).toMatchObject({ policyName: "helm.habit.delete", readOnly: false });

    const call = (name: string, args: unknown) => t.rpc("tools.call", { name, arguments: args, asRole: role.id });
    const created = await call("helm_habit_save", { text: "Always include test output in PRs" });
    expect(created).toMatchObject({ status: "ok", output: { created: true, habit: { text: "Always include test output in PRs" } } });
    const second = await call("helm_habit_save", { text: "Check with me before merging" });
    expect(second.output.habit.id).not.toBe(created.output.habit.id);
    const id = created.output.habit.id as string;

    const edited = await call("helm_habit_save", { id, text: "Always include test output and screenshots in PRs" });
    expect(edited).toMatchObject({ status: "ok", output: { created: false, habit: { id, text: "Always include test output and screenshots in PRs" } } });
    expect((await call("helm_habit_list", {})).output.habits).toEqual([
      { id, text: "Always include test output and screenshots in PRs" },
      { id: second.output.habit.id, text: "Check with me before merging" },
    ]);

    expect(await call("helm_habit_delete", { id })).toMatchObject({ status: "ok", output: { ok: true, deleted: { id } } });
    expect((await call("helm_habit_list", {})).output.habits).toHaveLength(1);
    expect((await call("helm_habit_save", { text: "   " })).status).toBe("error");
    expect((await call("helm_habit_delete", { id })).status).toBe("error");
    core.habits.delete(second.output.habit.id);
  });
});
