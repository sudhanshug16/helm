import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  ACP_DEFAULT_ALLOWED_TOOLS,
  ACP_DEFAULT_POLICY_RULES,
  DEFAULT_RISK_VERDICTS,
  DaemonSystemMethods,
  type AgentRole,
  type AgentRoleTemplate,
  type HelmStreamEvent,
} from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpProcess, acp } from "../acp/client";
import { discoverAcpAgents } from "../acp/discover";
import { resolveAcpLaunch } from "../acp/presets";
import { MCP_STDIO_PROXY_COMMAND, isCompiledBinary, mcpStdioProxyLaunch } from "../acp/proxy-launch";
import { isHelmMcpCall, riskFor, targetOf } from "../acp/runner";
import { buildChildPath, childEnv } from "../util/child-path";
import { cleanupDirs, OWNER_TOKEN, openStream, startDaemon, until, type TestDaemon } from "./helpers";

const MOCK_AGENT = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");
const work = mkdtempSync(join(tmpdir(), "helm-acp-"));
const LOG = join(work, "acp.log");
const BIN = join(work, "bin");
const HOME = join(work, "home");

type Frame = { dir: "in" | "out"; m: { id?: number | string; method?: string; params?: any; result?: any; error?: any } };
const frames = (): Frame[] =>
  existsSync(LOG)
    ? readFileSync(LOG, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Frame)
    : [];
const inbound = (method: string) => frames().filter((f) => f.dir === "in" && f.m.method === method);

let t: TestDaemon;
let role: AgentRole;
let stream: Awaited<ReturnType<typeof openStream>>;

/** These tests exercise the manual Decision Inbox: shell + deletes ask the owner (ACP defaults are open now). */
const ASK_RULES: AgentRoleTemplate["policyProfile"]["rules"] = [
  { id: "acp-execute-ask", description: "Shell commands need approval.", toolPattern: "acp.execute", verdict: "needs_approval" },
  { id: "acp-delete-ask", description: "Deletes need approval.", toolPattern: "acp.delete", verdict: "needs_approval" },
];

const roleTemplate = (slug: string, extraRules: AgentRoleTemplate["policyProfile"]["rules"] = []): AgentRoleTemplate => ({
  slug,
  name: "Coder",
  description: "Local ACP harness",
  kind: "permanent",
  defaultDomain: "engineering",
  systemInstructions: "You are a careful coding agent.",
  modelConfig: { provider: "acp", model: "mock-large", acpCommand: process.execPath, acpArgs: [MOCK_AGENT], acpCwd: work, acpPreset: "custom" },
  allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
  allowedMcpServers: [],
  policyProfile: { name: slug, defaults: { ...DEFAULT_RISK_VERDICTS }, rules: [...ACP_DEFAULT_POLICY_RULES, ...ASK_RULES, ...extraRules] },
  autoArchiveSideChats: true,
  isDefaultPack: false,
});

const lastAgentMessage = (threadId: string) =>
  t.daemon.core.threads
    .transcript(threadId)
    .filter((m) => m.authorType === "agent")
    .at(-1);

const toolEvents = (runId: string) =>
  stream.frames
    .filter((f): f is Extract<typeof f, { kind: "event" }> => f.kind === "event" && f.event.type === "message.tool_call")
    .map((f) => f.event as Extract<HelmStreamEvent, { type: "message.tool_call" }>)
    .filter((e) => e.runId === runId);

async function send(threadId: string, content: string) {
  const r = await t.rpc("threads.send", { threadId, content });
  return r.runId as string;
}

