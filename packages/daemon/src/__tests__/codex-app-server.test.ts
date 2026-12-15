import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import {
  ACP_DEFAULT_ALLOWED_TOOLS,
  DEFAULT_RISK_VERDICTS,
  type AgentRole,
  type AgentRoleTemplate,
  type HelmStreamEvent,
  type Thread,
} from "@helm/protocol";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_MCP_TOKEN_ENV,
  CodexAppServerProcess,
  CodexAppServerRunner,
  codexApprovalFor,
  describeItem,
  parseCodexModelList,
  probeCodexAppServerModels,
} from "../acp/codex-app-server";
import type { AcpTurnResult } from "../acp/runner";
import type { CompleteInput } from "../agents/runtime";
import { AuthorizationJudge, type AuthzJudgeReply } from "../policy/authz-judge";
import { EventHub } from "../stream/event-hub";
import { silentLogger } from "../util/log";
import { until } from "./helpers";

const MOCK = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
const work = mkdtempSync(join(tmpdir(), "helm-codex-"));
const LOG = join(work, "codex.log");

type Frame = { dir: "in" | "out" | "env"; m: { id?: number | string; method?: string; params?: any; result?: any; error?: any; [k: string]: any } };
const frames = (path = LOG): Frame[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Frame)
    : [];
const inbound = (method: string) => frames().filter((f) => f.dir === "in" && f.m.method === method);

const core = new HelmCore();
const hub = new EventHub();
const events: HelmStreamEvent[] = [];
hub.subscribe((f) => events.push(f.event));
// Run telemetry (`run.updated`) is a core event; the daemon forwards it to the hub.
core.subscribe((e) => events.push(e));
/** What the fake `authz_judge` completion answers, and every request it saw. */
let judgeReply: AuthzJudgeReply = { verdict: "needs_confirmation", basis: "none", reason: "no go-ahead in chat" };
const judgeCalls: CompleteInput<unknown>[] = [];
const authz = new AuthorizationJudge({
  core,
  logger: silentLogger,
  complete: (async (input: CompleteInput<unknown>) => {
    judgeCalls.push(input);
    return { text: JSON.stringify(judgeReply), json: judgeReply, runId: "run_x", threadId: "thr_x", backend: "cloud", harness: "test", model: "fast" };
  }) as never,
});
let runner: CodexAppServerRunner;
let role: AgentRole;

const roleTemplate = (slug: string): AgentRoleTemplate => ({
  slug,
  name: "Codex Coder",
  description: "Native Codex",
  kind: "permanent",
  defaultDomain: "engineering",
  systemInstructions: "You are a careful coding agent.",
  modelConfig: { provider: "acp", model: "mock-large", acpPreset: "codex-acp", acpCwd: work },
  allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
  allowedMcpServers: [],
  policyProfile: {
    name: slug,
    defaults: { ...DEFAULT_RISK_VERDICTS },
    rules: [{ id: "codex-exec-ask", description: "Shell commands need approval.", toolPattern: "acp.execute", verdict: "needs_approval" }],
  },
  autoArchiveSideChats: true,
  isDefaultPack: false,
});

const toolEvents = (runId: string) =>
  events.filter((e): e is Extract<HelmStreamEvent, { type: "message.tool_call" }> => e.type === "message.tool_call" && e.runId === runId);

function newThread(): Thread {
  return core.createThread({ roleId: role.id, title: "codex" });
}

function startTurn(thread: Thread, content: string, r: AgentRole = role): { runId: string; done: Promise<AcpTurnResult> } {
  core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content, wake: false });
  const run = core.startRun({ agentId: r.id, threadId: thread.id, targetPodId: core.podId });
  const history = core.threads.transcript(thread.id);
  const done = runner.runTurn({ run, role: r, thread, history, system: "HELM SYSTEM PROMPT", requester: { type: "owner", id: "owner", name: "Owner" } });
  return { runId: run.id, done };
}

const turnStarts = () => inbound("turn/start");
const lastTurnText = () => (turnStarts().at(-1)?.m.params.input ?? []).map((i: any) => i.text).join("\n");

