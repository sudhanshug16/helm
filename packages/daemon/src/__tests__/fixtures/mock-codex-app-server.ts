#!/usr/bin/env bun
/**
 * A real `codex app-server`-shaped process for tests: JSON-RPC 2.0 over NDJSON
 * on stdio, using the method names / payloads verified against
 * `codex app-server generate-ts` (codex-cli 0.176.0). Every inbound frame is
 * appended to $MOCK_CODEX_LOG. Prompt keywords drive turn behavior:
 * PLAIN:<reply> (text only, no tools), APPROVE_CMD, APPROVE_FILE, SLOW (waits for `turn/interrupt`, or a
 * `turn/steer` that it answers with `steered: <text>`; SLOW NOSTEER rejects steering, SLOW COMMAND has one running), FAIL;
 * anything else streams a reply with reasoning, a command item, a plan, and usage.
 */
import { appendFileSync } from "node:fs";

type Msg = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: any; result?: any; error?: any };

const LOG = process.env.MOCK_CODEX_LOG;
const log = (dir: "in" | "out", m: unknown) => {
  if (LOG) appendFileSync(LOG, `${JSON.stringify({ dir, m })}\n`);
};
const send = (m: Msg) => {
  log("out", m);
  process.stdout.write(`${JSON.stringify(m)}\n`);
};
const notify = (method: string, params: unknown) => send({ jsonrpc: "2.0", method, params });
if (LOG) appendFileSync(LOG, `${JSON.stringify({ dir: "env", m: { pid: process.pid, HELM_TOKEN: process.env.HELM_TOKEN ?? null, HELM_CODEX_MCP_TOKEN: process.env.HELM_CODEX_MCP_TOKEN ?? null } })}\n`);

const pending = new Map<number | string, (m: Msg) => void>();
let nextOut = 1000;
const request = (method: string, params: unknown) =>
  new Promise<Msg>((resolve) => {
    const id = nextOut++;
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });

const MODELS = [
  { id: "mock-large", model: "mock-large", displayName: "Mock Large", description: "Big", hidden: false, isDefault: true, defaultReasoningEffort: "high",
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "high", description: "" }, { reasoningEffort: "ultra", description: "" }] },
  { id: "mock-small", model: "mock-small", displayName: "Mock Small", description: "", hidden: false, isDefault: false, defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "minimal", description: "" }, { reasoningEffort: "low", description: "" }, { reasoningEffort: "medium", description: "" }] },
  { id: "mock-secret", model: "mock-secret", displayName: "Hidden", description: "", hidden: true, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [] },
  { id: "mock-xl", model: "mock-xl", displayName: "Mock XL", description: "", hidden: false, isDefault: false, defaultReasoningEffort: "max",
    supportedReasoningEfforts: [{ reasoningEffort: "xhigh", description: "" }, { reasoningEffort: "max", description: "" }] },
];

let nextThread = 1;
let nextTurn = 1;
let nextItem = 1;
const threads = new Map<string, { model: string; effort: string; usage: number; active?: { id: string; interrupt: () => void; steer?: (text: string) => void } }>();