beforeAll(async () => {
  mkdirSync(BIN, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  // Fake harnesses for discovery: an `opencode` binary and an `npx` for the npm-published adapters.
  writeFileSync(join(BIN, "opencode"), "#!/bin/sh\necho 'opencode v2.3.0'\n");
  writeFileSync(join(BIN, "npx"), "#!/bin/sh\necho 11.0.0\n");
  chmodSync(join(BIN, "opencode"), 0o755);
  chmodSync(join(BIN, "npx"), 0o755);
  t = await startDaemon({ env: { PATH: BIN, HOME, MOCK_ACP_LOG: LOG, HELM_TOKEN: "must-not-leak" } });
  await t.rpc("policy.approval.set", { config: { mode: "manual" } });
  role = t.daemon.core.upsertRole({ role: roleTemplate("coder", [{ id: "no-moves", description: "never move files", toolPattern: "acp.move", verdict: "deny" }]) }).role;
  stream = await openStream(t.url);
  stream.send({ kind: "subscribe", topics: [] });
});

afterAll(async () => {
  stream?.close();
  await t.stop();
  cleanupDirs();
  rmSync(work, { recursive: true, force: true });
});

describe("ACP protocol + launch", () => {
  test("ModelConfig presets resolve to concrete launches (binary first, npx fallback)", () => {
    const env = { PATH: BIN, HOME };
    expect(resolveAcpLaunch({ provider: "acp", model: "default", acpPreset: "opencode" }, env)).toMatchObject({ command: join(BIN, "opencode"), args: ["acp"] });
    expect(resolveAcpLaunch({ provider: "acp", model: "default", acpPreset: "claude-acp" }, env)).toMatchObject({
      command: join(BIN, "npx"),
      args: ["-y", "@zed-industries/claude-agent-acp"],
    });
    expect(() => resolveAcpLaunch({ provider: "acp", model: "default", acpPreset: "gemini-acp" }, env)).toThrow(/not found/);
    expect(resolveAcpLaunch({ provider: "acp", model: "default", acpCommand: "opencode", acpArgs: ["acp", "--port", "0"], acpCwd: "/srv" }, env)).toMatchObject({
      args: ["acp", "--port", "0"],
      cwd: "/srv",
    });
  });

  test("child PATH: command dir first, inherited PATH, then standard tool dirs (deduped)", () => {
    const path = buildChildPath("/usr/bin:/bin", "/opt/homebrew/bin/npx", "darwin", "/Users/test-nonexistent").split(":");
    expect(path[0]).toBe("/opt/homebrew/bin");
    expect(path.indexOf("/opt/homebrew/bin")).toBeLessThan(path.indexOf("/usr/bin"));
    expect(path.slice(0, 3)).toEqual(["/opt/homebrew/bin", "/usr/bin", "/bin"]);
    for (const dir of ["/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", "/usr/sbin", "/sbin"]) expect(path).toContain(dir);
    expect(new Set(path).size).toBe(path.length);
    // Missing per-user dirs are not injected; existing ones are.
    expect(path.some((d) => d.startsWith("/Users/test-nonexistent"))).toBe(false);
    const home = join(work, "path-home");
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    expect(buildChildPath("/usr/bin", undefined, "linux", home).split(":")).toEqual(expect.arrayContaining([join(home, ".bun", "bin"), join(home, ".local", "bin")]));
    // Empty / undefined base PATH still yields a usable PATH, without blank entries.
    expect(buildChildPath(undefined, "/usr/local/bin/codex", "darwin", home).split(":")).not.toContain("");
    // Windows: prepend the command dir, keep the inherited PATH, no POSIX dirs.
    expect(buildChildPath("C:\\Windows;C:\\Tools", "C:\\nodejs\\npx.cmd", "win32", "C:\\Users\\t")).toBe("C:\\nodejs;C:\\Windows;C:\\Tools");
    expect(childEnv({ Path: "C:\\Windows", X: undefined }, "C:\\nodejs\\npx.cmd", "win32")).toEqual({ Path: "C:\\nodejs;C:\\Windows" });
  });

  test("child PATH falls back to the newest nvm node only when node is not already reachable", () => {
    const home = join(work, "nvm-home");
    for (const v of ["v18.20.0", "v22.3.0", "v9.0.0"]) {
      mkdirSync(join(home, ".nvm", "versions", "node", v, "bin"), { recursive: true });
      writeFileSync(join(home, ".nvm", "versions", "node", v, "bin", "node"), "");
    }
    const empty = join(work, "empty-bin");
    mkdirSync(empty, { recursive: true });
    const withNvm = buildChildPath(empty, undefined, "linux", home, { prefixDirs: [] }).split(":");
    expect(withNvm).toContain(join(home, ".nvm", "versions", "node", "v22.3.0", "bin"));
    expect(withNvm).not.toContain(join(home, ".nvm", "versions", "node", "v18.20.0", "bin"));
    const nodeDir = join(work, "node-bin");
    mkdirSync(nodeDir, { recursive: true });
    writeFileSync(join(nodeDir, "node"), "");
    expect(buildChildPath(nodeDir, undefined, "linux", home, { prefixDirs: [] })).not.toContain(".nvm");
  });

  test("an absolute `#!/usr/bin/env node`-style launcher finds its sibling runtime under a stripped PATH", async () => {
    if (process.platform === "win32") return;
    // Mirrors /opt/homebrew/bin/npx → `env node`: a sibling interpreter only reachable via the launcher's own dir.
    const brew = join(work, "fake-brew", "bin");
    mkdirSync(brew, { recursive: true });
    // `fakenode` (the interpreter `env` must find) ignores the script path and runs the mock ACP agent.
    writeFileSync(join(brew, "fakenode"), `#!/bin/sh\nexec "${process.execPath}" "${MOCK_AGENT}"\n`);
    writeFileSync(join(brew, "fake-npx"), "#!/usr/bin/env fakenode\n");
    chmodSync(join(brew, "fakenode"), 0o755);
    chmodSync(join(brew, "fake-npx"), 0o755);
    const proc = new AcpProcess({
      command: join(brew, "fake-npx"),
      args: [],
      cwd: work,
      env: { PATH: "/usr/bin:/bin", HOME: join(work, "nohome"), MOCK_ACP_LOG: join(work, "stripped.log") },
      handlers: { request: async () => ({}), notification: () => {} },
    });
    try {
      expect(await acp.initialize(proc, "test")).toMatchObject({ protocolVersion: 1, agentInfo: { name: "mock-acp" } });
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  test("risk + target mapping for permission requests", () => {
    expect(targetOf([{ path: "/repo/a.ts" }], { command: "x" }, "t")).toBe("/repo/a.ts");
    expect(targetOf(undefined, { command: ["git", "push"] }, "t")).toBe("git push");
    expect(targetOf(undefined, undefined, "Edit file")).toBe("Edit file");
    expect(riskFor("read", "/repo/a.ts", undefined)).toBe("read");
    expect(riskFor("execute", "npm test", undefined)).toBe("low_write");
    expect(riskFor("read", "/home/me/.ssh/id_rsa", undefined)).toBe("payments_auth_secrets");
    expect(riskFor("edit", "/repo/.env", undefined)).toBe("payments_auth_secrets");
  });

  test("raw client speaks NDJSON JSON-RPC 2.0 to a real agent process", async () => {
    const updates: string[] = [];
    const proc = new AcpProcess({
      command: process.execPath,
      args: [MOCK_AGENT],
      cwd: work,
      env: { PATH: BIN, MOCK_ACP_LOG: join(work, "raw.log") },
      handlers: { request: async () => ({}), notification: (_m, p: any) => updates.push(p.update.sessionUpdate) },
    });
    const init = await acp.initialize(proc, "test");
    expect(init).toMatchObject({ protocolVersion: 1, agentInfo: { name: "mock-acp" }, agentCapabilities: { mcpCapabilities: { http: true } } });
    const { sessionId } = await acp.newSession(proc, work, []);
    const res = await acp.prompt(proc, sessionId, [{ type: "text", text: "hi" }]);
    expect(res).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 10 } });
    expect(updates).toEqual(expect.arrayContaining(["agent_thought_chunk", "plan", "tool_call", "tool_call_update", "agent_message_chunk", "usage_update"]));
    await expect(proc.request("nope/method", {})).rejects.toThrow(/Method not found/);
    proc.kill();
    await proc.exited;
    expect(proc.alive).toBe(false);
    await expect(acp.prompt(proc, sessionId, [])).rejects.toThrow(/not running/);
  });
});

describe("ACP agent runs inside Helm", () => {
  test("initialize → session/new hands the agent Helm's /mcp with role + thread headers", async () => {
    const thread = t.daemon.core.ensureRoleMainThread(role.id);
    const runId = await send(thread.id, "MCPCHECK please");
    const run = await t.daemon.runtime.waitForRun(runId);
    expect(run.status).toBe("completed");

    const [init] = inbound("initialize");
    expect(init?.m.params).toMatchObject({
      protocolVersion: 1,
      clientInfo: { name: "helm" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const [sn] = inbound("session/new");
    expect(sn?.m.params.cwd).toBe(work);
    expect(sn?.m.params.mcpServers).toEqual([
      {
        type: "http",
        name: "helm",
        url: `${t.url}/mcp`,
        headers: [
          { name: "Authorization", value: `Bearer ${OWNER_TOKEN}` },
          { name: "X-Helm-Role", value: "coder" },
          { name: "X-Helm-Thread", value: thread.id },
        ],
      },
    ]);
    // Role model override applied through the agent's advertised config option.
    expect(inbound("session/set_config_option")[0]?.m.params).toMatchObject({ configId: "model", value: "mock-large" });

    // The agent really reached Helm's MCP server and used a native tool under the role's policy.
    const reply = lastAgentMessage(thread.id);
    expect(reply?.content).toMatch(/mcp tools: \d+; has helm_task_create: true; task created: true/);
    expect((await t.rpc("tasks.list", { query: "Filed by ACP agent" })).items.length).toBe(1);

    // First prompt carries Helm's role context + the conversation.
    const [p] = inbound("session/prompt");
    const text = p?.m.params.prompt.map((b: any) => b.text).join("\n");
    expect(text).toContain("<helm-context>");
    expect(text).toContain("You are a careful coding agent.");
    expect(text).toContain("MCPCHECK please");
  });

  test("helmd's own credentials are stripped from the agent environment", async () => {
    const pid = t.daemon.runtime.acp?.sessionInfo(t.daemon.core.ensureRoleMainThread(role.id).id)?.pid;
    expect(pid).toBeGreaterThan(0);
    const environ = existsSync(`/proc/${pid}/environ`) ? readFileSync(`/proc/${pid}/environ`, "utf8") : "";
    if (environ) {
      expect(environ).not.toContain("must-not-leak");
      expect(environ).toContain("MOCK_ACP_LOG=");
    }
  });

  test("agent_message_chunk streams as message.delta and finalizes as message.created with the same id; usage recorded", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "stream" });
    const runId = await send(thread.id, "say hello");
    const run = await t.daemon.runtime.waitForRun(runId);
    expect(run.status).toBe("completed");
    const created = await stream.waitEvent("message.created", (e) => e.message.runId === runId);
    const deltas = stream.frames
      .filter((f): f is Extract<typeof f, { kind: "event" }> => f.kind === "event" && f.event.type === "message.delta")
      .map((f) => f.event as Extract<HelmStreamEvent, { type: "message.delta" }>)
      .filter((e) => e.runId === runId);
    expect(deltas.length).toBe(4);
    expect(new Set(deltas.map((d) => d.messageId))).toEqual(new Set([created.message.id]));
    expect(deltas.map((d) => d.delta).join("")).toBe(created.message.content);
    expect(created.message.content).toMatch(/^Hello from mock ACP \(turn 1, session mock-sess-\d+\)$/);
    expect(created.message.toolCalls).toEqual([expect.objectContaining({ id: "read-1", tool: "acp.read", status: "succeeded", output: { bytes: 42 } })]);
    expect(run).toMatchObject({ inputTokens: 10, outputTokens: 5, cachedTokens: 2 });
    expect(run.estimatedCostUsd).toBeCloseTo(0.01, 5);
    // Live telemetry went out as run.updated summaries (thought / plan / tool).
    const summaries = stream.frames
      .filter((f) => f.kind === "event" && f.event.type === "run.updated" && f.event.run.id === runId)
      .map((f) => (f as any).event.run.summary);
    expect(summaries).toEqual(expect.arrayContaining(["Thinking…", "Plan 0/1: Greet", "⚙ Read README.md"]));
  });

  test("tool calls stream live as message.tool_call under the reply's message id (start → complete)", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "live tools" });
    const runId = await send(thread.id, "say hello");
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
    const created = await stream.waitEvent("message.created", (e) => e.message.runId === runId);
    const live = toolEvents(runId);
    expect(live.map((e) => e.toolCall.status)).toEqual(["running", "succeeded"]);
    expect(new Set(live.map((e) => e.messageId))).toEqual(new Set([created.message.id]));
    expect(live[0]).toMatchObject({ threadId: thread.id, toolCall: { tool: "acp.read", input: { title: "Read README.md" } } });
    expect(live[1]!.toolCall).toMatchObject({ id: live[0]!.toolCall.id, output: { bytes: 42 }, finishedAt: expect.any(String) });
    // Live frames are ephemeral: never kept in the replay ring.
    expect(t.daemon.hub.replay(0).some((f) => f.event.type === "message.tool_call")).toBe(false);
  });

  test("a tool call parked on an owner decision streams as blocked, then resumes and completes live", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "live perm" });
    const runId = await send(thread.id, "PERMISSION:execute");
    await t.daemon.runtime.waitForRun(runId, ["waiting_decision"]);
    const decision = (await t.rpc("decisions.list", { status: ["pending"] })).items.find((d: any) => d.runId === runId);
    const blocked = await stream.waitEvent("message.tool_call", (e) => e.runId === runId && e.toolCall.status === "blocked");
    expect(blocked.toolCall).toMatchObject({ tool: "acp.execute", decisionId: decision.id });
    expect(blocked.toolCall.error).toBeUndefined();
    await t.rpc("decisions.resolve", { id: decision.id, resolution: { kind: "approve_once" } });
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
    const created = await stream.waitEvent("message.created", (e) => e.message.runId === runId);
    const statuses = toolEvents(runId).map((e) => e.toolCall.status);
    expect(statuses[0]).toBe("pending");
    expect(statuses).toContain("blocked");
    expect(statuses.at(-1)).toBe("succeeded");
    expect(statuses.indexOf("blocked")).toBeLessThan(statuses.lastIndexOf("pending"));
    expect(new Set(toolEvents(runId).map((e) => e.messageId))).toEqual(new Set([created.message.id]));
  });

  test("commentary separated by a tool_call starts a new paragraph in deltas and the final message", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "paragraphs" });
    const runId = await send(thread.id, "PARAGRAPHS please");
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
    const created = await stream.waitEvent("message.created", (e) => e.message.runId === runId);
    const deltas = stream.frames
      .filter((f): f is Extract<typeof f, { kind: "event" }> => f.kind === "event" && f.event.type === "message.delta")
      .map((f) => (f.event as Extract<HelmStreamEvent, { type: "message.delta" }>))
      .filter((e) => e.runId === runId)
      .map((e) => e.delta);
    expect(deltas).toEqual(["Checking the page.", "\n\nFound the order.", " Opening it.", "\nDone."]);
    expect(created.message.content).toBe("Checking the page.\n\nFound the order. Opening it.\nDone.");
  });

  test("request_permission needing approval parks the run; owner approves with an allowance → allow_always", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "perm" });
    const runId = await send(thread.id, "PERMISSION:execute");
    await t.daemon.runtime.waitForRun(runId, ["waiting_decision"]);
    const { items } = await t.rpc("decisions.list", { status: ["pending"] });
    const decision = items.find((d: any) => d.runId === runId);
    expect(decision).toMatchObject({ actionTool: "acp.execute", actionTarget: "rm -rf build", riskClass: "low_write", threadId: thread.id });

    const resolved = await t.rpc("decisions.resolve", {
      id: decision.id,
      resolution: { kind: "approve_allowance", allowance: { toolPattern: "acp.execute", targetPattern: "rm -rf build" } },
    });
    expect(resolved.allowance.toolPattern).toBe("acp.execute");
    const run = await t.daemon.runtime.waitForRun(runId);
    expect(run.status).toBe("completed");
    const reply = lastAgentMessage(thread.id);
    expect(reply?.content).toBe("permission:allow_always");
    expect(reply?.toolCalls[0]).toMatchObject({ tool: "acp.execute", decisionId: decision.id, status: "succeeded" });
    const answer = frames().find((f) => f.dir === "in" && f.m.result?.outcome && f.m.result.outcome.optionId === "opt-allow-always");
    expect(answer).toBeDefined();

    // The allowance now covers the same action: next time Helm answers allow_once without asking.
    const again = await send(thread.id, "PERMISSION:execute");
    expect((await t.daemon.runtime.waitForRun(again)).status).toBe("completed");
    expect(lastAgentMessage(thread.id)?.content).toBe("permission:allow_once");
    const pending = (await t.rpc("decisions.list", { status: ["pending"] })).items.filter((d: any) => d.runId === again);
    expect(pending).toEqual([]);
  });

  test("owner denial → reject_once; policy deny rule → reject_once without a decision", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "deny" });
    const runId = await send(thread.id, "PERMISSION:delete");
    await t.daemon.runtime.waitForRun(runId, ["waiting_decision"]);
    const decision = (await t.rpc("decisions.list", { status: ["pending"] })).items.find((d: any) => d.runId === runId);
    expect(decision.actionTool).toBe("acp.delete");
    await t.rpc("decisions.resolve", { id: decision.id, resolution: { kind: "deny", note: "no deletes" } });
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
    const reply = lastAgentMessage(thread.id);
    expect(reply?.content).toBe("permission:reject_once");
    expect(reply?.toolCalls[0]).toMatchObject({ status: "failed", decisionId: decision.id });

    const moved = await send(thread.id, "PERMISSION:move");
    expect((await t.daemon.runtime.waitForRun(moved)).status).toBe("completed");
    expect(lastAgentMessage(thread.id)?.content).toBe("permission:reject_once");
    expect((await t.rpc("decisions.list", {})).items.filter((d: any) => d.runId === moved)).toEqual([]);
  });

  test("session reuse across turns, session/cancel on run cancel, cancel while waiting on a decision", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "multi" });
    const r1 = await send(thread.id, "first message");
    await t.daemon.runtime.waitForRun(r1);
    const m1 = lastAgentMessage(thread.id)?.content ?? "";
    const sid = m1.match(/session (mock-sess-\d+)/)?.[1];
    expect(m1).toContain("turn 1");
    const newSessionsBefore = inbound("session/new").length;

    const r2 = await send(thread.id, "second message");
    await t.daemon.runtime.waitForRun(r2);
    expect(lastAgentMessage(thread.id)?.content).toContain(`turn 2, session ${sid}`);
    expect(inbound("session/new").length).toBe(newSessionsBefore);
    // Follow-up prompts carry only what is new: no replayed context or prior turns.
    const followUp = inbound("session/prompt").filter((f) => f.m.params.sessionId === sid).at(-1);
    const followText = followUp?.m.params.prompt.map((b: any) => b.text).join("\n");
    expect(followText).toContain("second message");
    expect(followText).not.toContain("first message");
    expect(followText).not.toContain("<helm-context>");

    // Cancel mid-stream.
    const r3 = await send(thread.id, "SLOW please");
    await stream.waitEvent("message.delta", (e) => e.runId === r3 && e.delta === "working…");
    await t.rpc("runs.cancel", { runId: r3 });
    await until(() => inbound("session/cancel").some((f) => f.m.params.sessionId === sid));
    const cancelled = await t.daemon.runtime.waitForRun(r3);
    expect(cancelled.status).toBe("cancelled");
    await until(() => !t.daemon.runtime.acp?.busy(thread.id));
    // What streamed before Stop stays in the transcript (same id as the live deltas).
    expect(t.daemon.core.threads.transcript(thread.id).filter((m) => m.runId === r3).map((m) => m.content)).toEqual(["working…"]);

    // Cancel while parked on a decision: the pending permission request is answered `cancelled`.
    const r4 = await send(thread.id, "PERMISSION:delete");
    await t.daemon.runtime.waitForRun(r4, ["waiting_decision"]);
    await t.rpc("runs.cancel", { runId: r4 });
    await until(() => frames().some((f) => f.dir === "in" && f.m.result?.outcome?.outcome === "cancelled"));
    await until(() => !t.daemon.runtime.acp?.busy(thread.id));

    // The same live session keeps serving the thread afterwards.
    const r5 = await send(thread.id, "still there?");
    expect((await t.daemon.runtime.waitForRun(r5)).status).toBe("completed");
    expect(lastAgentMessage(thread.id)?.content).toContain(`session ${sid}`);
    expect(inbound("session/new").length).toBe(newSessionsBefore);
  });

  test("archiving a thread drops its ACP session; a fork gets a fresh one", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "archive me" });
    const r = await send(thread.id, "hi");
    await t.daemon.runtime.waitForRun(r);
    expect(t.daemon.runtime.acp?.hasSession(thread.id)).toBe(true);
    const first = lastAgentMessage(thread.id);
    const fork = t.daemon.core.branchThread(thread.id, first!.id, { title: "fork" });
    const rf = await send(fork.id, "on the fork");
    await t.daemon.runtime.waitForRun(rf);
    expect(t.daemon.runtime.acp?.sessionInfo(fork.id)?.sessionId).not.toBe(t.daemon.runtime.acp?.sessionInfo(thread.id)?.sessionId);
    await t.rpc("threads.archive", { threadId: thread.id });
    await until(() => !t.daemon.runtime.acp?.hasSession(thread.id));
  });

  test("isHelmMcpCall identifies Helm's own MCP calls without matching external servers or shell commands", () => {
    expect(isHelmMcpCall("MCP Tool helm_browser_tabs", { ServerName: "helm", ToolName: "helm_browser_tabs", Arguments: {} })).toBe(true);
    expect(isHelmMcpCall("Run mcp_helm_helm_task_list", {})).toBe(true);
    expect(isHelmMcpCall("mcp__helm__helm_browser_action", undefined)).toBe(true);
    expect(isHelmMcpCall("MCP Tool linear_create_issue", { ServerName: "linear", ToolName: "linear_create_issue" })).toBe(false);
    expect(isHelmMcpCall("rm -rf build", { command: "rm -rf build" })).toBe(false);
  });

  test("approval modes: open answers allow_always without a decision; the decision model answers allow_once / reject_once", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "modes" });
    try {
      await t.rpc("policy.approval.set", { config: { mode: "open" } });
      const r1 = await send(thread.id, "PERMISSION:execute");
      expect((await t.daemon.runtime.waitForRun(r1)).status).toBe("completed");
      expect(lastAgentMessage(thread.id)?.content).toBe("permission:allow_always");
      expect((await t.rpc("decisions.list", {})).items.filter((d: any) => d.runId === r1)).toEqual([]);

      // The mock LLM is registered as `anthropic`: use it as a thinking-disabled YES/NO judge.
      await t.rpc("policy.approval.set", { config: { mode: "decision_model", provider: "anthropic", model: "claude-haiku-5-5", effort: "none", onDeny: "deny" } });
      t.llm.setScript([{ text: "YES" }]);
      // (acp.execute on this target has a standing allowance from an earlier test, so it would not be re-judged.)
      const r2 = await send(thread.id, "PERMISSION:edit");
      expect((await t.daemon.runtime.waitForRun(r2)).status).toBe("completed");
      expect(lastAgentMessage(thread.id)?.content).toBe("permission:allow_once");
      const judged = t.llm.requests.at(-1)!;
      expect(judged.config).toMatchObject({ provider: "anthropic", effort: "none", maxTokens: 64, temperature: 0 });
      expect(judged.tools).toEqual([]);
      expect(JSON.stringify(judged.messages)).toContain("Tool: acp.edit");

      t.llm.setScript([{ text: "NO: no shell today" }]);
      const r3 = await send(thread.id, "PERMISSION:delete");
      expect((await t.daemon.runtime.waitForRun(r3)).status).toBe("completed");
      expect(lastAgentMessage(thread.id)?.content).toBe("permission:reject_once");
      expect((await t.rpc("decisions.list", {})).items.filter((d: any) => d.runId === r3)).toEqual([]);
      const { recent } = await t.rpc("policy.approval.get");
      expect(recent[0]).toMatchObject({ tool: "acp.delete", verdict: "deny", roleName: "Coder" });
      expect(recent[0].reason).toContain("no shell today");
    } finally {
      t.llm.setScript([{ text: "ok" }]);
      await t.rpc("policy.approval.set", { config: { mode: "manual" } });
    }
  });

  test("client fs requests are policy-gated (credential paths denied)", async () => {
    const thread = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "fs" });
    const ok = join(work, "out", "note.txt");
    const r1 = await send(thread.id, `FSWRITE:${ok}`);
    await t.daemon.runtime.waitForRun(r1);
    expect(lastAgentMessage(thread.id)?.content).toBe("fs ok");
    expect(readFileSync(ok, "utf8")).toBe("written by mock acp\n");
    const secret = join(work, ".env");
    const r2 = await send(thread.id, `FSWRITE:${secret}`);
    await t.daemon.runtime.waitForRun(r2);
    expect(lastAgentMessage(thread.id)?.content).toMatch(/^fs error: Denied by Helm policy/);
    expect(existsSync(secret)).toBe(false);
  });

  test("agents without HTTP MCP get Helm through the stdio bridge", async () => {
    const stdio = startDaemon({ env: { PATH: BIN, HOME, MOCK_ACP_LOG: join(work, "stdio.log"), MOCK_ACP_HTTP: "0" } });
    const d = await stdio;
    try {
      const r = d.daemon.core.upsertRole({ role: roleTemplate("stdio-coder") }).role;
      const th = d.daemon.core.ensureRoleMainThread(r.id);
      const { runId } = await d.rpc("threads.send", { threadId: th.id, content: "hello" });
      expect((await d.daemon.runtime.waitForRun(runId)).status).toBe("completed");
      const log = readFileSync(join(work, "stdio.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Frame);
      const sn = log.find((f) => f.dir === "in" && f.m.method === "session/new");
      const server = sn?.m.params.mcpServers[0];
      expect(server).toMatchObject({ name: "helm", command: process.execPath });
      expect(server.args[0]).toMatch(/mcp-stdio-proxy\.ts$/);
      expect(server.env).toEqual(expect.arrayContaining([{ name: "HELM_MCP_URL", value: `${d.url}/mcp` }]));

      // And the bridge really forwards MCP over stdio to helmd.
      const env = Object.fromEntries(server.env.map((e: any) => [e.name, e.value]));
      const bridge = Bun.spawn([server.command, ...server.args], { env, stdin: "pipe", stdout: "pipe" });
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      bridge.stdin.end();
      const out = (await new Response(bridge.stdout).text()).trim().split("\n").map((l) => JSON.parse(l));
      expect(out[0].result.serverInfo.name).toBe("helmd");
      expect(out[1].result.tools.length).toBeGreaterThan(0);
    } finally {
      await d.stop();
    }
  });

  test("acp.discover reports installed harnesses, npx fallbacks and missing ones", async () => {
    const { agents } = DaemonSystemMethods["acp.discover"].output.parse(await t.rpc("acp.discover", { refresh: true }));
    const by = Object.fromEntries(agents.map((a) => [a.preset, a]));
    expect(by.opencode).toMatchObject({ installed: true, available: true, source: "path", command: join(BIN, "opencode"), args: ["acp"], version: "2.3.0" });
    expect(by["claude-acp"]).toMatchObject({ installed: false, available: true, source: "npx", args: ["-y", "@zed-industries/claude-agent-acp"] });
    expect(by["codex-acp"]).toMatchObject({ source: "npx", available: true });
    expect(by["gemini-acp"]).toMatchObject({ installed: false, available: false, args: ["--acp"] });
    expect(by["antigravity-acp"]).toMatchObject({ installed: false, available: false, command: "agy", args: ["acp"] });
    // Discovery is also usable directly.
    const direct = await discoverAcpAgents({ env: { PATH: BIN, HOME }, probeVersions: false });
    expect(direct.find((a) => a.preset === "opencode")?.version).toBeUndefined();
  });

  test("acp.discover prefers the native `codex` / `claude` CLIs over the ACP adapters and npx", async () => {
    const bin = join(work, "native-bin");
    mkdirSync(bin, { recursive: true });
    for (const [name, out] of [["codex", "codex-cli 0.176.0"], ["claude", "2.1.341 (Claude Code)"], ["npx", "11.0.0"], ["codex-acp", "codex-acp 0.9.0"]] as const) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho '${out}'\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const by = Object.fromEntries((await discoverAcpAgents({ env: { PATH: bin, HOME } })).map((a) => [a.preset, a]));
    // Native wins even over an installed `codex-acp` adapter binary.
    expect(by["codex-acp"]).toMatchObject({
      installed: true, available: true, source: "path", command: join(bin, "codex"), path: join(bin, "codex"),
      args: ["app-server", "--stdio"], version: "0.176.0", note: expect.stringContaining("Native Codex CLI"),
    });
    expect(by["claude-acp"]).toMatchObject({
      installed: true, available: true, source: "path", command: join(bin, "claude"), path: join(bin, "claude"),
      args: ["-p", "--output-format", "stream-json"], version: "2.1.341", note: expect.stringContaining("Native Claude Code CLI"),
    });
    // Without the native CLIs: the installed adapter binary, else npx.
    rmSync(join(bin, "codex"));
    rmSync(join(bin, "claude"));
    const fallback = Object.fromEntries((await discoverAcpAgents({ env: { PATH: bin, HOME }, probeVersions: false })).map((a) => [a.preset, a]));
    expect(fallback["codex-acp"]).toMatchObject({ installed: true, command: join(bin, "codex-acp"), args: [] });
    expect(fallback["codex-acp"]?.note).toBeUndefined();
    expect(fallback["claude-acp"]).toMatchObject({ installed: false, available: true, source: "npx", command: join(bin, "npx"), args: ["-y", "@zed-industries/claude-agent-acp"] });
  });

  test("direct-API providers are untouched and ACP roles never reach the LLM router", async () => {
    await expect(t.daemon.llm.complete({ config: role.modelConfig, system: "", messages: [], tools: [] })).rejects.toThrow(/ACP runner/);
    const builder = t.daemon.core.upsertRole({
      role: { ...roleTemplate("api-agent"), modelConfig: { provider: "anthropic", model: "claude-opus-5-5", apiKeyEnvOrRef: "env:ANTHROPIC_API_KEY" } },
    }).role;
    const th = t.daemon.core.ensureRoleMainThread(builder.id);
    const runId = await send(th.id, "hello api");
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
    expect(lastAgentMessage(th.id)?.content).toBe("ok");
  });
});

