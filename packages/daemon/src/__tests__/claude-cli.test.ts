import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { AgentRole, AgentRun, HelmStreamEvent, Thread, ThreadMessage } from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClaudeCliArgs,
  ClaudeCliRunner,
  parseClaudeHelpEfforts,
  parseClaudeStreamLine,
  probeClaudeCliModels,
} from "../acp/claude-cli";
import type { AcpTurnInput } from "../acp/runner";
import { silentLogger } from "../util/log";
import { ownAccess, until } from "./helpers";

const work = mkdtempSync(join(tmpdir(), "helm-claude-cli-"));
const BIN = join(work, "bin");
const LOG = join(work, "calls.jsonl");
const MOCK = join(work, "mock-claude.ts");
const CLAUDE = join(BIN, "claude");
const SESSION = "5b0c1f43-2b6f-4a9e-9d58-0c1f2b6f4a9e";

/** A fake `claude` speaking the real `-p --output-format stream-json --verbose --include-partial-messages` protocol. */
const MOCK_SRC = String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "--version") { console.log("2.1.341 (Claude Code)"); process.exit(0); }
if (args[0] === "--help") {
  console.log("Options:\n  --effort <level>                      Effort level for the current session\n                                        (low, medium, high, xhigh, max)\n  --model <model>  Model");
  process.exit(0);
}
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const nextMessage = async () => { const { value, done } = await input.next(); return done ? undefined : JSON.parse(value); };
const stdin = (await nextMessage()).message.content[0].text;
const mcpPath = opt("--mcp-config");
const mcp = mcpPath && existsSync(mcpPath) ? JSON.parse(readFileSync(mcpPath, "utf8")) : null;
appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify({ args, stdin, mcpPath, mcp, cwd: process.cwd(), pid: process.pid, helmToken: process.env.HELM_OWNER_TOKEN ?? null, env: process.env }) + "\n");
const mode = process.env.MOCK_CLAUDE_MODE ?? "normal";
const resume = opt("--resume");
const sid = resume ?? opt("--session-id") ?? "${SESSION}";
const out = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: sid }) + "\n");
if (resume && mode === "missing-late") await nextMessage();
if (resume && (mode.startsWith("missing") || resume === "gone")) {
  process.stderr.write("No conversation found with session ID: " + resume + "\n");
  out({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: " + resume], startup_failure_reason: "resume_target_not_found", total_cost_usd: 0 });
  process.exit(1);
}
// MOCK_CLAUDE_COST is what this turn really costs. Like the real CLI, 2.1.277+ adds the total saved for a resumed session.
const version = process.env.MOCK_CLAUDE_VERSION;
const ledger = process.env.MOCK_CLAUDE_LEDGER;
const saved = ledger && existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")) : {};
const restored = resume && version !== "2.1.276" ? saved[sid] ?? 0 : 0;
const cost = Number(process.env.MOCK_CLAUDE_COST ?? 0.0123);
const total = cost ? restored + cost : 0;
if (ledger && total) writeFileSync(ledger, JSON.stringify({ ...saved, [sid]: total }));
out({ type: "system", subtype: "init", ...(version ? { claude_code_version: version } : {}), model: opt("--model") ?? "claude-sonnet-5-5", tools: [], mcp_servers: [{ name: "helm", status: "connected" }] });
if (mode === "hang") {
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Working" } } });
  if (process.env.MOCK_CLAUDE_IGNORE_SIGINT) process.on("SIGINT", () => {});
  setInterval(() => {}, 1000);
} else if (mode === "silent") {
  setInterval(() => {}, 1000);
} else if (mode === "background") {
  out({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "toolu_bg", name: "Bash", input: { command: "serve app", run_in_background: true } }] } });
  out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] });
  out({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_bg" });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bg", content: "started" }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "It serves.", total_cost_usd: 0 });
  const more = await nextMessage();
  if (more && process.env.MOCK_CLAUDE_REFUSE_MORE) {
    out({ ...more, isReplay: true });
    out({ type: "result", subtype: "success", is_error: true, result: "API Error: 403 This provider is not allowed for your account", total_cost_usd: 0 });
    await nextMessage();
  } else if (more && process.env.MOCK_CLAUDE_TOOL) {
    out({ type: "system", subtype: "init", model: opt("--model") ?? "claude-sonnet-5-5" });
    out({ ...more, isReplay: true });
    out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null });
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me check." } }, parent_tool_use_id: null });
    out({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Let me check." }, { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "git status" } }] }, parent_tool_use_id: null });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "clean" }] }, parent_tool_use_id: null });
    out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null });
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "All clean." } }, parent_tool_use_id: null });
    out({ type: "result", subtype: "success", is_error: false, result: "All clean.", total_cost_usd: 0 });
    await nextMessage();
  }
} else if (mode === "echo" || mode === "missing-late") {
  for (let text = stdin; ; ) {
    out({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "got " + text.split(" ").at(-1) }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 });
    const more = await nextMessage();
    if (!more) break;
    out({ ...more, isReplay: true });
    text = more.message.content[0].text;
  }
} else if (mode === "refused-late") {
  // The login is refused only after a message more; with MOCK_CLAUDE_TOOL, after a command too.
  if (process.env.MOCK_CLAUDE_TOOL) {
    out({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "deploy app" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "deployed" }] } });
  }
  out({ ...await nextMessage(), isReplay: true });
  out({ type: "result", subtype: "success", is_error: true, result: "Invalid API key · Please run /login", total_cost_usd: 0 });
} else if (mode === "error") {
  out({ type: "result", subtype: "success", is_error: true, result: "Invalid API key · Please run /login", total_cost_usd: process.env.MOCK_CLAUDE_COST ? total : 0 });
} else {
  const ev = (event) => out({ type: "stream_event", event, parent_tool_use_id: null });
  ev({ type: "message_start", message: { id: "msg_1", role: "assistant", content: [] } });
  ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me " } });
  ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "check." } });
  ev({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } });
  out({ type: "assistant", message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "Let me check." }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "git status" } }] }, parent_tool_use_id: null });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "On branch main", is_error: false }] }, parent_tool_use_id: null });
  // A subagent's chatter must not leak into the thread.
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUBAGENT" } }, parent_tool_use_id: "toolu_1" });
  ev({ type: "message_start", message: { id: "msg_2", role: "assistant", content: [] } });
  ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "All clean." } });
  out({ type: "assistant", message: { id: "msg_2", role: "assistant", content: [{ type: "text", text: "All clean." }] }, parent_tool_use_id: null });
  out({ type: "result", subtype: "success", is_error: false, result: "All clean.", stop_reason: "end_turn", total_cost_usd: total, usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 20 } });
}
`;

mkdirSync(BIN, { recursive: true });
writeFileSync(MOCK, MOCK_SRC);
writeFileSync(CLAUDE, `#!/bin/sh\nexec "${process.execPath}" "${MOCK}" "$@"\n`);
chmodSync(CLAUDE, 0o755);