beforeAll(() => {
  role = core.upsertRole({ role: roleTemplate("codex-coder") }).role;
  runner = new CodexAppServerRunner({
    core,
    hub,
    logger: silentLogger,
    mcpUrl: () => "http://127.0.0.1:9/mcp",
    ownerToken: "owner-secret",
    clientVersion: "9.9.9-test",
    env: { PATH: process.env.PATH, HOME: work, MOCK_CODEX_LOG: LOG, HELM_TOKEN: "must-not-leak" },
    authz,
    command: process.execPath,
    args: [MOCK],
    cancelGraceMs: 3000,
  });
  runner.start();
});

afterAll(() => {
  runner?.stop();
  core.close();
  rmSync(work, { recursive: true, force: true });
});

describe("codex app-server model discovery", () => {
  test("probe pages through model/list and maps models, default, and efforts", async () => {
    const probeLog = join(work, "probe.log");
    const res = await probeCodexAppServerModels({ env: { PATH: process.env.PATH, MOCK_CODEX_LOG: probeLog }, clientVersion: "9.9.9-test", command: process.execPath, args: [MOCK], cwd: work });
    expect(res.models).toEqual([
      { id: "mock-large", name: "Mock Large", description: "Big", efforts: ["low", "high"] },
      { id: "mock-small", name: "Mock Small", efforts: ["low", "medium"] },
      { id: "mock-xl", name: "Mock XL", efforts: ["xhigh", "max"] },
    ]);
    expect(res).toMatchObject({ defaultModelId: "mock-large", efforts: ["low", "high"], defaultEffort: "high", label: "Codex" });
    const calls = frames(probeLog).filter((f) => f.dir === "in");
    expect(calls.map((f) => f.m.method)).toEqual(["initialize", "initialized", "model/list", "model/list"]);
    expect(calls[0]!.m.params.clientInfo).toMatchObject({ name: "helm", version: "9.9.9-test" });
    expect(calls[3]!.m.params).toEqual({ cursor: "2" });
  });

  test("without a default model, efforts are the union across models", () => {
    const parsed = parseCodexModelList([
      { id: "a", model: "a", displayName: "A", description: "", hidden: false, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }] },
      { id: "b", model: "b", displayName: "", description: "", hidden: false, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "none", description: "" }] },
    ]);
    expect(parsed).toEqual({ models: [{ id: "a", name: "A", efforts: ["medium"] }, { id: "b", name: "b", efforts: ["none"] }], efforts: ["none", "medium"] });
  });

  test("raw client: requests, notifications, and server-request errors over NDJSON", async () => {
    const proc = new CodexAppServerProcess({ command: process.execPath, args: [MOCK], cwd: work, env: { PATH: process.env.PATH } });
    try {
      const init = await proc.initialize("1.0.0");
      expect(init.userAgent).toContain("helm; 1.0.0");
      await expect(proc.request("nope/method", {})).rejects.toThrow(/Method not found/);
    } finally {
      proc.kill();
      await proc.exited;
    }
    await expect(proc.request("model/list", {})).rejects.toThrow(/not running/);
  });

  test("Codex runs with full access (Helm's authorization gate judges any approval it raises)", () => {
    expect(codexApprovalFor()).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" } });
    expect(describeItem({ type: "fileChange", id: "x", changes: [{ path: "/a", kind: { type: "delete" } }], status: "declined" })).toMatchObject({ tool: "acp.delete", target: "/a", status: "blocked" });
    expect(describeItem({ type: "agentMessage", id: "y", text: "hi" })).toBeUndefined();
  });
});