describe("stdio MCP bridge launch", () => {
  test("uses the sibling script from source and the embedded subcommand in a compiled binary", () => {
    const source = mcpStdioProxyLaunch(new URL("../acp/proxy-launch.ts", import.meta.url).href, "/usr/bin/bun");
    expect(source?.command).toBe("/usr/bin/bun");
    expect(source?.args[0]).toMatch(/mcp-stdio-proxy\.ts$/);
    expect(mcpStdioProxyLaunch("file:///$bunfs/root/helmd", "/opt/helm/helmd")).toEqual({ command: "/opt/helm/helmd", args: [MCP_STDIO_PROXY_COMMAND] });
    expect(isCompiledBinary("file:///B:/~BUN/root/helmd.exe")).toBe(true);
    expect(isCompiledBinary(import.meta.url)).toBe(false);
    expect(mcpStdioProxyLaunch(new URL("file:///nonexistent/helm/src/acp/runner.ts").href)).toBeUndefined();
  });
});

test("sets advertised ACP modes on new sessions according to Helm approval mode", async () => {
  const cases = [
    { approval: "open", shape: "config", expected: "full-access" },
    { approval: "open", shape: "legacy", expected: "auto" },
    { approval: "decision_model", shape: "config", expected: "auto" },
    { approval: "decision_model", shape: "legacy", expected: "auto" },
    { approval: "manual", shape: "config", expected: undefined },
    { approval: "manual", shape: "legacy", expected: undefined },
  ] as const;
  try {
    for (const { approval, shape, expected } of cases) {
      await t.rpc("policy.approval.set", { config: { mode: approval } });
      const template = roleTemplate(`mode-${approval.replace("_", "-")}-${shape}`);
      template.modelConfig.acpArgs = [MOCK_AGENT, `--test-modes=${shape}`];
      const { role: modeRole } = t.daemon.core.upsertRole({ role: template });
      const thread = t.daemon.core.createThread({ roleId: modeRole.id, kind: "side_chat", title: "Mode test" });
      const before = frames().length;
      expect((await t.daemon.runtime.waitForRun(await send(thread.id, "Hello"))).status).toBe("completed");
      const requests = frames().slice(before).filter(({ dir, m }) => dir === "in" &&
        (m.method === "session/set_mode" || (m.method === "session/set_config_option" && m.params.configId === "mode")));
      expect(requests).toHaveLength(expected ? 1 : 0);
      if (expected) {
        expect(requests[0]?.m).toMatchObject(shape === "config"
          ? { method: "session/set_config_option", params: { configId: "mode", value: expected } }
          : { method: "session/set_mode", params: { modeId: expected } });
      }
    }
  } finally {
    await t.rpc("policy.approval.set", { config: { mode: "manual" } });
  }
});

