import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import {
  ACP_DEFAULT_ALLOWED_TOOLS,
  DEFAULT_RISK_VERDICTS,
  type AgentRole,
  type AgentRoleTemplate,
  type AgentRun,
  type ModelConfig,
  type Thread,
} from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpRunner, type AcpTurnResult } from "../acp/runner";
import { EventHub } from "../stream/event-hub";
import { silentLogger } from "../util/log";
import { sleep, until } from "./helpers";

/**
 * `AcpRunner` routes `codex-acp` / `claude-acp` roles to the installed native
 * CLIs (`CodexAppServerRunner` / `ClaudeCliRunner`) and everything else (other
 * presets, custom `acpCommand`) over generic ACP, behind one runner API.
 */

const MOCK_CODEX = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
const MOCK_ACP = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");
const work = mkdtempSync(join(tmpdir(), "helm-acp-native-"));
const BIN = join(work, "bin");
const CODEX_LOG = join(work, "codex.log");
const ACP_LOG = join(work, "acp.log");
const CLAUDE_LOG = join(work, "claude.log");
const MOCK_CLAUDE = join(work, "mock-claude.ts");

/** Minimal `claude -p --output-format stream-json` stand-in: logs each call; HANG waits for SIGINT. */
const MOCK_CLAUDE_SRC = String.raw`
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.341 (Claude Code)"); process.exit(0); }
const stdin = await new Response(Bun.stdin.stream()).text();
appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify({ args, stdin, pid: process.pid }) + "\n");
const i = args.indexOf("--session-id");
const sid = i >= 0 ? args[i + 1] : "11111111-2222-4333-8444-555555555555";
const out = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: sid }) + "\n");
out({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
if (stdin.includes("HANG")) {
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Working" } } });
  setInterval(() => {}, 1000);
} else {
  out({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hi from native claude" }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "hi from native claude", total_cost_usd: 0 });
}
`;

const lines = (path: string): any[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const inbound = (path: string, method: string) => lines(path).filter((f) => f.dir === "in" && f.m?.method === method);

const core = new HelmCore();
const hub = new EventHub();
let runner: AcpRunner;

const roleTemplate = (slug: string, modelConfig: ModelConfig): AgentRoleTemplate => ({
  slug,
  name: slug,
  description: "routing",
  kind: "permanent",
  defaultDomain: "engineering",
  systemInstructions: "You are a careful coding agent.",
  modelConfig,
  allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
  allowedMcpServers: [],
  policyProfile: { name: slug, defaults: { ...DEFAULT_RISK_VERDICTS }, rules: [] },
  autoArchiveSideChats: true,
  isDefaultPack: false,
});
const roleFor = (slug: string, modelConfig: Omit<ModelConfig, "provider" | "model">): AgentRole =>
  core.upsertRole({ role: roleTemplate(slug, { provider: "acp", model: "default", acpCwd: work, ...modelConfig } as ModelConfig) }).role;

function startTurn(role: AgentRole, content: string, thread?: Thread): { thread: Thread; runId: AgentRun["id"]; done: Promise<AcpTurnResult> } {
  const th = thread ?? core.createThread({ roleId: role.id, title: role.slug });
  core.sendToThread(th.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content, wake: false });
  const run = core.startRun({ agentId: role.id, threadId: th.id, targetPodId: core.podId });
  const done = runner.runTurn({
    run, role, thread: th, history: core.threads.transcript(th.id), system: "HELM SYSTEM PROMPT",
    requester: { type: "owner", id: "owner", name: "Owner" },
  });
  return { thread: th, runId: run.id, done };
}