afterAll(() => rmSync(work, { recursive: true, force: true }));

type Call = { args: string[]; stdin: string; mcpPath: string; mcp: any; cwd: string; pid: number; helmToken: string | null; env: Record<string, string> };
const calls = (): Call[] => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const argOf = (c: Call, name: string) => {
  const i = c.args.indexOf(name);
  return i >= 0 ? c.args[i + 1] : undefined;
};

/* ------------------------------ fake core / hub ------------------------------ */

function harness(env: Record<string, string> = {}, extra: { cancelGraceMs?: number } = {}) {
  const runs = new Map<string, AgentRun>();
  const statuses: { id: string; status: string; summary?: string }[] = [];
  const tokens: { id: string; delta: any }[] = [];
  const events: HelmStreamEvent[] = [];
  const core = {
    podId: "pod_1",
    runs: { get: (id: string) => runs.get(id) },
    listActiveRuns: () => [...runs.values()].filter((run) => run.status === "queued" || run.status === "running"),
    updateRunStatus(id: string, status: AgentRun["status"], patch: { summary?: string } = {}) {
      const r = runs.get(id)!;
      runs.set(id, { ...r, status });
      statuses.push({ id, status, ...(patch.summary ? { summary: patch.summary } : {}) });
      return runs.get(id);
    },
    updateRunTokens(id: string, delta: unknown) {
      tokens.push({ id, delta });
      return runs.get(id);
    },
    subscribe: () => () => {},
    getThread: () => undefined,
    startRun: () => undefined,
  };
  const cliEnv: Record<string, string> = { PATH: BIN, HOME: work, MOCK_CLAUDE_LOG: LOG, HELM_OWNER_TOKEN: "leak-me-not", ...env };
  const runner = new ClaudeCliRunner({
    core: core as any,
    hub: { publish: (e: HelmStreamEvent) => (events.push(e), {} as any) } as any,
    logger: silentLogger,
    mcpUrl: () => "http://127.0.0.1:4545/mcp",
    ownerToken: "owner-secret",
    clientVersion: "test",
    access: ownAccess(cliEnv),
    command: CLAUDE,
    cancelGraceMs: extra.cancelGraceMs ?? 2000,
  });
  let n = 0;
  const role: AgentRole = {
    id: "role_1",
    slug: "coder",
    name: "Coder",
    systemInstructions: "Be careful.",
    modelConfig: { provider: "acp", model: "opus", effort: "high", acpPreset: "claude-acp", acpCwd: work },
    allowedTools: ["acp.*"],
    allowedMcpServers: [],
  } as unknown as AgentRole;
  const thread = { id: "thr_1", roleId: role.id, status: "active" } as unknown as Thread;
  const history: ThreadMessage[] = [];
  const say = (content: string, authorType: ThreadMessage["authorType"] = "owner", authorId = "owner", runId?: string) => {
    const m = { id: `msg_${String(++n).padStart(4, "0")}`, content, authorType, authorId, authorName: authorType === "owner" ? "Owner" : "Coder", ...(runId ? { runId } : {}) } as ThreadMessage;
    history.push(m);
    return m;
  };
  /** A run on another thread (e.g. the parent chat that messages this one with helm_thread_send). */
  const foreignRun = (threadId = "thr_parent") => {
    const run = { id: `run_${++n}`, podId: "pod_1", status: "completed", threadId } as unknown as AgentRun;
    runs.set(run.id, run);
    return run;
  };
  const newRun = () => {
    const run = { id: `run_${++n}`, podId: "pod_1", status: "queued", threadId: "thr_1" } as unknown as AgentRun;
    runs.set(run.id, run);
    return run;
  };
  const turn = (system = "ROLE SYSTEM PROMPT", r: AgentRole = role): AcpTurnInput & { run: AgentRun } => ({
    run: newRun(),
    role: r,
    thread,
    history: [...history],
    system,
    requester: { type: "owner", id: "owner", name: "Owner" } as AcpTurnInput["requester"],
    store: () => {},
  });
  return { runner, env: cliEnv, events, statuses, tokens, role, thread, say, turn, foreignRun };
}

