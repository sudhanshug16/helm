import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_DEFAULT_MODEL, DEFAULT_AGENT_SETTING_KEY, DEFAULT_CATCH_ALL_RULE_ID, DEFAULT_MAIN_AGENT_ID, helmAgentTemplate, type HelmStreamEvent } from "@helm/protocol";
import { HelmCore } from "../core";
import { makeCore, replicatedSnapshot, syncPair } from "./helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dbPath = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-core-default-"));
  dirs.push(dir);
  return join(dir, "helm.db");
};

const record = (core: HelmCore) => {
  const events: HelmStreamEvent[] = [];
  core.subscribe((e) => events.push(e));
  return events;
};
const defaultChanges = (events: HelmStreamEvent[]) =>
  events.flatMap((e) => (e.type === "agent.default_changed" ? [e.defaultRoleId] : []));
const slackDm = (key: string) => ({ dedupeKey: key, source: "slack" as const, connectorId: "conn_slack", actorId: "U1", channelOrRepo: "D1", summary: "hi" });

describe("ensureDefaultMainAgent", () => {
  test("a bare HelmCore still starts with zero roles and rules", () => {
    const core = makeCore({ seedDefaults: false });
    expect(core.listRoles()).toEqual([]);
    expect(core.listRoutingRules().rules).toEqual([]);
    expect(core.getDefaultRoleId()).toBeUndefined();
  });

  test("seeds the canonical Helm agent, its main thread, the default setting and the catch-all rule — once", () => {
    const core = makeCore();
    const events = record(core);
    expect(core.needsDefaultMainAgent()).toBe(true);
    const seeded = core.ensureDefaultMainAgent();
    expect(seeded.created).toBe(true);
    expect(seeded.role).toMatchObject({ id: DEFAULT_MAIN_AGENT_ID, slug: "helm", name: "Helm", kind: "permanent" });
    expect(seeded.rule).toEqual({
      id: DEFAULT_CATCH_ALL_RULE_ID, name: "Default catch-all", enabled: true, source: "all", matchPattern: "**",
      targetRoleId: DEFAULT_MAIN_AGENT_ID, action: "wake_role", priority: -100,
    });
    expect(core.getDefaultRoleId()).toBe(DEFAULT_MAIN_AGENT_ID);
    expect(core.settings.get<string | null>(DEFAULT_AGENT_SETTING_KEY, null)).toBe(DEFAULT_MAIN_AGENT_ID);
    const mains = core.listThreads({}).items.filter((t) => t.kind === "role_main");
    expect(mains.map((t) => t.id)).toEqual(["thr_00000000000000000000000001" as never]);
    expect(core.ensureRoleMainThread(DEFAULT_MAIN_AGENT_ID).id).toBe(mains[0]!.id);
    expect(events.map((e) => e.type)).toEqual(["thread.created", "agent.default_changed"]);
    expect(defaultChanges(events)).toEqual([DEFAULT_MAIN_AGENT_ID]);

    expect(core.ensureDefaultMainAgent()).toEqual({ created: false });
    expect(core.needsDefaultMainAgent()).toBe(false);
    expect(core.listRoles()).toHaveLength(1);
    expect(core.listRoutingRules().rules).toHaveLength(1);
  });

  test("uses the given model config", () => {
    const core = makeCore();
    const { role } = core.ensureDefaultMainAgent({ modelConfig: { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "codex-acp" } });
    expect(role?.modelConfig).toEqual({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "codex-acp" });
    expect(role?.allowedTools).toContain("acp.*");
  });

  test("a deleted catch-all rule stays deleted across restarts", () => {
    const path = dbPath();
    let core = HelmCore.open(path);
    core.ensureDefaultMainAgent();
    core.deleteRoutingRule(DEFAULT_CATCH_ALL_RULE_ID);
    core.close();

    core = HelmCore.open(path);
    expect(core.ensureDefaultMainAgent()).toEqual({ created: false });
    expect(core.listRoutingRules().rules).toEqual([]);
    expect(core.events.ruleEverExisted(DEFAULT_CATCH_ALL_RULE_ID)).toBe(true);
    core.close();
  });
});