const turnObj = (id: string, status: string, items: unknown[] = [], error: unknown = null) => ({ id, status, items, error, itemsView: "full", clientTurnId: null, rootTurnId: null, startedAt: null, completedAt: null, durationMs: null });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runTurn(threadId: string, turnId: string, text: string): Promise<void> {
  const t = threads.get(threadId)!;
  const base = { threadId, turnId };
  const item = (type: string, extra: Record<string, unknown>) => ({ type, id: `item_${nextItem++}`, ...extra });
  const started = (it: unknown) => notify("item/started", { ...base, item: it, startedAtMs: Date.now() });
  const completed = (it: unknown) => notify("item/completed", { ...base, item: it, completedAtMs: Date.now() });
  const say = (msgText: string, chunks = [msgText]) => {
    const msg = item("agentMessage", { text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null });
    started(msg);
    for (const delta of chunks) notify("item/agentMessage/delta", { ...base, itemId: msg.id, delta });
    completed({ ...msg, text: msgText });
    return { ...msg, text: msgText };
  };
  const usage = (out: number) => {
    t.usage += out;
    notify("thread/tokenUsage/updated", {
      ...base,
      tokenUsage: {
        total: { totalTokens: 100 * t.usage + t.usage, inputTokens: 100 * t.usage, cachedInputTokens: 40 * t.usage, cacheWriteInputTokens: 0, outputTokens: t.usage, reasoningOutputTokens: 0 },
        last: { totalTokens: 101 * out, inputTokens: 100 * out, cachedInputTokens: 40 * out, cacheWriteInputTokens: 0, outputTokens: out, reasoningOutputTokens: 0 },
        modelContextWindow: 100000,
      },
    });
  };
  const finish = (status: string, items: unknown[] = [], error: unknown = null) => {
    t.active = undefined;
    notify("turn/completed", { threadId, turn: turnObj(turnId, status, items, error) });
  };
  notify("turn/started", { threadId, turn: turnObj(turnId, "inProgress") });

  const plain = text.indexOf("PLAIN:");
  if (plain >= 0) {
    // A text-only reply (no tools): everything after the marker, streamed in two chunks.
    const reply = text.slice(plain + "PLAIN:".length).trim();
    say(reply, [reply.slice(0, 3), reply.slice(3)]);
    usage(3);
    return finish("completed");
  }
  if (text.includes("SLOW")) {
    say("working", ["work", "ing"]);
    // Like codex-cli 0.180.0, an interrupt leaves it running: only `thread/backgroundTerminals/terminate` ends it.
    if (text.includes("COMMAND")) started(item("commandExecution", { command: "fetch-model big", cwd: "/repo", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, processId: "4711", source: "agent", pluginId: null, scriptPath: null }));
    const steerable = !text.includes("NOSTEER");
    const steered = await new Promise<string | undefined>((resolve) => (t.active = {
      id: turnId,
      interrupt: () => resolve(undefined),
      ...(steerable ? { steer: (s: string) => resolve(s) } : {}),
    }));
    if (steered === undefined) return finish("interrupted");
    // The steering input joins the live turn: answer it in the same turn.
    say(`steered: ${steered}`);
    usage(1);
    return finish("completed");
  }
  if (text.includes("INTERLEAVE")) {
    const first = say("Checking files.", ["Checking ", "files."]);
    const cmd = item("commandExecution", { command: "git status", cwd: "/repo", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, processId: null, source: "agent", pluginId: null, scriptPath: null });
    started(cmd);
    await sleep(5);
    completed({ ...cmd, status: "completed", aggregatedOutput: "clean\n", exitCode: 0, durationMs: 3 });
    const second = say("All clear.", ["All ", "clear."]);
    usage(4);
    return finish("completed", [first, second]);
  }
  if (text.includes("FAIL")) {
    notify("error", { ...base, willRetry: false, error: { message: "stream disconnected", codexErrorInfo: null, additionalDetails: null } });
    return finish("failed", [], { message: "stream disconnected", codexErrorInfo: null, additionalDetails: null });
  }
  if (text.includes("APPROVE_CMD") || text.includes("APPROVE_FORCE")) {
    const command = text.includes("APPROVE_FORCE") ? "git push --force origin feat/login" : "rm -rf build";
    const cmd = item("commandExecution", { command, cwd: "/repo", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, processId: null, source: "agent", pluginId: null, scriptPath: null });
    started(cmd);
    const res = await request("item/commandExecution/requestApproval", { ...base, kind: "command", itemId: cmd.id, startedAtMs: Date.now(), environmentId: null, command, cwd: "/repo", reason: "cleanup" });
    const decision = res.result?.decision;
    const ok = decision === "accept" || decision === "acceptForSession";
    completed({ ...cmd, status: ok ? "completed" : "declined", exitCode: ok ? 0 : null, aggregatedOutput: ok ? "" : null });
    say(`approval: ${JSON.stringify(decision)}`);
    usage(2);
    return finish("completed");
  }
  if (text.includes("APPROVE_FILE")) {
    const fc = item("fileChange", { changes: [{ path: "/repo/src/a.ts", kind: { type: "update", move_path: null }, diff: "@@" }], status: "inProgress" });
    started(fc);
    const res = await request("item/fileChange/requestApproval", { ...base, itemId: fc.id, startedAtMs: Date.now(), reason: null, grantRoot: null });
    const decision = res.result?.decision;
    completed({ ...fc, status: decision === "accept" || decision === "acceptForSession" ? "completed" : "declined" });
    say(`file: ${JSON.stringify(decision)}`);
    return finish("completed");
  }

  // Default: reasoning, plan, a shell command, then a streamed reply. The last agent message arrives without deltas.
  const reasoning = item("reasoning", { summary: [], content: [] });
  started(reasoning);
  completed(reasoning);
  notify("turn/plan/updated", { ...base, explanation: null, plan: [{ step: "Look around", status: "completed" }, { step: "Answer", status: "inProgress" }] });
  const cmd = item("commandExecution", { command: "ls -la", cwd: "/repo", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, processId: null, source: "agent", pluginId: null, scriptPath: null });
  started(cmd);
  await sleep(5);
  completed({ ...cmd, status: "completed", aggregatedOutput: "a.ts\nb.ts\n", exitCode: 0, durationMs: 3 });
  const first = say(`Hello from ${t.model}/${t.effort}`, ["Hello ", `from ${t.model}/${t.effort}`]);
  const silent = item("agentMessage", { text: "Done.", phase: "final_answer", moderation: null, memoryCitation: null, delivery: null, questions: null });
  usage(5);
  finish("completed", [first, silent]);
}

