import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_DEFAULT_MODEL, DEFAULT_AGENT_SETTING_KEY, DEFAULT_CATCH_ALL_RULE_ID, DEFAULT_MAIN_AGENT_ID, type HelmStreamEvent } from "@helm/protocol";
import { BUILDER_ROLE, SUPPORT_ROLE, DEFAULT_ROLE_PACKS } from "@helm/protocol/role-fixtures";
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
    const mains = core.listThreads({ roleId: DEFAULT_MAIN_AGENT_ID }).items.filter((t) => t.kind === "role_main");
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

  test("never seeds into a pod that already has agents", () => {
    const core = makeCore({ seedRoles: DEFAULT_ROLE_PACKS });
    expect(core.ensureDefaultMainAgent()).toEqual({ created: false });
    expect(core.getRole(DEFAULT_MAIN_AGENT_ID)).toBeUndefined();
    expect(core.listRoutingRules().rules).toEqual([]);
  });

  test("a deleted Main agent stays deleted across restarts, even with zero agents left", () => {
    const path = dbPath();
    let core = HelmCore.open(path);
    core.ensureDefaultMainAgent();
    expect(core.deleteRole(DEFAULT_MAIN_AGENT_ID)).toBe(true);
    expect(core.listRoles()).toEqual([]);
    core.close();

    core = HelmCore.open(path);
    expect(core.needsDefaultMainAgent()).toBe(false);
    expect(core.ensureDefaultMainAgent()).toEqual({ created: false });
    expect(core.listRoles()).toEqual([]);
    core.close();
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
    // Re-targeting the default leaves the (deleted) rule alone.
    expect(core.setDefaultAgent(DEFAULT_MAIN_AGENT_ID)).toEqual({ defaultRoleId: DEFAULT_MAIN_AGENT_ID });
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

  test("a pod that boots fresh later never undoes the mesh's choices (seeds lose to real edits)", () => {
    const a = makeCore();
    a.ensureDefaultMainAgent();
    const { role: builder } = a.upsertRole({ role: BUILDER_ROLE });
    a.setDefaultAgent(builder.id);
    expect(a.deleteRole(DEFAULT_MAIN_AGENT_ID)).toBe(true);
    a.upsertRoutingRule({ rule: { ...a.events.getRule(DEFAULT_CATCH_ALL_RULE_ID)!, priority: -50 } });

    // B boots fresh (seeding its own Main + catch-all) and only then joins the mesh.
    const b = makeCore();
    expect(b.ensureDefaultMainAgent().created).toBe(true);
    syncPair(a, b);

    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    for (const core of [a, b]) {
      expect(core.listRoles().map((r) => r.id)).toEqual([builder.id]);
      expect(core.getDefaultRoleId()).toBe(builder.id);
      expect(core.listRoutingRules().rules).toEqual([expect.objectContaining({ id: DEFAULT_CATCH_ALL_RULE_ID, targetRoleId: builder.id, priority: -50 })]);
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

  test("a default change on one pod streams agent.default_changed on the other", () => {
    const a = makeCore();
    const b = makeCore();
    a.ensureDefaultMainAgent();
    syncPair(a, b);
    const { role } = a.upsertRole({ role: SUPPORT_ROLE });
    a.setDefaultAgent(role.id);
    const events = record(b);
    syncPair(a, b);
    expect(defaultChanges(events)).toEqual([role.id]);
    expect(b.getDefaultRoleId()).toBe(role.id);
    expect(b.events.getRule(DEFAULT_CATCH_ALL_RULE_ID)?.targetRoleId).toBe(role.id);
  });
});

describe("setDefaultAgent / deleteRole", () => {
  test("set_default persists the id, re-targets the catch-all rule and emits once", () => {
    const core = makeCore();
    core.ensureDefaultMainAgent();
    const { role } = core.upsertRole({ role: BUILDER_ROLE });
    const events = record(core);
    const result = core.setDefaultAgent(role.id);
    expect(result.defaultRoleId).toBe(role.id);
    expect(result.rule).toMatchObject({ id: DEFAULT_CATCH_ALL_RULE_ID, targetRoleId: role.id, priority: -100 });
    expect(core.getDefaultRoleId()).toBe(role.id);
    expect(core.settings.get<string | null>(DEFAULT_AGENT_SETTING_KEY, null)).toBe(role.id);
    expect(defaultChanges(events)).toEqual([role.id]);

    // Setting the same default again is quiet.
    core.setDefaultAgent(role.id);
    expect(defaultChanges(events)).toEqual([role.id]);
    expect(core.ingestEvent(slackDm("e1")).event.routedRoleId).toBe(role.id);
  });

  test("set_default rejects unknown and deleted agents", () => {
    const core = makeCore();
    core.ensureDefaultMainAgent();
    const { role } = core.upsertRole({ role: BUILDER_ROLE });
    core.deleteRole(role.id);
    expect(() => core.setDefaultAgent(role.id)).toThrow(/not found/);
    expect(() => core.setDefaultAgent("agt_01JZZZZZZZZZZZZZZZZZZZZZZZ")).toThrow(/not found/);
    expect(core.getDefaultRoleId()).toBe(DEFAULT_MAIN_AGENT_ID);
  });

  test("deleting the default promotes the next permanent role (and the rule follows); the last delete clears it", () => {
    const core = makeCore();
    core.ensureDefaultMainAgent();
    const { role: temp } = core.upsertRole({ role: { ...BUILDER_ROLE, slug: "scratch", name: "Scratch", kind: "ephemeral" } });
    const { role: support } = core.upsertRole({ role: SUPPORT_ROLE });
    const events = record(core);

    expect(core.deleteRole(DEFAULT_MAIN_AGENT_ID)).toBe(true);
    expect(core.getDefaultRoleId()).toBe(support.id);
    expect(core.events.getRule(DEFAULT_CATCH_ALL_RULE_ID)?.targetRoleId).toBe(support.id);

    // Deleting a non-default role leaves the default alone.
    expect(core.deleteRole(temp.id)).toBe(true);
    expect(core.getDefaultRoleId()).toBe(support.id);

    expect(core.deleteRole(support.id)).toBe(true);
    expect(core.getDefaultRoleId()).toBeUndefined();
    expect(core.settings.get(DEFAULT_AGENT_SETTING_KEY, "unset")).toBeNull();
    expect(defaultChanges(events)).toEqual([support.id, null]);
    expect(events.filter((e) => e.type === "agent.deleted")).toHaveLength(3);
    // The rule now points at a deleted agent: events stay Pending instead of "routing" to nobody.
    expect(core.ingestEvent(slackDm("e2")).event.status).toBe("pending");
  });

  test("an ephemeral role is promoted when it is all that remains", () => {
    const core = makeCore();
    core.ensureDefaultMainAgent();
    const { role: temp } = core.upsertRole({ role: { ...BUILDER_ROLE, slug: "scratch", name: "Scratch", kind: "ephemeral" } });
    core.deleteRole(DEFAULT_MAIN_AGENT_ID);
    expect(core.getDefaultRoleId()).toBe(temp.id);
  });
});

describe("routing with the catch-all", () => {
  test("an unmatched Slack DM routes to Main; a user rule at priority 0 overrides it", () => {
    const core = makeCore();
    core.ensureDefaultMainAgent();
    const dm = core.ingestEvent(slackDm("d1"));
    expect(dm.event).toMatchObject({ status: "routed", routedRoleId: DEFAULT_MAIN_AGENT_ID });
    expect(dm.rule?.id).toBe(DEFAULT_CATCH_ALL_RULE_ID);

    const { role } = core.upsertRole({ role: SUPPORT_ROLE });
    core.upsertRoutingRule({ rule: { name: "support", source: "slack", matchPattern: "#support:**", targetRoleId: role.id, action: "wake_role" } });
    expect(core.ingestEvent({ ...slackDm("d2"), channelOrRepo: "#support" }).event.routedRoleId).toBe(role.id);
    expect(core.ingestEvent({ ...slackDm("d3"), channelOrRepo: "#random" }).event.routedRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
    expect(core.ingestEvent({ ...slackDm("d4"), source: "github" }).event.routedRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
  });
});