describe("mesh convergence", () => {
  test("two pods booting independently converge on one Main agent, one main thread, one catch-all rule", () => {
    const a = makeCore();
    const b = makeCore();
    a.ensureDefaultMainAgent();
    b.ensureDefaultMainAgent({ modelConfig: { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "opencode" } });
    syncPair(a, b);

    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    for (const core of [a, b]) {
      expect(core.listRoles().map((r) => r.id)).toEqual([DEFAULT_MAIN_AGENT_ID]);
      expect(core.listRoutingRules().rules.map((r) => r.id)).toEqual([DEFAULT_CATCH_ALL_RULE_ID]);
      expect(core.listThreads({}).items.filter((t) => t.kind === "role_main")).toHaveLength(1);
      expect(core.getDefaultRoleId()).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(core.ensureDefaultMainAgent()).toEqual({ created: false });
    }
  });

  test("a pod that boots fresh later never undoes Helm's configured model (seeds lose to real edits)", () => {
    const a = makeCore();
    a.ensureDefaultMainAgent();
    a.upsertRole({ id: DEFAULT_MAIN_AGENT_ID, role: { ...helmAgentTemplate(), modelConfig: { provider: "openai", model: "gpt-6" } } });
    a.upsertRoutingRule({ rule: { ...a.events.getRule(DEFAULT_CATCH_ALL_RULE_ID)!, priority: -50 } });

    // B boots fresh (seeding its own Helm + catch-all) and only then joins the mesh.
    const b = makeCore();
    expect(b.ensureDefaultMainAgent().created).toBe(true);
    syncPair(a, b);

    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    for (const core of [a, b]) {
      expect(core.listRoles().map((r) => [r.id, r.modelConfig.model])).toEqual([[DEFAULT_MAIN_AGENT_ID, "gpt-6"]]);
      expect(core.getDefaultRoleId()).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(core.listRoutingRules().rules).toEqual([expect.objectContaining({ id: DEFAULT_CATCH_ALL_RULE_ID, targetRoleId: DEFAULT_MAIN_AGENT_ID, priority: -50 })]);
    }
  });

  test("a deleted catch-all rule stays deleted when a fresh pod joins", () => {
    const a = makeCore();
    a.ensureDefaultMainAgent();
    a.deleteRoutingRule(DEFAULT_CATCH_ALL_RULE_ID);
    const b = makeCore();
    b.ensureDefaultMainAgent();
    syncPair(a, b);
    for (const core of [a, b]) {
      expect(core.listRoutingRules().rules).toEqual([]);
      expect(core.listRoles().map((r) => r.id)).toEqual([DEFAULT_MAIN_AGENT_ID]);
    }
  });
});

describe("routing with the catch-all", () => {
  test("an unmatched Slack DM routes to Helm; a user rule at priority 0 overrides the catch-all", () => {
    const core = makeCore();
    core.ensureDefaultMainAgent();
    const dm = core.ingestEvent(slackDm("d1"));
    expect(dm.event).toMatchObject({ status: "routed", routedRoleId: DEFAULT_MAIN_AGENT_ID });
    expect(dm.rule?.id).toBe(DEFAULT_CATCH_ALL_RULE_ID);

    const { rule } = core.upsertRoutingRule({ rule: { name: "support", source: "slack", matchPattern: "#support:**", targetRoleId: DEFAULT_MAIN_AGENT_ID, action: "ignore" } });
    expect(core.ingestEvent({ ...slackDm("d2"), channelOrRepo: "#support" }).rule?.id).toBe(rule.id);
    expect(core.ingestEvent({ ...slackDm("d3"), channelOrRepo: "#random" }).rule?.id).toBe(DEFAULT_CATCH_ALL_RULE_ID);
    expect(core.ingestEvent({ ...slackDm("d4"), source: "github" }).event.routedRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
  });
});