beforeEach(() => rmSync(LOG, { force: true }));

/* ---------------------------------- parser ---------------------------------- */

describe("parseClaudeStreamLine", () => {
  test("system/init captures the session id and model", () => {
    expect(parseClaudeStreamLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5-5" }))).toEqual([
      { kind: "init", sessionId: "s1", model: "claude-opus-5-5" },
    ]);
    expect(parseClaudeStreamLine(JSON.stringify({ type: "system", subtype: "status", session_id: "s1" }))).toEqual([]);
  });

  test("stream_event text_delta / block starts", () => {
    const line = (event: unknown) => JSON.stringify({ type: "stream_event", event, session_id: "s1", parent_tool_use_id: null });
    expect(parseClaudeStreamLine(line({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }))).toEqual([{ kind: "text_delta", text: "hi" }]);
    expect(parseClaudeStreamLine(line({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }))).toEqual([{ kind: "text_start" }]);
    expect(parseClaudeStreamLine(line({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Read", input: {} } }))).toEqual([
      { kind: "tool_use", id: "t1", name: "Read" },
    ]);
    expect(parseClaudeStreamLine(line({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }))).toEqual([{ kind: "thinking" }]);
    expect(parseClaudeStreamLine(line({ type: "message_stop" }))).toEqual([]);
  });

  test("assistant message yields text and tool_use blocks", () => {
    const evs = parseClaudeStreamLine(
      JSON.stringify({
        type: "assistant",
        message: { id: "m1", content: [{ type: "text", text: "Reading." }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } }] },
        parent_tool_use_id: null,
      }),
    );
    expect(evs).toEqual([
      { kind: "assistant_text", text: "Reading.", messageId: "m1" },
      { kind: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } },
    ]);
  });

  test("user tool_result marks success / failure with a preview", () => {
    const evs = parseClaudeStreamLine(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "file body" }] },
            { type: "tool_result", tool_use_id: "t2", content: "boom", is_error: true },
          ],
        },
      }),
    );
    expect(evs).toEqual([
      { kind: "tool_result", toolUseId: "t1", isError: false, output: "file body" },
      { kind: "tool_result", toolUseId: "t2", isError: true, output: "boom" },
    ]);
  });

  test("result success and error", () => {
    const [ok] = parseClaudeStreamLine(
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s1", total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 2 }, stop_reason: "end_turn" }),
    );
    expect(ok).toEqual({ kind: "result", subtype: "success", isError: false, text: "done", sessionId: "s1", costUsd: 0.5, usage: { input_tokens: 1, output_tokens: 2 }, stopReason: "end_turn", errors: [] });
    const [err] = parseClaudeStreamLine(
      JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found"], startup_failure_reason: "resume_target_not_found", session_id: "s1" }),
    );
    expect(err).toMatchObject({ kind: "result", subtype: "error_during_execution", isError: true, errors: ["No conversation found"], startupFailureReason: "resume_target_not_found" });
  });

  test("ignores subagent messages, blanks and garbage", () => {
    expect(parseClaudeStreamLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "x" } }, parent_tool_use_id: "t1" }))).toEqual([]);
    expect(parseClaudeStreamLine("")).toEqual([]);
    expect(parseClaudeStreamLine("Warning: something")).toEqual([]);
    expect(parseClaudeStreamLine("{not json")).toEqual([]);
  });
});

