import { describe, expect, test } from "bun:test";
import { ACP_DEFAULT_MODEL, DEFAULT_AGENT_SETTING_KEY, DEFAULT_MAIN_AGENT_ID, SLACK_TRIGGER_ID, helmAgentTemplate, type HelmStreamEvent } from "@helm/protocol";
import { HelmCore } from "../core";
import { replicatedSnapshot, syncPair } from "./helpers";

const record = (core: HelmCore) => {
  const events: HelmStreamEvent[] = [];
  core.subscribe((e) => events.push(e));
  return events;
};
const defaultChanges = (events: HelmStreamEvent[]) =>
  events.flatMap((e) => (e.type === "agent.default_changed" ? [e.defaultRoleId] : []));

describe("ensureDefaultMainAgent", () => {
  test("seeds the canonical Helm agent, its main thread, and the default setting without a phantom Slack trigger", () => {
    const core = new HelmCore();
    const events = record(core);
    expect(core.needsDefaultMainAgent()).toBe(true);
    const seeded = core.ensureDefaultMainAgent();
    expect(seeded.created).toBe(true);
    expect(seeded.role).toMatchObject({ id: DEFAULT_MAIN_AGENT_ID, slug: "helm", name: "Helm", kind: "permanent" });
    expect(core.getDefaultRoleId()).toBe(DEFAULT_MAIN_AGENT_ID);
    expect(core.settings.get<string | null>(DEFAULT_AGENT_SETTING_KEY, null)).toBe(DEFAULT_MAIN_AGENT_ID);
    const mains = core.listThreads({}).items.filter((t) => t.kind === "role_main");
    expect(mains.map((t) => t.id)).toEqual(["thr_00000000000000000000000001" as never]);
    expect(core.ensureRoleMainThread(DEFAULT_MAIN_AGENT_ID).id).toBe(mains[0]!.id);
    // Fresh install without Slack connected never seeds a Slack trigger.
    expect(core.listTriggers()).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["thread.created", "agent.default_changed"]);
    expect(defaultChanges(events)).toEqual([DEFAULT_MAIN_AGENT_ID]);

    // Connecting Slack seeds the Slack trigger once and keeps it.
    const { connector } = core.upsertConnector({ connector: { kind: "slack", name: "Slack", enabled: true, config: {} } });
    expect(core.listTriggers()).toEqual([]);
    core.setConnectorStatus(connector.id, "connected");
    expect(core.listTriggers().map((t) => t.id)).toEqual([SLACK_TRIGGER_ID]);

    expect(core.ensureDefaultMainAgent()).toEqual({ created: false });
    expect(core.needsDefaultMainAgent()).toBe(false);
    expect(core.listRoles()).toHaveLength(1);
  });

  test("uses the given model config", () => {
    const core = new HelmCore();
    const { role } = core.ensureDefaultMainAgent({ modelConfig: { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "codex-acp" } });
    expect(role?.modelConfig).toEqual({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "codex-acp" });
    expect(role?.allowedTools).toContain("acp.*");
  });
});

describe("mesh convergence", () => {
  test("two pods booting independently converge on one Main agent, one main thread, one Slack trigger", () => {
    const a = new HelmCore();
    const b = new HelmCore();
    a.ensureDefaultMainAgent();
    b.ensureDefaultMainAgent({ modelConfig: { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "opencode" } });
    syncPair(a, b);

    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    for (const core of [a, b]) {
      expect(core.listRoles().map((r) => r.id)).toEqual([DEFAULT_MAIN_AGENT_ID]);
      expect(core.listTriggers()).toEqual([]);
      expect(core.listThreads({}).items.filter((t) => t.kind === "role_main")).toHaveLength(1);
      expect(core.getDefaultRoleId()).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(core.ensureDefaultMainAgent()).toEqual({ created: false });
    }
  });

  test("a pod that boots fresh later never undoes Helm's configured model (seeds lose to real edits)", () => {
    const a = new HelmCore();
    a.ensureDefaultMainAgent();
    a.upsertRole({ id: DEFAULT_MAIN_AGENT_ID, role: { ...helmAgentTemplate(), modelConfig: { provider: "openai", model: "gpt-6" } } });

    // B boots fresh (seeding its own Helm) and only then joins the mesh.
    const b = new HelmCore();
    expect(b.ensureDefaultMainAgent().created).toBe(true);
    syncPair(a, b);

    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    for (const core of [a, b]) {
      expect(core.listRoles().map((r) => [r.id, r.modelConfig.model])).toEqual([[DEFAULT_MAIN_AGENT_ID, "gpt-6"]]);
      expect(core.getDefaultRoleId()).toBe(DEFAULT_MAIN_AGENT_ID);
    }
  });
});
