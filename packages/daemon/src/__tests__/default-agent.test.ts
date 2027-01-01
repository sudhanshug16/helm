import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_DEFAULT_MODEL, DEFAULT_CATCH_ALL_RULE_ID, DEFAULT_FLAGSHIP_MODEL, DEFAULT_MAIN_AGENT_ID, type AcpAgentInfo, type ModelConfig, helmAgentTemplate } from "@helm/protocol";
import { chooseMainAgentModel, modelForTurn } from "../agents/default-agent";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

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

  test("restarting on the same database keeps the one Helm agent and its configuration", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "helmd-default-"));
    tmp.push(dataDir);
    const config = { dataDir, dbPath: join(dataDir, "helm.db") };
    const first = await pod({ config });
    await first.rpc("agents.upsert", { id: DEFAULT_MAIN_AGENT_ID, role: { ...HELM_ROLE, systemInstructions: "Kept across restarts" } });
    await first.stop();
    started.splice(started.indexOf(first), 1);

    const second = await pod({ config });
    const { roles, defaultRoleId } = await second.rpc("agents.list");
    expect(roles.map((r: { id: string; systemInstructions: string }) => [r.id, r.systemInstructions])).toEqual([[DEFAULT_MAIN_AGENT_ID, "Kept across restarts"]]);
    expect(defaultRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
  });

  test("opt out with seedMainAgent: false or HELM_SEED_MAIN_AGENT=0", async () => {
    for (const d of [await pod({ seedMainAgent: false }), await pod({ env: { HELM_SEED_MAIN_AGENT: "0" } })]) {
      expect(await d.rpc("agents.list")).toEqual({ roles: [] });
      expect((await d.rpc("routing.rules.list")).rules).toEqual([]);
    }
  });

  test("agents.upsert only ever updates Helm", async () => {
    const d = await pod();
    const { role } = await d.rpc("agents.upsert", { role: { ...HELM_ROLE, slug: "builder", name: "Builder" } });
    expect(role).toMatchObject({ id: DEFAULT_MAIN_AGENT_ID, slug: "helm", name: "Helm" });
    expect((await d.rpc("agents.list")).roles).toHaveLength(1);
    const other = await d.rpcRaw("agents.upsert", { id: "agt_01JZZZZZZZZZZZZZZZZZZZZZZZ", role: HELM_ROLE });
    expect(other.body).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect((await d.rpc("routing.rules.list")).rules[0].targetRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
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

test("modelForTurn: only Helm's own first pick gives way, to the first vendor that can answer", async () => {
  const pick = async (reach: Record<string, "now" | "later">, config: ModelConfig = DEFAULT_FLAGSHIP_MODEL) =>
    modelForTurn(config, { reach: async ({ provider }) => reach[provider] ?? "never" });
  expect(await pick({ anthropic: "now", openai: "now" })).toBe(DEFAULT_FLAGSHIP_MODEL);
  expect(await pick({ openai: "now", gemini: "now" })).toEqual({ provider: "openai", model: "gpt-6.2-sol", effort: "high", maxTokens: 64_000 });
  expect(await pick({ anthropic: "later", gemini: "now" })).toMatchObject({ provider: "gemini" });
  expect(await pick({ gemini: "now" }, { ...DEFAULT_FLAGSHIP_MODEL, effort: "max" })).toMatchObject({ provider: "gemini", effort: "high" });
  // Nobody can answer now: the one that could later says why not.
  expect(await pick({ gemini: "later" })).toMatchObject({ provider: "gemini" });
  expect(await pick({})).toBe(DEFAULT_FLAGSHIP_MODEL);
  for (const chosen of [{ ...DEFAULT_FLAGSHIP_MODEL, model: "claude-sonnet-5-5" }, { ...DEFAULT_FLAGSHIP_MODEL, baseUrl: "https://own.example" }, { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "claude-acp" }] as ModelConfig[]) {
    expect(await pick({ openai: "now" }, chosen)).toBe(chosen);
  }
});