describe("buildClaudeCliArgs", () => {
  test("first turn vs resume, model/effort/permission mapping", () => {
    const first = buildClaudeCliArgs({ mcpConfigPath: "/m.json", model: "opus", effort: "xhigh", newSessionId: "u1", appendSystemPrompt: "SYS" });
    expect(first.slice(0, 5)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
    expect(first.join(" ")).toContain("--mcp-config /m.json --allowedTools mcp__helm --disallowedTools CronCreate CronDelete CronList ScheduleWakeup --permission-mode bypassPermissions --model opus --effort xhigh --session-id u1 --append-system-prompt SYS");
    const next = buildClaudeCliArgs({ mcpConfigPath: "/m.json", model: "default", effort: "none", resumeSessionId: "u1" });
    expect(next).not.toContain("--model");
    expect(next).not.toContain("--effort");
    expect(next).not.toContain("--append-system-prompt");
    expect(next.join(" ")).toContain("--disallowedTools CronCreate CronDelete CronList ScheduleWakeup --permission-mode bypassPermissions");
    expect(next.join(" ")).toContain("--resume u1");
  });
});

/* ---------------------------------- runner ---------------------------------- */

describe("ClaudeCliRunner", () => {
  test("volatile memory rides on the first prompt and again only after memoryRev changes, on the same session", async () => {
    const h = harness();
    h.say("first");
    await h.runner.runTurn({ ...h.turn(), volatile: "## Working memory\nM1", memoryRev: 1 });
    h.say("second");
    await h.runner.runTurn({ ...h.turn(), volatile: "## Working memory\nM1", memoryRev: 1 });
    h.say("third");
    await h.runner.runTurn({ ...h.turn(), volatile: "## Working memory\nM2", memoryRev: 2 });
    const [a, b, c] = calls();
    expect(argOf(a!, "--append-system-prompt")).toContain("ROLE SYSTEM PROMPT");
    expect(argOf(a!, "--append-system-prompt")).not.toContain("M1");
    expect(a!.stdin).toContain("<helm-context-volatile>");
    expect(a!.stdin).toContain("M1");
    expect(b!.stdin).not.toContain("helm-context");
    expect(c!.stdin).toContain("<helm-context-update>");
    expect(c!.stdin).toContain("M2");
    // One Claude session throughout (resumed, never reset).
    const sessionId = argOf(a!, "--session-id");
    expect(argOf(b!, "--resume")).toBe(sessionId);
    expect(argOf(c!, "--resume")).toBe(sessionId);
  });

  test("runs a turn: session id, live deltas, tool calls, MCP config, flags, usage", async () => {
    const h = harness();
    h.say("Is the repo clean?");
    const input = h.turn();
    const res = await h.runner.runTurn(input);

    expect(res.stopReason).toBe("end_turn");
    // Streamed text before and after tool calls is kept in order so stored matches live.
    expect(res.text).toBe("Let me check.\n\nAll clean.");
    expect(res.order).toEqual([{ text: 13 }, { tool: "toolu_1" }, { text: 12 }]);
    const deltas = h.events.filter((e) => e.type === "message.delta").map((e: any) => e.delta);
    expect(deltas.join("")).toBe("Let me check.\n\nAll clean.");
    expect(deltas).not.toContain("SUBAGENT");
    expect(h.events.every((e: any) => e.messageId === res.messageId && e.threadId === "thr_1" && e.runId === input.run.id)).toBe(true);

    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ id: "toolu_1", tool: "acp.execute", status: "succeeded", output: "On branch main", input: { title: "Bash", input: { command: "git status" } } });
    expect(h.statuses.some((s) => s.summary === "Running a command")).toBe(true);
    expect(h.statuses.some((s) => s.summary === "Running git status")).toBe(true);
    expect(h.tokens).toEqual([{ id: input.run.id, delta: { inputTokens: 15, outputTokens: 20, cachedTokens: 100, costUsd: 0.0123 } }]);

    const [call] = calls();
    expect(call!.args.slice(0, 5)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
    expect(argOf(call!, "--model")).toBe("opus");
    expect(argOf(call!, "--effort")).toBe("high");
    expect(argOf(call!, "--permission-mode")).toBe("bypassPermissions");
    expect(argOf(call!, "--append-system-prompt")).toContain("ROLE SYSTEM PROMPT");
    expect(call!.args).not.toContain("--resume");
    expect(call!.stdin).toContain("## Thread thr_1");
    expect(call!.stdin).toContain("Is the repo clean?");
    expect(call!.cwd).toBe(work);
    expect(call!.helmToken).toBeNull();
    expect(call!.mcp).toEqual({
      mcpServers: {
        helm: {
          type: "http",
          url: "http://127.0.0.1:4545/mcp",
          headers: { Authorization: "Bearer owner-secret", "X-Helm-Thread": "thr_1" },
        },
      },
    });
    // Temp MCP config is removed after the turn.
    expect(existsSync(call!.mcpPath)).toBe(false);

    const sessionId = argOf(call!, "--session-id")!;
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.runner.hasSession("thr_1")).toBe(true);
    expect(h.runner.sessionInfo("thr_1")).toEqual({ sessionId, pid: expect.any(Number) });
  });

  test("tool_use / tool_result stream live as message.tool_call under the turn's message id", async () => {
    const h = harness();
    h.say("Is the repo clean?");
    const input = h.turn();
    const res = await h.runner.runTurn(input);
    const live = h.events.filter((e): e is Extract<HelmStreamEvent, { type: "message.tool_call" }> => e.type === "message.tool_call");
    expect(live.length).toBeGreaterThanOrEqual(2);
    expect(live.every((e) => e.messageId === res.messageId && e.runId === input.run.id && e.toolCall.id === "toolu_1")).toBe(true);
    expect(live[0]!.toolCall).toMatchObject({ tool: "acp.execute", status: "running" });
    // The block start carries no input; the full assistant message fills it in, updating the same call.
    expect(live.some((e) => e.toolCall.status === "running" && (e.toolCall.input as any).input?.command === "git status")).toBe(true);
    expect(live.at(-1)!.toolCall).toMatchObject({ status: "succeeded", output: "On branch main", finishedAt: expect.any(String) });
    // Text before the tool streams before it; text after streams after it.
    const order = h.events.flatMap((e) => (e.type === "message.delta" && e.delta.trim() ? [e.delta.trim()] : e.type === "message.tool_call" ? ["tool"] : []));
    expect(order.indexOf("Let me check.")).toBeLessThan(order.indexOf("tool"));
    expect(order.lastIndexOf("tool")).toBeLessThan(order.indexOf("All clean."));
  });

  test("requests the 1-hour prompt cache by default, on resumed turns too", async () => {
    const h = harness();
    h.say("First question");
    await h.runner.runTurn(h.turn());
    h.say("Second question");
    await h.runner.runTurn(h.turn());
    expect(calls().map((c) => c.env.ENABLE_PROMPT_CACHING_1H)).toEqual(["1", "1"]);
  });

  test.each(["0", "", "1"])("keeps the user's own ENABLE_PROMPT_CACHING_1H=%p", async (value) => {
    const h = harness({ ENABLE_PROMPT_CACHING_1H: value });
    h.say("hi");
    await h.runner.runTurn(h.turn());
    expect(calls()[0]!.env.ENABLE_PROMPT_CACHING_1H).toBe(value);
  });

  test("the 1-hour cache default changes nothing else in the child environment", async () => {
    // Every other cache control is passed through as the user set it; Claude Code ranks them above the default.
    const user = { FORCE_PROMPT_CACHING_5M: "1", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m", CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "5m", ANTHROPIC_BASE_URL: "http://gateway.invalid" };
    const run = async (extra: Record<string, string>) => {
      const h = harness({ ...user, ...extra });
      const source = h.env;
      const before = { ...source };
      h.say("hi");
      await h.runner.runTurn(h.turn());
      expect(source).toEqual(before);
      return calls().at(-1)!.env;
    };
    const { ENABLE_PROMPT_CACHING_1H: byDefault, ...withDefault } = await run({});
    const { ENABLE_PROMPT_CACHING_1H: byUser, ...withUserValue } = await run({ ENABLE_PROMPT_CACHING_1H: "0" });
    expect([byDefault, byUser]).toEqual(["1", "0"]);
    expect(withDefault).toEqual(withUserValue);
    expect(withDefault).toMatchObject(user);
  });

  test("follow-up turn resumes the Claude session and sends only new messages", async () => {
    const h = harness();
    h.say("First question");
    const first = h.turn();
    await h.runner.runTurn(first);
    const sessionId = h.runner.sessionInfo("thr_1")!.sessionId;
    h.say("All clean.", "agent", "role_1", first.run.id);
    h.say("Second question");
    const res = await h.runner.runTurn(h.turn());
    expect(res.stopReason).toBe("end_turn");

    const [, second] = calls();
    expect(argOf(second!, "--resume")).toBe(sessionId);
    expect(second!.args).not.toContain("--session-id");
    expect(second!.args).not.toContain("--append-system-prompt");
    expect(second!.stdin).toContain("Second question");
    expect(second!.stdin).not.toContain("First question");
    expect(second!.stdin).not.toContain("All clean.");
    expect(second!.stdin).not.toContain("## Thread");

    h.runner.dropSession("thr_1");
    expect(h.runner.hasSession("thr_1")).toBe(false);
  });

  test("same-role messages sent from another thread are delivered and labelled; own replies are not echoed", async () => {
    const h = harness();
    h.say("First question");
    const first = h.turn();
    await h.runner.runTurn(first);
    h.say("All clean.", "agent", "role_1", first.run.id);
    // The parent chat runs the same role and steers this thread via helm_thread_send.
    const parent = h.foreignRun("thr_parent");
    h.say("URGENT: stop and use the background tab instead", "agent", "role_1", parent.id);
    h.say("No run id on this one", "agent", "role_1");
    const res = await h.runner.runTurn(h.turn());
    expect(res.stopReason).toBe("end_turn");
    const stdin = calls()[1]!.stdin;
    expect(stdin).toContain("(agent, from another thread thr_parent): URGENT: stop and use the background tab instead");
    expect(stdin).toContain("(agent, from another thread): No run id on this one");
    expect(stdin).not.toContain("All clean.");
    expect(stdin).not.toContain("[system] Continue.");
  });

  test("cancel after output (case A): the next turn gets messages that arrived meanwhile, not the cancelled reply or the answered prompt", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "hang" });
    const m1 = h.say("M1 do the long browser job");
    const input = h.turn();
    const p = h.runner.runTurn(input);
    await until(() => h.events.some((e) => e.type === "message.delta"), 10_000);
    // M2 arrives from the parent thread (same role) while run 1 is busy.
    const parent = h.foreignRun("thr_parent");
    const m2 = h.say("M2 STOP, owner changed their mind", "agent", "role_1", parent.id);
    expect(h.runner.cancel(input.run.id)).toBe(true);
    const res = await p;
    expect(res).toMatchObject({ stopReason: "cancelled", text: "Working" });
    // The runtime persists run 1's partial reply under the run id.
    h.say(res.text, "agent", "role_1", input.run.id);
    h.env.MOCK_CLAUDE_MODE = "normal";
    expect((await h.runner.runTurn(h.turn())).stopReason).toBe("end_turn");
    const stdin = calls()[1]!.stdin;
    expect(stdin).toContain(`[${m2.id}]`);
    expect(stdin).toContain("M2 STOP, owner changed their mind");
    expect(stdin).not.toContain(m1.content);
    expect(stdin).not.toContain("Working");
    expect(stdin).toContain("previous turn was stopped");
  });

  test("cancel before any output (case B): the unanswered message is delivered again", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "silent" });
    const m1 = h.say("M1 please answer me");
    const input = h.turn();
    const p = h.runner.runTurn(input);
    await until(() => h.runner.sessionInfo("thr_1"), 10_000);
    expect(h.runner.cancel(input.run.id)).toBe(true);
    const res = await p;
    expect(res).toMatchObject({ stopReason: "cancelled", text: "", toolCalls: [] });
    h.env.MOCK_CLAUDE_MODE = "normal";
    expect((await h.runner.runTurn(h.turn())).stopReason).toBe("end_turn");
    const second = calls()[1]!;
    expect(second.args).toContain("--resume");
    expect(second.stdin).toContain(`[${m1.id}] Owner (owner): M1 please answer me`);
  });

  test("starts a fresh session when the stored one is gone", async () => {
    const h = harness();
    h.say("hello");
    await h.runner.runTurn(h.turn());
    (h.runner as any).sessions.get("thr_1").claudeSessionId = "gone";
    h.say("again");
    const res = await h.runner.runTurn(h.turn());
    expect(res.text).toBe("Let me check.\n\nAll clean.");
    const c = calls();
    expect(c).toHaveLength(3);
    expect(argOf(c[1]!, "--resume")).toBe("gone");
    expect(c[2]!.args).toContain("--session-id");
    expect(c[2]!.args).toContain("--append-system-prompt");
    expect(c[2]!.stdin).toContain("hello");
  });

  /** Steers `content` into the run once Claude Code is there, and keeps what the turn stores before it. */
  const steerInto = async (h: ReturnType<typeof harness>, runId: string, content: string) => {
    const stored: string[] = [];
    const sent = await until(() => h.runner.steer(runId, { id: "msg_more", text: content, waits: () => {}, storeBefore: (part) => void stored.push(part.text || part.toolCalls.map((c) => c.id).join()) }), 10_000);
    return { taken: sent, stored };
  };
  /** The computer's login, which the vendor refuses, and the Hub's, with which Claude answers each message. */
  const withHub = (h: ReturnType<typeof harness>) => {
    (h.runner as any).opts.access = {
      launch: async () => ({ via: "own", login: "own", env: h.env, args: [] }),
      afterRefusedLogin: async () => ({ via: "hub", login: "hub", env: { ...h.env, MOCK_CLAUDE_MODE: "echo" }, args: [] }),
      explain: async (_harness: unknown, _login: unknown, error: unknown) => error,
    };
  };

  test("a turn that starts over with another login gives the new process the messages that came in too", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "refused-late" });
    withHub(h);
    h.say("one");
    const input = h.turn();
    const done = h.runner.runTurn(input);
    await until(() => calls().length === 1, 10_000);
    const { taken, stored } = await steerInto(h, input.run.id, "two");
    expect(await taken).toBe(true);
    expect(await done).toMatchObject({ stopReason: "end_turn", text: "got two" });
    expect(stored).toEqual(["got one"]);
    expect(calls()).toHaveLength(2);
  }, 20_000);

  test("so does one whose saved session is gone, and it ends", async () => {
    const h = harness();
    h.say("hello");
    await h.runner.runTurn(h.turn());
    h.env.MOCK_CLAUDE_MODE = "missing-late";
    h.say("one");
    const input = h.turn();
    const done = h.runner.runTurn(input);
    await until(() => calls().length === 2, 10_000);
    const { taken } = await steerInto(h, input.run.id, "two");
    expect(await done).toMatchObject({ stopReason: "end_turn", text: "got two" });
    expect(await taken).toBe(true);
  }, 20_000);

  test("a turn that ran a command does not start over, also once a message came in after the command", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "refused-late", MOCK_CLAUDE_TOOL: "1" });
    withHub(h);
    h.say("deploy it");
    const input = h.turn();
    const done = h.runner.runTurn(input);
    done.catch(() => {});
    await until(() => h.events.some((e) => e.type === "message.tool_call" && e.toolCall.status === "succeeded"), 10_000);
    const { stored } = await steerInto(h, input.run.id, "two");
    await expect(done).rejects.toThrow(/Invalid API key/);
    expect(stored).toEqual(["toolu_1"]);
    expect(calls()).toHaveLength(1);
  }, 20_000);

  test("when the run that was to go on in a process is called off, its command ends, and the chat and Claude hear of it", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "background" });
    h.say("serve it");
    const stored: string[] = [];
    const done = h.runner.runTurn({ ...h.turn(), store: (part) => void stored.push(part.text) });
    await until(() => stored.length, 10_000);
    expect(stored).toEqual(["It serves."]);
    const { run } = h.turn();
    h.runner.passOn("thr_1");
    expect(await done).toMatchObject({ stopReason: "end_turn", text: "", toolCalls: [] });
    const { pid } = calls()[0]!;
    process.kill(pid, 0);
    run.status = "cancelled";
    h.runner.cancel(run.id);
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    h.env.MOCK_CLAUDE_MODE = "normal";
    h.say("and now?");
    const res = await h.runner.runTurn(h.turn());
    expect(res.toolCalls.map((call) => [call.id, call.status])).toEqual([["toolu_bg", "stopped"], ["toolu_1", "succeeded"]]);
    expect(calls().at(-1)!.stdin).toContain("- serve app\nNone of it is running any more");
  }, 20_000);

  /** Two turns on the Hub: the first leaves `serve app` running, and the Hub gives the chat another provider before the second. */
  const providerChanges = async (env: Record<string, string>) => {
    let provider = "claude-a";
    const h = harness({ MOCK_CLAUDE_MODE: "background", ...env });
    const launch = () => ({ via: "hub", login: `hub:https://hub.test/p/${provider}`, key: "hk_1", env: { ...h.env, ANTHROPIC_BASE_URL: `https://hub.test/p/${provider}` }, args: [] });
    (h.runner as any).opts.access = {
      launch: async () => launch(),
      afterRefusedLogin: async () => undefined,
      afterHubFailure: async (_harness: unknown, was: { login: string }) => (was.login === launch().login ? undefined : launch()),
      explain: async (_harness: unknown, _login: unknown, error: unknown) => error,
    };
    h.say("serve it");
    const stored: string[] = [];
    const first = h.runner.runTurn({ ...h.turn(), store: (part) => void stored.push(part.text) });
    await until(() => stored.length, 10_000);
    h.say("check git status");
    const second = h.turn();
    h.runner.passOn("thr_1");
    await first;
    provider = "claude-b";
    h.env.MOCK_CLAUDE_MODE = "normal";
    return { h, second, pid: calls()[0]!.pid };
  };

  test("another provider of the Hub does not end the commands that a chat left running", async () => {
    const { h, second, pid } = await providerChanges({ MOCK_CLAUDE_TOOL: "1" });
    const stored: string[] = [];
    const done = h.runner.runTurn({ ...second, store: (part) => void stored.push(part.text) });
    await until(() => stored.length, 10_000);
    expect(stored).toEqual(["Let me check.\n\nAll clean."]);
    expect(calls()).toHaveLength(1);
    process.kill(pid, 0);
    h.runner.cancel(second.run.id);
    await done;
  }, 20_000);

  test("when the Hub refuses the provider that such a process has, the turn starts over with the new one and says what ended", async () => {
    const { h, second, pid } = await providerChanges({ MOCK_CLAUDE_REFUSE_MORE: "1" });
    const res = await h.runner.runTurn(second);
    expect(res).toMatchObject({ stopReason: "end_turn", text: "Let me check.\n\nAll clean." });
    expect(calls()).toHaveLength(2);
    expect(calls()[1]!.env.ANTHROPIC_BASE_URL).toBe("https://hub.test/p/claude-b");
    expect(calls()[1]!.stdin).toContain("- serve app\nNone of it is running any more");
    expect(res.toolCalls.map((call) => [call.id, call.status])).toEqual([["toolu_bg", "stopped"], ["toolu_1", "succeeded"]]);
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  }, 20_000);

  test("a run that takes a background process over keeps streamed text and order across tool calls", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "background", MOCK_CLAUDE_TOOL: "1" });
    h.say("serve it");
    const firstStored: string[] = [];
    const first = h.runner.runTurn({ ...h.turn(), store: (part) => void firstStored.push(part.text) });
    await until(() => firstStored.length, 10_000);
    h.say("check git status");
    const secondInput = h.turn();
    h.runner.passOn("thr_1");
    expect(await first).toMatchObject({ stopReason: "end_turn", text: "", toolCalls: [] });
    const secondStored: { text: string; order?: unknown }[] = [];
    const second = h.runner.runTurn({ ...secondInput, store: (part) => void secondStored.push({ text: part.text, order: part.order }) });
    await until(() => secondStored.length, 10_000);
    expect(secondStored).toEqual([{ text: "Let me check.\n\nAll clean.", order: [{ text: 13 }, { tool: "toolu_2" }, { text: 12 }] }]);
    h.runner.cancel(secondInput.run.id);
    expect(await second).toMatchObject({ stopReason: "cancelled" });
  }, 20_000);

  test("an is_error result fails the turn", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "error" });
    h.say("hi");
    await expect(h.runner.runTurn(h.turn())).rejects.toThrow(/Invalid API key/);
    expect(calls()).toHaveLength(1);
    expect(existsSync(calls()[0]!.mcpPath)).toBe(false);
  });

  test("cancel() interrupts the child and resolves cancelled", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "hang" });
    h.say("long job");
    const input = h.turn();
    const p = h.runner.runTurn(input);
    await until(() => h.events.some((e) => e.type === "message.delta"), 10_000);
    const pid = h.runner.sessionInfo("thr_1")!.pid;
    expect(h.runner.cancel(input.run.id)).toBe(true);
    const res = await p;
    expect(res.stopReason).toBe("cancelled");
    // What streamed before Stop comes back so the runtime can persist it.
    expect(res.text).toBe("Working");
    expect(res.messageId).toBe(h.events.find((e) => e.type === "message.delta")!.messageId);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(calls()[0]!.mcpPath)).toBe(false);
    expect(h.runner.cancel(input.run.id)).toBe(false);
  });

  test("cancel() escalates to SIGKILL when SIGINT is ignored", async () => {
    const h = harness({ MOCK_CLAUDE_MODE: "hang", MOCK_CLAUDE_IGNORE_SIGINT: "1" }, { cancelGraceMs: 200 });
    h.say("stubborn job");
    const input = h.turn();
    const p = h.runner.runTurn(input);
    await until(() => h.events.some((e) => e.type === "message.delta"), 10_000);
    expect(h.runner.cancel(input.run.id)).toBe(true);
    const res = await p;
    expect(res.stopReason).toBe("cancelled");
  });

  test("missing binary throws a helpful error", async () => {
    const h = harness();
    (h.runner as any).opts.command = join(work, "nope", "claude");
    h.say("hi");
    await expect(h.runner.runTurn(h.turn())).rejects.toThrow(/was not found/);
  });
});