async function handle(m: Msg): Promise<void> {
  const { id, method, params } = m;
  const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });
  switch (method) {
    case "initialize":
      return reply({ userAgent: `mock-codex/0.176.0 (${params?.clientInfo?.name}; ${params?.clientInfo?.version})`, codexHome: "/tmp/mock-codex", platformFamily: "unix", platformOs: "linux" });
    case "initialized":
      return;
    case "model/list": {
      const start = params?.cursor ? Number(params.cursor) : 0;
      const data = MODELS.slice(start, start + 2);
      return reply({ data, nextCursor: start + 2 < MODELS.length ? String(start + 2) : null });
    }
    case "thread/start":
    case "thread/resume": {
      let threadId: string;
      if (method === "thread/resume") {
        threadId = params.threadId;
        if (!threads.has(threadId)) return fail(-32600, `no rollout found for thread id ${threadId}`);
      } else {
        threadId = `cthr_${nextThread++}`;
        threads.set(threadId, { model: params?.model ?? "mock-large", effort: "high", usage: 0 });
      }
      const t = threads.get(threadId)!;
      if (params?.model) t.model = params.model;
      notify("thread/started", { thread: { id: threadId } });
      return reply({ thread: { id: threadId }, model: t.model, modelProvider: "openai", serviceTier: null, cwd: params?.cwd, approvalPolicy: params?.approvalPolicy ?? "on-request", approvalsReviewer: "user",
        sandbox: { type: params?.sandbox === "danger-full-access" ? "dangerFullAccess" : "workspaceWrite" }, reasoningEffort: t.effort, disabledPluginIds: [], instructionSources: [] });
    }
    case "thread/unsubscribe":
      return reply({ status: "unsubscribed" });
    case "config/read":
      // A user `~/.codex/config.toml` with MCP servers (internal completions must disable them by name).
      return reply({ config: { mcp_servers: { deepwiki: { url: "https://mcp.deepwiki.com/mcp", enabled: true }, node_repl: { command: "node", enabled: true } } }, origins: {}, layers: null });
    case "turn/start": {
      const t = threads.get(params?.threadId);
      if (!t) return fail(-32600, "thread not found");
      if (params.model) t.model = params.model;
      if (params.effort) t.effort = params.effort;
      const turnId = `turn_${nextTurn++}`;
      reply({ turn: turnObj(turnId, "inProgress") });
      const text = (params.input ?? []).map((i: any) => (i.type === "text" ? i.text : "")).join("\n");
      void runTurn(params.threadId, turnId, text);
      return;
    }
    case "turn/steer": {
      const t = threads.get(params?.threadId);
      if (!t?.active) return fail(-32600, "no active turn to steer");
      if (t.active.id !== params.expectedTurnId) return fail(-32600, `expected turn ${params.expectedTurnId} but active turn is ${t.active.id}`);
      if (!t.active.steer) return send({ jsonrpc: "2.0", id, error: { code: -32600, message: "active turn is not steerable", data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "review" } } } } });
      const text = (params.input ?? []).map((i: any) => (i.type === "text" ? i.text : "")).join("\n");
      reply({ turnId: t.active.id });
      t.active.steer(text);
      return;
    }
    case "thread/backgroundTerminals/terminate":
      return reply({ terminated: true });
    case "turn/interrupt": {
      const t = threads.get(params?.threadId);
      if (!t?.active || t.active.id !== params.turnId) return fail(-32600, "no active turn to interrupt");
      reply({});
      t.active.interrupt();
      return;
    }
    default:
      if (id !== undefined) return fail(-32601, `Method not found: ${method}`);
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const m = JSON.parse(line) as Msg;
    log("in", m);
    if (m.method === undefined && m.id !== undefined) {
      pending.get(m.id)?.(m);
      pending.delete(m.id);
      continue;
    }
    void handle(m);
  }
});
process.stdin.on("end", () => process.exit(0));
