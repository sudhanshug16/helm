import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_DEFAULT_MODEL, DEFAULT_CATCH_ALL_RULE_ID, DEFAULT_FLAGSHIP_MODEL, DEFAULT_MAIN_AGENT_ID, type AcpAgentInfo } from "@helm/protocol";
import { BUILDER_ROLE } from "@helm/protocol/role-fixtures";
import { chooseMainAgentModel } from "../agents/default-agent";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, openStream, startDaemon, until, type TestDaemon } from "./helpers";

const SLACK_SECRET = "slack-signing-secret";
const started: TestDaemon[] = [];
const tmp: string[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
  cleanupDirs();
});

async function pod(opts: Parameters<typeof startDaemon>[0] = {}) {
  const d = await startDaemon({
    script: [{ text: "Hi! Main here." }],
    config: { slack: { signingSecret: SLACK_SECRET, botUserId: "UHELMBOT", ownerUserId: "UOWNER" } },
    ...opts,
  });
  started.push(d);
  return d;
}

const slackDm = (d: TestDaemon, id: string, text: string) => {
  const body = JSON.stringify({
    type: "event_callback", team_id: "T1", event_id: id,
    authorizations: [{ user_id: "UHELMBOT", is_bot: true }],
    event: { type: "message", channel_type: "im", user: "UTEAM", text, channel: "D-TEAM", ts: `${Date.now() / 1000}` },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  return fetch(`${d.url}/api/webhooks/slack`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hmacSha256Hex(SLACK_SECRET, `v0:${ts}:${body}`)}` },
    body,
  });
};

describe("fresh daemon defaults", () => {
  test("boots with the canonical Helm agent + catch-all rule, so a Slack DM wakes Helm instead of staying Pending", async () => {
    const d = await pod();
    const { roles, defaultRoleId } = await d.rpc("agents.list");
    expect(roles.map((r: { id: string }) => r.id)).toEqual([DEFAULT_MAIN_AGENT_ID]);
    expect(roles[0]).toMatchObject({ slug: "helm", name: "Helm", kind: "permanent", modelConfig: DEFAULT_FLAGSHIP_MODEL });
    expect(defaultRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
    expect((await d.rpc("routing.rules.list")).rules).toEqual([{
      id: DEFAULT_CATCH_ALL_RULE_ID, name: "Default catch-all", enabled: true, source: "all", matchPattern: "**",
      targetRoleId: DEFAULT_MAIN_AGENT_ID, action: "wake_role", priority: -100,
    }]);

    const res = (await (await slackDm(d, "EvDM1", "can you check the deploy?")).json()) as { eventId: string; runId?: string };
    expect(res.runId).toMatch(/^run_/);
    const [event] = (await d.rpc("events.list", { source: "slack" })).items;
    expect(event).toMatchObject({ id: res.eventId, status: "routed", routedRoleId: DEFAULT_MAIN_AGENT_ID });
    const { items: runs } = await d.rpc("runs.list", { agentId: DEFAULT_MAIN_AGENT_ID });
    expect(runs.map((r: { id: string }) => r.id)).toContain(res.runId);
    expect(runs[0].threadId).toBe("thr_00000000000000000000000001");
    // The run actually executes against the (mock) model and replies in Main's thread.
    await until(async () => (await d.rpc("runs.list", { agentId: DEFAULT_MAIN_AGENT_ID })).items.find((r: { status: string }) => r.status === "completed"));
    expect(d.llm.callCount).toBeGreaterThan(0);
  });

  test("restarting on the same database does not re-seed a deleted Main agent", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "helmd-default-"));
    tmp.push(dataDir);
    const config = { dataDir, dbPath: join(dataDir, "helm.db") };
    const first = await pod({ config });
    expect((await first.rpc("agents.delete", { id: DEFAULT_MAIN_AGENT_ID })).deleted).toBe(true);
    expect((await first.rpc("agents.list")).defaultRoleId).toBeUndefined();
    await first.stop();
    started.splice(started.indexOf(first), 1);

    const second = await pod({ config });
    expect(await second.rpc("agents.list")).toEqual({ roles: [] });
  });

  test("opt out with seedMainAgent: false or HELM_SEED_MAIN_AGENT=0", async () => {
    for (const d of [await pod({ seedMainAgent: false }), await pod({ env: { HELM_SEED_MAIN_AGENT: "0" } })]) {
      expect(await d.rpc("agents.list")).toEqual({ roles: [] });
      expect((await d.rpc("routing.rules.list")).rules).toEqual([]);
    }
  });

  test("agents.set_default over RPC re-targets the catch-all and streams agent.default_changed", async () => {
    const d = await pod();
    const stream = await openStream(d.url);
    try {
      await stream.waitFor((f) => f.kind === "hello");
      stream.send({ kind: "subscribe", topics: ["agent"] });
      stream.send({ kind: "rpc", request: { id: "ready", method: "system.health", params: {} } });
      await stream.waitFor((f) => f.kind === "rpc_result" && f.response.id === "ready");

      const { role } = await d.rpc("agents.upsert", { role: BUILDER_ROLE });
      const out = await d.rpc("agents.set_default", { id: role.id });
      expect(out).toEqual({ defaultRoleId: role.id, rule: expect.objectContaining({ id: DEFAULT_CATCH_ALL_RULE_ID, targetRoleId: role.id }) });
      expect(await stream.waitEvent("agent.default_changed")).toEqual({ type: "agent.default_changed", defaultRoleId: role.id });
      expect((await d.rpc("agents.list")).defaultRoleId).toBe(role.id);

      const missing = await d.rpcRaw("agents.set_default", { id: "agt_01JZZZZZZZZZZZZZZZZZZZZZZZ" });
      expect(missing.body).toMatchObject({ ok: false, error: { code: "not_found" } });

      // Deleting the default hands it back to the remaining permanent agent.
      await d.rpc("agents.delete", { id: role.id });
      expect(await stream.waitEvent("agent.default_changed", (e) => e.defaultRoleId === DEFAULT_MAIN_AGENT_ID)).toBeTruthy();
      expect((await d.rpc("routing.rules.list")).rules[0].targetRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
    } finally {
      stream.close();
    }
  });
});

describe("chooseMainAgentModel", () => {
  const info = (preset: AcpAgentInfo["preset"], over: Partial<AcpAgentInfo> = {}): AcpAgentInfo => ({
    preset, label: preset, command: preset, args: [], installed: false, available: false, source: "path", ...over,
  });
  const binDir = (...names: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "helm-bin-"));
    tmp.push(dir);
    for (const name of names) {
      writeFileSync(join(dir, name), "#!/bin/sh\n");
      chmodSync(join(dir, name), 0o755);
    }
    return { PATH: dir, HOME: dir };
  };
  const acp = (acpPreset: string) => ({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset });

  test("prefers an installed harness binary, Claude Code first", () => {
    const env = binDir();
    expect(chooseMainAgentModel([info("opencode", { installed: true, available: true }), info("claude-acp", { installed: true, available: true })], env))
      .toEqual(acp("claude-acp") as never);
    expect(chooseMainAgentModel([info("opencode", { installed: true, available: true }), info("claude-acp", { available: true, source: "npx" })], env))
      .toEqual(acp("opencode") as never);
  });

  test("uses an npx adapter only when its native CLI login exists", () => {
    const npx = [info("claude-acp", { available: true, source: "npx" }), info("codex-acp", { available: true, source: "npx" })];
    expect(chooseMainAgentModel(npx, binDir("codex"))).toEqual(acp("codex-acp") as never);
    expect(chooseMainAgentModel(npx, binDir("claude", "codex"))).toEqual(acp("claude-acp") as never);
  });

  test("falls back to the Anthropic API when nothing is installed", () => {
    const npx = [info("claude-acp", { available: true, source: "npx" }), info("opencode")];
    expect(chooseMainAgentModel(npx, binDir())).toEqual(DEFAULT_FLAGSHIP_MODEL);
    expect(chooseMainAgentModel([], binDir())).toEqual(DEFAULT_FLAGSHIP_MODEL);
  });
});