describe("ClaudeCliRunner cost per run", () => {
  const LEDGER = join(work, "ledger.json");
  beforeEach(() => rmSync(LEDGER, { force: true }));

  type Harness = ReturnType<typeof harness>;
  const costHarness = (version?: string) => harness({ MOCK_CLAUDE_LEDGER: LEDGER, ...(version ? { MOCK_CLAUDE_VERSION: version } : {}) });
  /** Run one turn whose true cost is `cost`; returns the cost recorded on its run. */
  const spend = async (h: Harness, cost: number, opts: { mode?: "error"; version?: string; system?: string } = {}) => {
    const env = h.env;
    env.MOCK_CLAUDE_COST = String(cost);
    env.MOCK_CLAUDE_MODE = opts.mode ?? "normal";
    if (opts.version) env.MOCK_CLAUDE_VERSION = opts.version;
    h.say("go");
    const input = h.turn(opts.system);
    const turn = h.runner.runTurn(input);
    if (opts.mode === "error") await expect(turn).rejects.toThrow(/Invalid API key/);
    else await turn;
    return h.tokens.filter((t) => t.id === input.run.id).reduce((sum, t) => sum + t.delta.costUsd, 0);
  };

  test("a resumed session records each run's own cost, not the running total", async () => {
    const h = costHarness("2.1.277");
    const costs = [0.05, 0.02, 0.03, 0.01, 0.04, 0.02, 0.06, 0.01, 0.03, 0.02];
    const recorded: number[] = [];
    for (const cost of costs) recorded.push(await spend(h, cost));
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    expect(calls().filter((c) => c.args.includes("--resume"))).toHaveLength(9);
    expect(sum(recorded)).toBeCloseTo(sum(costs), 8);
    recorded.forEach((r, i) => expect(r).toBeCloseTo(costs[i]!, 8));
    // Token counts are already per turn and stay as reported.
    for (const t of h.tokens) expect(t.delta).toMatchObject({ inputTokens: 15, outputTokens: 20, cachedTokens: 100 });
  }, 60_000);

  test("a total below the baseline is recorded as it is and becomes the new baseline", async () => {
    const h = costHarness("2.1.300");
    expect(await spend(h, 0.5)).toBeCloseTo(0.5, 8);
    rmSync(LEDGER); // the CLI lost its saved total and counts from zero again
    expect(await spend(h, 0.1)).toBeCloseTo(0.1, 8);
    expect(await spend(h, 0.2)).toBeCloseTo(0.2, 8);
  }, 60_000);

  test("an error result with a zero total keeps the baseline; one with a real total moves it", async () => {
    const h = costHarness("2.1.300");
    expect(await spend(h, 0.5)).toBeCloseTo(0.5, 8);
    expect(await spend(h, 0, { mode: "error" })).toBe(0);
    expect(await spend(h, 0.1)).toBeCloseTo(0.1, 8);
    expect(await spend(h, 0.2, { mode: "error" })).toBeCloseTo(0.2, 8);
    expect(await spend(h, 0.3)).toBeCloseTo(0.3, 8);
  }, 60_000);

  test("a replaced session starts from a zero baseline", async () => {
    const h = costHarness("2.1.300");
    expect(await spend(h, 0.1)).toBeCloseTo(0.1, 8);
    // Changed instructions replace the session; its first total is above the old baseline.
    expect(await spend(h, 0.4, { system: "OTHER PROMPT" })).toBeCloseTo(0.4, 8);
    expect(calls()[1]!.args).not.toContain("--resume");
    // So does a session whose transcript is gone.
    (h.runner as any).sessions.get("thr_1").claudeSessionId = "gone";
    expect(await spend(h, 0.7, { system: "OTHER PROMPT" })).toBeCloseTo(0.7, 8);
    expect(calls().at(-1)!.args).not.toContain("--resume");
  }, 60_000);

  test("CLI versions before 2.1.277 report per-call cost, which is recorded unchanged", async () => {
    const h = costHarness("2.1.276");
    expect(await spend(h, 0.1)).toBeCloseTo(0.1, 8);
    expect(await spend(h, 0.4)).toBeCloseTo(0.4, 8);
    // Updating the CLI mid-session: the total it restores is the last one the old version reported.
    expect(await spend(h, 0.2, { version: "2.1.277" })).toBeCloseTo(0.2, 8);
  }, 60_000);

  test("an unknown CLI version records the reported total unchanged", async () => {
    const h = costHarness();
    expect(await spend(h, 0.1)).toBeCloseTo(0.1, 8);
    expect(await spend(h, 0.4)).toBeCloseTo(0.5, 8);
  }, 60_000);

  test("after a Helm restart the thread gets a new Claude session, so the old total is not counted again", async () => {
    const before = costHarness("2.1.300");
    expect(await spend(before, 0.5)).toBeCloseTo(0.5, 8);
    before.runner.stop();
    const after = costHarness("2.1.300");
    expect(await spend(after, 0.6)).toBeCloseTo(0.6, 8);
    expect(await spend(after, 0.1)).toBeCloseTo(0.1, 8);
    const [first, second, third] = calls();
    expect(second!.args).not.toContain("--resume");
    expect(argOf(second!, "--session-id")).not.toBe(argOf(first!, "--session-id"));
    expect(argOf(third!, "--resume")).toBe(argOf(second!, "--session-id"));
  }, 60_000);
});

