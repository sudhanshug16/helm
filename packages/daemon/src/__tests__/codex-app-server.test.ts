import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import {
  ACP_DEFAULT_ALLOWED_TOOLS,
  DEFAULT_RISK_VERDICTS,
  type AgentRole,
  type AgentRoleTemplate,
  type ApprovalMode,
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
import type { DecisionGateRequest, DecisionGateResult, DecisionModelGate } from "../policy/decision-model";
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

let mode: ApprovalMode = "open";
/** Same verdict semantics as `DecisionModelGate.evaluate` for open / manual modes. */
const gate = {
  getConfig: () => ({ mode }),
  evaluate: async (req: DecisionGateRequest): Promise<DecisionGateResult> => {
    if (req.baseVerdict === "deny") return { action: "deny", reason: req.reason, mode, judged: false };
    if (mode === "open") return { action: "allow", reason: "automatic open approval mode", mode, judged: false };
    return { action: req.baseVerdict === "needs_approval" ? "ask_owner" : "allow", reason: req.reason, mode, judged: false };
  },
} as unknown as DecisionModelGate;

const core = new HelmCore();
const hub = new EventHub();
const events: HelmStreamEvent[] = [];
hub.subscribe((f) => events.push(f.event));
// Run telemetry (`run.updated`) is a core event; the daemon forwards it to the hub.
core.subscribe((e) => events.push(e));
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
    decisionGate: gate,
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

  test("approval mode maps onto Codex approval policy + sandbox", () => {
    expect(codexApprovalFor("open")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" } });
    expect(codexApprovalFor("manual")).toMatchObject({ approvalPolicy: "untrusted", sandbox: "workspace-write" });
    expect(codexApprovalFor("decision_model")).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write" });
    expect(describeItem({ type: "fileChange", id: "x", changes: [{ path: "/a", kind: { type: "delete" } }], status: "declined" })).toMatchObject({ tool: "acp.delete", target: "/a", status: "blocked" });
    expect(describeItem({ type: "agentMessage", id: "y", text: "hi" })).toBeUndefined();
  });
});

describe("CodexAppServerRunner", () => {
  let thread: Thread;

  test("first turn: initialize → thread/start → turn/start, streams deltas + tool calls, returns the reply", async () => {
    mode = "open";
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

  test("open mode auto-approves command requests for the session", async () => {
    mode = "open";
    const res = await startTurn(newThread(), "APPROVE_CMD please").done;
    expect(res.text).toBe('approval: "acceptForSession"');
    expect(res.toolCalls[0]).toMatchObject({ tool: "acp.execute", status: "succeeded" });
  });

  test("manual mode opens a Decision Inbox request and resumes on decision.resolved", async () => {
    mode = "manual";
    const t = newThread();
    const { runId, done } = startTurn(t, "APPROVE_CMD please");
    const decision = await until(() => core.listDecisions({ status: ["pending"] }).items.find((d) => d.runId === runId));
    expect(decision).toMatchObject({ actionTool: "acp.execute", actionTarget: "rm -rf build", threadId: t.id });
    expect(runner.ownsDecision(decision.id)).toBe(true);
    expect(core.runs.get(runId)?.status).toBe("waiting_decision");
    expect(inbound("thread/start").at(-1)!.m.params).toMatchObject({ approvalPolicy: "untrusted", sandbox: "workspace-write" });
    core.resolveDecision(decision.id, { kind: "approve_once" });
    const res = await done;
    expect(res.text).toBe('approval: "accept"');
    expect(res.toolCalls[0]).toMatchObject({ status: "succeeded", decisionId: decision.id });
    expect(core.runs.get(runId)?.status).toBe("running");
  });

  test("manual mode: a denied decision declines the action", async () => {
    mode = "manual";
    const { runId, done } = startTurn(newThread(), "APPROVE_CMD please");
    const decision = await until(() => core.listDecisions({ status: ["pending"] }).items.find((d) => d.runId === runId));
    core.resolveDecision(decision.id, { kind: "deny" });
    const res = await done;
    expect(res.text).toBe('approval: "decline"');
    expect(res.toolCalls[0]).toMatchObject({ status: "blocked", decisionId: decision.id });
  });

  test("tool items stream live as message.tool_call under the turn's message id (running → succeeded)", async () => {
    mode = "open";
    const { runId, done } = startTurn(newThread(), "hello codex");
    const res = await done;
    const live = toolEvents(runId);
    expect(live.map((e) => e.toolCall.status)).toEqual(["running", "succeeded"]);
    expect(new Set(live.map((e) => e.messageId))).toEqual(new Set([res.messageId]));
    expect(live[0]!.toolCall).toMatchObject({ tool: "acp.execute", input: { title: "ls -la" } });
    expect(live.at(-1)!.toolCall).toEqual(res.toolCalls[0]!);
  });

  test("manual mode: the call streams as blocked while its decision is open, then resumes running and completes", async () => {
    mode = "manual";
    const { runId, done } = startTurn(newThread(), "APPROVE_CMD please");
    const decision = await until(() => core.listDecisions({ status: ["pending"] }).items.find((d) => d.runId === runId));
    const blocked = await until(() => toolEvents(runId).find((e) => e.toolCall.status === "blocked"));
    expect(blocked.toolCall).toMatchObject({ tool: "acp.execute", decisionId: decision.id });
    core.resolveDecision(decision.id, { kind: "approve_once" });
    const res = await done;
    expect(toolEvents(runId).map((e) => e.toolCall.status)).toEqual(["running", "blocked", "running", "succeeded"]);
    expect(toolEvents(runId).every((e) => e.messageId === res.messageId)).toBe(true);
  });

  test("file change approvals reuse the item's paths for policy (allowed without a decision)", async () => {
    mode = "manual";
    const res = await startTurn(newThread(), "APPROVE_FILE now").done;
    expect(res.text).toBe('file: "accept"');
    expect(res.toolCalls[0]).toMatchObject({ tool: "acp.edit", input: { title: "Edit /repo/src/a.ts" }, status: "succeeded" });
  });

  test("approval mode changes mid-thread are pushed on the next turn/start", async () => {
    // `thread` started in open mode; the pod switched to manual since.
    mode = "manual";
    await startTurn(thread, "mode switch").done;
    expect(turnStarts().at(-1)!.m.params).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "workspaceWrite", networkAccess: false } });
    await startTurn(thread, "same mode").done;
    expect(turnStarts().at(-1)!.m.params.approvalPolicy).toBeUndefined();
    mode = "open";
    await startTurn(thread, "back to open").done;
    expect(turnStarts().at(-1)!.m.params).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  });

  test("cancel(runId) sends turn/interrupt and resolves as cancelled", async () => {
    mode = "open";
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
