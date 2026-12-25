import { describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, newId } from "@helm/protocol";
import { seedDecision, testClock } from "./helpers";
import { HelmCore } from "../core";

describe("quiet time", () => {
  test("is stored, and an unknown timezone is rejected", () => {
    const core = new HelmCore();
    expect(core.setQuietTime({ enabled: true, timezone: "Asia/Kolkata", startHour: 22, endHour: 8 }).timezone).toBe("Asia/Kolkata");
    expect(core.getQuietTime()).toMatchObject({ enabled: true, startHour: 22, endHour: 8 });
    expect(() => core.setQuietTime({ enabled: true, timezone: "invalid/timezone" })).toThrow("valid timezone");
    core.close();
  });
});

describe("decisions from older pods", () => {
  test("list pending first with urgent ones on top, then resolve once and record it on the task", () => {
    const t = testClock();
    const core = new HelmCore({ clock: t.clock });
    const roleId = newId("agent");
    const task = core.createTask({ title: "Ship it" });
    const ask = (summary: string, urgent = false) => (t.advance(1_000), seedDecision(core, { roleId, summary, urgent, taskId: task.id }));
    const [first, second, urgent] = [ask("first"), ask("second"), ask("urgent", true)];

    expect(core.listDecisions().items.map((d) => d.id)).toEqual([urgent.id, first.id, second.id]);
    core.resolveDecision(first.id, { kind: "approve_once" });
    expect(() => core.resolveDecision(first.id, { kind: "deny" })).toThrow("already approved_once");
    expect(core.listDecisions({ status: ["pending"] }).items.map((d) => d.id)).toEqual([urgent.id, second.id]);
    expect(core.getTask(task.id).breadcrumbs.filter((b) => b.kind === "decision_resolved")).toHaveLength(1);
    core.close();
  });

  test("an expired decision cannot be approved", () => {
    const t = testClock("2026-12-07T12:00:00.000Z");
    const core = new HelmCore({ clock: t.clock });
    const decision = seedDecision(core, { roleId: newId("agent"), summary: "Expiring", expiresAt: "2026-12-07T13:00:00.000Z" });
    t.set("2026-12-07T14:00:00.000Z");
    expect(() => core.resolveDecision(decision.id, { kind: "approve_once" })).toThrow("expired");
    core.close();
  });

  test("approving with an allowance stores one that defaults to the decision's role and tool", () => {
    const core = new HelmCore();
    const roleId = DEFAULT_MAIN_AGENT_ID;
    const decision = seedDecision(core, { roleId, actionTool: "slack.post_message", summary: "Reply" });
    const { allowance } = core.resolveDecision(decision.id, { kind: "approve_allowance", allowance: { maxUsesPerDay: 2 } });
    expect(allowance).toMatchObject({ roleId, toolPattern: "slack.post_message", targetPattern: "**", maxUsesPerDay: 2, usesToday: 0 });
    expect(core.decisions.getDecision(decision.id)?.status).toBe("approved_allowance");
    core.close();
  });
});