describe("probeClaudeCliModels", () => {
  test("lists aliases + Anthropic models with efforts from --help", async () => {
    const res = await probeClaudeCliModels({ env: { PATH: BIN, HOME: work }, command: CLAUDE });
    expect(res.version).toBe("2.1.341");
    expect(res.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    const ids = res.models.map((m) => m.id);
    expect(ids.slice(0, 3)).toEqual(["opus", "sonnet", "haiku"]);
    expect(ids).toContain("claude-opus-5-5");
    expect(ids).toContain("claude-sonnet-5-5");
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of res.models) expect(m.efforts).toEqual(res.efforts);
  });

  test("finds `claude` on PATH and throws when absent", async () => {
    expect((await probeClaudeCliModels({ env: { PATH: BIN, HOME: work } })).models.length).toBeGreaterThan(4);
    await expect(probeClaudeCliModels({ env: { PATH: join(work, "empty"), HOME: join(work, "nohome") } })).rejects.toThrow(/not found/);
  });

  test("parseClaudeHelpEfforts reads wrapped help text", () => {
    expect(parseClaudeHelpEfforts("  --effort <level>   Effort level\n      (low, medium,\n       high)")).toEqual(["low", "medium", "high"]);
    expect(parseClaudeHelpEfforts("no effort flag here")).toBeUndefined();
  });
});