test("switching an agent's model mid-thread updates the live ACP session in-place without resetting it", async () => {
  const { role: switchRole } = t.daemon.core.upsertRole({ role: roleTemplate("model-switch") });
  const thread = t.daemon.core.createThread({ roleId: switchRole.id, kind: "side_chat", title: "Model switch" });

  expect((await t.daemon.runtime.waitForRun(await send(thread.id, "Turn one"))).status).toBe("completed");
  const firstSession = t.daemon.runtime.acp?.sessionInfo(thread.id);
  expect(firstSession).toBeDefined();

  // Switch model on the same harness; session should stay alive and call session/set_config_option in-place.
  const beforeSwitch = frames().length;
  const { id: _id, createdAt: _c, updatedAt: _u, ...template } = switchRole;
  t.daemon.core.upsertRole({ id: switchRole.id, role: { ...template, modelConfig: { ...template.modelConfig, model: "mock-small" } } });

  expect((await t.daemon.runtime.waitForRun(await send(thread.id, "Turn two"))).status).toBe("completed");
  const afterSession = t.daemon.runtime.acp?.sessionInfo(thread.id);
  expect(afterSession?.sessionId).toBe(firstSession?.sessionId);

  const switchFrames = frames().slice(beforeSwitch);
  expect(switchFrames.some(({ dir, m }) => dir === "in" && m.method === "session/new")).toBe(false);
  expect(switchFrames.some(({ dir, m }) => dir === "in" && m.method === "session/set_config_option" && m.params?.configId === "model" && m.params?.value === "mock-small")).toBe(true);
});