describe("CodexAppServerRunner", () => {
  let thread: Thread;

  test("first turn: initialize → thread/start → turn/start, streams deltas + tool calls, returns the reply", async () => {
    thread = newThread();
    const { runId, done } = startTurn(thread, "hello codex");
    const res = await done;
    expect(res).toMatchObject({ stopReason: "end_turn", text: "Hello from mock-large/high\n\nDone." });

    const deltas = events.filter((e): e is Extract<HelmStreamEvent, { type: "message.delta" }> => e.type === "message.delta" && e.runId === runId);
    expect(deltas.map((d) => d.delta).join("")).toBe(res.text);
    expect(new Set(deltas.map((d) => d.messageId))).toEqual(new Set([res.messageId]));
    expect(deltas.every((d) => d.threadId === thread.id)).toBe(true);

    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ tool: "acp.execute", status: "succeeded", input: { title: "ls -la" }, output: { exitCode: 0, output: "a.ts\nb.ts\n" } });
    const summaries = events.flatMap((e) => (e.type === "run.updated" && e.run.id === runId && e.run.summary ? [e.run.summary] : []));
    expect(summaries).toEqual(expect.arrayContaining(["Thinking…", "Plan 1/2: Answer", "⚙ ls -la"]));
    expect(core.runs.get(runId)).toMatchObject({ inputTokens: 300, cachedTokens: 200, outputTokens: 5 });

    const init = inbound("initialize")[0]!.m.params;
    expect(init).toMatchObject({ clientInfo: { name: "helm", version: "9.9.9-test" }, capabilities: { experimentalApi: false } });
    expect(inbound("initialized")).toHaveLength(1);
    const start = inbound("thread/start")[0]!.m.params;
    expect(start).toMatchObject({ cwd: work, model: "mock-large", approvalPolicy: "never", sandbox: "danger-full-access" });
    expect(start.developerInstructions).toContain("HELM SYSTEM PROMPT");
    expect(start.config["mcp_servers.helm"]).toEqual({
      url: "http://127.0.0.1:9/mcp",
      bearer_token_env_var: CODEX_MCP_TOKEN_ENV,
      http_headers: { "X-Helm-Role": "codex-coder", "X-Helm-Thread": thread.id },
    });
    expect(JSON.stringify(start)).not.toContain("owner-secret");
    const ts = turnStarts().at(-1)!.m.params;
    expect(ts).toMatchObject({ threadId: runner.sessionInfo(thread.id)!.sessionId, model: "mock-large" });
    expect(ts.input[0]).toMatchObject({ type: "text", text_elements: [] });
    expect(ts.input[0].text).toContain(`## Thread ${thread.id}`);
    expect(ts.input[0].text).toContain("hello codex");

    // The owner token reaches Codex only via its env; Helm's own secrets are stripped.
    const env = frames().find((f) => f.dir === "env")!.m;
    expect(env).toMatchObject({ HELM_TOKEN: null, HELM_CODEX_MCP_TOKEN: "owner-secret" });
  });

  test("follow-up turn reuses the live Codex thread and switches model + effort on turn/start", async () => {
    const before = runner.sessionInfo(thread.id)!;
    const switched = { ...role, modelConfig: { ...role.modelConfig, model: "mock-small", effort: "low" as const } };
    const res = await startTurn(thread, "and again", switched).done;
    expect(res.text).toStartWith("Hello from mock-small/low");
    expect(runner.sessionInfo(thread.id)).toEqual(before);
    expect(inbound("thread/start")).toHaveLength(1);
    expect(inbound("initialize")).toHaveLength(1);
    const ts = turnStarts().at(-1)!.m.params;
    expect(ts).toMatchObject({ threadId: before.sessionId, model: "mock-small", effort: "low" });
    expect(lastTurnText()).not.toContain("## Thread");
    expect(lastTurnText()).not.toContain("hello codex");
    expect(lastTurnText()).toContain("and again");
  });

  test("normal-impact command approvals run at once, without the judge (never widened to the session)", async () => {
    judgeCalls.length = 0;
    const res = await startTurn(newThread(), "APPROVE_CMD please").done;
    expect(res.text).toBe('approval: "accept"');
    expect(res.toolCalls[0]).toMatchObject({ tool: "acp.execute", status: "succeeded" });
    expect(judgeCalls).toHaveLength(0);
  });

  test("a high-impact command without a go-ahead is declined with an ask-in-chat instruction (no decision, never parked)", async () => {
    judgeCalls.length = 0;
    judgeReply = { verdict: "needs_confirmation", basis: "none", reason: "no go-ahead in chat" };
    const { runId, done } = startTurn(newThread(), "APPROVE_FORCE please");
    const res = await done;
    expect(res.text).toBe('approval: "decline"');
    expect(res.toolCalls[0]).toMatchObject({ tool: "acp.execute", status: "blocked" });
    expect(res.toolCalls[0]!.error).toMatch(/Ask the user plainly in chat/);
    expect(judgeCalls).toHaveLength(1);
    expect(judgeCalls[0]).toMatchObject({ purpose: "authz_judge", model: "fast", tools: [] });
    expect(judgeCalls[0]!.user).toContain("git.force_push");
    expect(judgeCalls[0]!.user).toContain("feat/login");
    expect(core.listDecisions({}).items).toHaveLength(0);
    expect(events.some((e) => e.type === "run.updated" && e.run.id === runId && e.run.status === "waiting_decision")).toBe(false);
    expect(core.authzAudit.list({ runId })[0]).toMatchObject({ verdict: "needs_confirmation", actionKey: "git.force_push", target: "feat/login" });
  });

  test("an explicit go-ahead in chat lets the judge allow the high-impact command", async () => {
    judgeReply = { verdict: "allow", basis: "chat_explicit", reason: "owner said go ahead" };
    const res = await startTurn(newThread(), "APPROVE_FORCE yes, go ahead and force-push feat/login").done;
    expect(res.text).toBe('approval: "accept"');
    judgeReply = { verdict: "needs_confirmation", basis: "none", reason: "no go-ahead in chat" };
  });

  test("a matching allow habit skips the judge", async () => {
    const habit = core.habits.upsert({ actionKey: "git.force_push", targetPattern: "feat/*", contextSummary: "Force-push feature branches", stance: "allow" });
    judgeCalls.length = 0;
    const res = await startTurn(newThread(), "APPROVE_FORCE please").done;
    expect(res.text).toBe('approval: "accept"');
    expect(judgeCalls).toHaveLength(0);
    core.habits.delete(habit.id);
  });

  test("tool items stream live as message.tool_call under the turn's message id (running → succeeded)", async () => {
    const { runId, done } = startTurn(newThread(), "hello codex");
    const res = await done;
    const live = toolEvents(runId);
    expect(live.map((e) => e.toolCall.status)).toEqual(["running", "succeeded"]);
    expect(new Set(live.map((e) => e.messageId))).toEqual(new Set([res.messageId]));
    expect(live[0]!.toolCall).toMatchObject({ tool: "acp.execute", input: { title: "ls -la" } });
    expect(live.at(-1)!.toolCall).toEqual(res.toolCalls[0]!);
  });

  test("file change approvals inside the project are normal (allowed without the judge)", async () => {
    const res = await startTurn(newThread(), "APPROVE_FILE now").done;
    expect(res.text).toBe('file: "accept"');
    expect(res.toolCalls[0]).toMatchObject({ tool: "acp.edit", input: { title: "Edit /repo/src/a.ts" }, status: "succeeded" });
  });

  test("cancel(runId) sends turn/interrupt and resolves as cancelled", async () => {
    const t = newThread();
    const { runId, done } = startTurn(t, "SLOW job");
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === runId));
    expect(runner.cancel(runId)).toBe(true);
    expect(runner.cancel(runId)).toBe(false);
    const res = await done;
    expect(res.stopReason).toBe("cancelled");
    const interrupt = inbound("turn/interrupt").at(-1)!.m.params;
    expect(interrupt).toEqual({ threadId: runner.sessionInfo(t.id)!.sessionId, turnId: expect.stringMatching(/^turn_/) });
    // The Codex thread stays usable.
    expect((await startTurn(t, "next").done).stopReason).toBe("end_turn");
  });

  test("a failed turn rejects with Codex's error", async () => {
    await expect(startTurn(newThread(), "FAIL now").done).rejects.toThrow(/Codex: stream disconnected/);
  });

  test("after the app-server dies, the next turn resumes (or restarts) the thread", async () => {
    const t = newThread();
    await startTurn(t, "first").done;
    const { pid, sessionId } = runner.sessionInfo(t.id)!;
    process.kill(pid);
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    await Bun.sleep(20);
    const res = await startTurn(t, "second").done;
    expect(res.stopReason).toBe("end_turn");
    expect(inbound("thread/resume").at(-1)!.m.params).toMatchObject({ threadId: sessionId, excludeTurns: true });
    // The mock keeps no rollouts across restarts, so Helm falls back to a fresh thread with the full history.
    const info = runner.sessionInfo(t.id)!;
    expect(info.pid).not.toBe(pid);
    expect(lastTurnText()).toContain(`## Thread ${t.id}`);
    expect(lastTurnText()).toContain("first");
  });

  test("dropSession unloads the Codex thread", async () => {
    const t = newThread();
    await startTurn(t, "hi").done;
    const { sessionId } = runner.sessionInfo(t.id)!;
    expect(runner.hasSession(t.id)).toBe(true);
    runner.dropSession(t.id);
    expect(runner.hasSession(t.id)).toBe(false);
    await until(() => inbound("thread/unsubscribe").some((f) => f.m.params.threadId === sessionId));
  });
});