beforeAll(() => {
  mkdirSync(BIN, { recursive: true });
  writeFileSync(MOCK_CLAUDE, MOCK_CLAUDE_SRC);
  const launcher = (name: string, script: string) => {
    writeFileSync(join(BIN, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(join(BIN, name), 0o755);
  };
  launcher("codex", MOCK_CODEX);
  launcher("claude", MOCK_CLAUDE);
  launcher("opencode", MOCK_ACP);
  runner = new AcpRunner({
    core,
    hub,
    logger: silentLogger,
    mcpUrl: () => "http://127.0.0.1:9/mcp",
    ownerToken: "owner-secret",
    clientVersion: "9.9.9-test",
    env: { PATH: BIN, HOME: work, MOCK_CODEX_LOG: CODEX_LOG, MOCK_ACP_LOG: ACP_LOG, MOCK_CLAUDE_LOG: CLAUDE_LOG },
    cancelGraceMs: 3000,
  });
  runner.start();
});

afterAll(() => {
  runner?.stop();
  core.close();
  rmSync(work, { recursive: true, force: true });
});

describe("AcpRunner native backend routing", () => {
  test("codex-acp role runs on `codex app-server`; toolContextFor resolves the native turn; cancel + wake go through AcpRunner", async () => {
    const role = roleFor("codex-native", { acpPreset: "codex-acp" });
    const first = startTurn(role, "hello codex");
    const res = await first.done;
    expect(res.stopReason).toBe("end_turn");
    expect(res.text).toContain("Hello from");
    expect(inbound(CODEX_LOG, "thread/start")).toHaveLength(1);
    expect(inbound(CODEX_LOG, "thread/start")[0].m.params.config["mcp_servers.helm"].http_headers).toEqual({ "X-Helm-Role": "codex-native", "X-Helm-Thread": first.thread.id });
    expect(lines(ACP_LOG)).toEqual([]);
    expect(runner.hasSession(first.thread.id)).toBe(true);
    expect(runner.sessionInfo(first.thread.id)?.pid).toBeGreaterThan(0);

    // A long native turn: busy + MCP tool context carry the active run / requester.
    const slow = startTurn(role, "SLOW please", first.thread);
    await until(() => inbound(CODEX_LOG, "turn/start").length === 2);
    expect(runner.busy(first.thread.id)).toBe(true);
    const ctx = runner.toolContextFor(role.id, first.thread.id);
    expect(ctx).toMatchObject({ threadId: first.thread.id, runId: slow.runId, requester: { type: "owner", id: "owner" } });
    expect(ctx?.signal?.aborted).toBe(false);
    expect(runner.toolContextFor("someone-else", first.thread.id)).toBeUndefined();

    // A wake requested mid-turn fires exactly once, after the turn ends (like the runtime: run goes terminal → cancel).
    runner.requestWake(first.thread.id);
    core.updateRunStatus(slow.runId, "cancelled");
    expect(runner.cancel(slow.runId)).toBe(true);
    expect((await slow.done).stopReason).toBe("cancelled");
    expect(inbound(CODEX_LOG, "turn/interrupt")).toHaveLength(1);
    expect(runner.busy(first.thread.id)).toBe(false);
    const queued = () => core.listActiveRuns().filter((r) => r.threadId === first.thread.id && r.status === "queued");
    await until(() => queued().length > 0);
    await sleep(50);
    expect(queued()).toHaveLength(1);
    // Without an active turn, the context is just the thread.
    expect(runner.toolContextFor(role.id, first.thread.id)?.runId).toBeUndefined();

    runner.dropSession(first.thread.id);
    expect(runner.hasSession(first.thread.id)).toBe(false);
    await until(() => inbound(CODEX_LOG, "thread/unsubscribe").length === 1);
  });

  test("claude-acp role runs on the `claude` CLI; toolContextFor + cancel reach the native turn", async () => {
    const role = roleFor("claude-native", { acpPreset: "claude-acp" });
    const first = startTurn(role, "hello claude");
    const res = await first.done;
    expect(res).toMatchObject({ stopReason: "end_turn", text: "hi from native claude" });
    const [call] = lines(CLAUDE_LOG);
    expect(call.args.slice(0, 3)).toEqual(["-p", "--output-format", "stream-json"]);
    expect(call.stdin).toContain("hello claude");
    expect(lines(ACP_LOG)).toEqual([]);
    expect(runner.sessionInfo(first.thread.id)?.sessionId).toBeTruthy();

    const hang = startTurn(role, "HANG on", first.thread);
    await until(() => lines(CLAUDE_LOG).length === 2);
    expect(runner.busy(first.thread.id)).toBe(true);
    expect(runner.toolContextFor(role.id, first.thread.id)).toMatchObject({ runId: hang.runId, requester: { type: "owner", name: "Owner" } });
    expect(runner.cancel(hang.runId)).toBe(true);
    expect((await hang.done).stopReason).toBe("cancelled");
    expect(runner.busy(first.thread.id)).toBe(false);
  });

  test("opencode and a custom acpCommand on a codex-acp role stay on generic ACP", async () => {
    const opencode = roleFor("opencode-acp", { acpPreset: "opencode" });
    const a = startTurn(opencode, "hi opencode");
    expect((await a.done).text).toContain("from mock ACP");
    const custom = roleFor("codex-custom", { acpPreset: "codex-acp", acpCommand: process.execPath, acpArgs: [MOCK_ACP] });
    const codexStarts = inbound(CODEX_LOG, "thread/start").length;
    const claudeCalls = lines(CLAUDE_LOG).length;
    const b = startTurn(custom, "hi custom");
    expect((await b.done).text).toContain("from mock ACP");
    expect(inbound(ACP_LOG, "session/new")).toHaveLength(2);
    expect(inbound(CODEX_LOG, "thread/start")).toHaveLength(codexStarts);
    expect(lines(CLAUDE_LOG)).toHaveLength(claudeCalls);

    // Generic ACP turns still resolve their own tool context.
    const slow = startTurn(custom, "SLOW", b.thread);
    await until(() => inbound(ACP_LOG, "session/prompt").length === 3);
    expect(runner.toolContextFor(custom.id, b.thread.id)?.runId).toBe(slow.runId);
    expect(runner.cancel(slow.runId)).toBe(true);
    expect((await slow.done).stopReason).toBe("cancelled");
    expect(runner.cancel("run_unknown")).toBe(false);
  });

  test("switching a thread's role between generic ACP and native drops the stale session", async () => {
    const role = roleFor("switcher", { acpPreset: "codex-acp", acpCommand: process.execPath, acpArgs: [MOCK_ACP] });
    const a = startTurn(role, "generic first");
    await a.done;
    const generic = runner.sessionInfo(a.thread.id);
    expect(generic?.sessionId).toMatch(/^mock-sess-/);
    const native = core.upsertRole({ id: role.id, role: roleTemplate("switcher", { provider: "acp", model: "default", acpCwd: work, acpPreset: "codex-acp" }) }).role;
    const b = startTurn(native, "now native", a.thread);
    expect((await b.done).stopReason).toBe("end_turn");
    expect(runner.sessionInfo(a.thread.id)?.sessionId).not.toBe(generic?.sessionId);
    const c = startTurn(role, "generic again", a.thread);
    await c.done;
    // Back on generic ACP with a fresh session; the Codex thread was released.
    expect(runner.sessionInfo(a.thread.id)?.sessionId).toMatch(/^mock-sess-/);
    expect(runner.sessionInfo(a.thread.id)?.sessionId).not.toBe(generic?.sessionId);
    await until(() => inbound(CODEX_LOG, "thread/unsubscribe").length === 2);
  });
});
