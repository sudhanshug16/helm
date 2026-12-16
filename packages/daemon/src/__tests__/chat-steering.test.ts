import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ACP_DEFAULT_ALLOWED_TOOLS, DEFAULT_RISK_VERDICTS, type AgentRole, type AgentRoleTemplate, type HelmStreamEvent, type ModelConfig, helmAgentTemplate } from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { steeredCursor, steeringLine } from "../acp/prompt";
import { cleanupDirs, sleep, startDaemon, until, type TestDaemon } from "./helpers";

/**
 * `threads.send` while Helm is mid-run: the owner's message steers the active run by default
 * (`delivery: "steer"`), or queues behind it with `delivery: "followup"`. Covered on every harness:
 * native `codex app-server` (`turn/steer`, with interrupt fallback), the `claude` CLI and generic ACP
 * (interrupt + immediate continuation), and the direct-API loop (in-run injection).
 */

const MOCK_CODEX = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
const MOCK_ACP = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");
const work = mkdtempSync(join(tmpdir(), "helm-chat-steer-"));
const BIN = join(work, "bin");
const CODEX_LOG = join(work, "codex.log");
const ACP_LOG = join(work, "acp.log");
const CLAUDE_LOG = join(work, "claude.log");
const MOCK_CLAUDE = join(work, "mock-claude.ts");

/** `claude -p --output-format stream-json` stand-in: logs stdin per call; HANG streams then waits for SIGINT. */
const MOCK_CLAUDE_SRC = String.raw`
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.341 (Claude Code)"); process.exit(0); }
const stdin = await new Response(Bun.stdin.stream()).text();
appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify({ args, stdin, pid: process.pid }) + "\n");
const i = args.indexOf("--session-id");
const r = args.indexOf("--resume");
const sid = i >= 0 ? args[i + 1] : r >= 0 ? args[r + 1] : "11111111-2222-4333-8444-555555555555";
const out = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: sid }) + "\n");
out({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
if (stdin.includes("HANG")) {
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Working on it" } } });
  setInterval(() => {}, 1000);
} else {
  out({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "claude answered" }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "claude answered", total_cost_usd: 0 });
}
`;

const lines = (path: string): any[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const codexIn = (method: string, threadId?: string) =>
  lines(CODEX_LOG).filter((f) => f.dir === "in" && f.m?.method === method && (!threadId || f.m.params?.threadId === threadId));
const codexTurnText = (f: any): string => (f.m.params.input ?? []).map((i: any) => i.text).join("\n");
const acpPrompts = (sessionId?: string): string[] =>
  lines(ACP_LOG)
    .filter((f) => f.dir === "in" && f.m?.method === "session/prompt" && (!sessionId || f.m.params.sessionId === sessionId))
    .map((f) => (f.m.params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n"));
const claudeCalls = (): { args: string[]; stdin: string }[] => lines(CLAUDE_LOG);

let t: TestDaemon;
const events: HelmStreamEvent[] = [];
/** Direct-API: requests parked on `GATED` until the test opens the gate. */
let openGate: () => void = () => {};
let gate = Promise.resolve();
const resetGate = () => {
  gate = new Promise<void>((r) => (openGate = r));
};

const template = (modelConfig: Partial<ModelConfig>): AgentRoleTemplate => ({
  slug: "helm",
  name: "Helm",
  description: "Steering under test",
  kind: "permanent",
  defaultDomain: "engineering",
  systemInstructions: "You are Helm.",
  modelConfig: { provider: "acp", model: "default", acpCwd: work, ...modelConfig } as ModelConfig,
  allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
  allowedMcpServers: [],
  policyProfile: { name: "steer", defaults: { ...DEFAULT_RISK_VERDICTS }, rules: [] },
  autoArchiveSideChats: true,
  isDefaultPack: false,
});
const useRole = (tpl: AgentRoleTemplate): AgentRole => t.daemon.core.upsertRole({ role: tpl }).role;
const onHarness = (role: AgentRole, harness: string) => expect(t.daemon.runtime.harnessFor(role)).toBe(harness);
const useCodex = () => onHarness(useRole(template({ acpPreset: "codex-acp", model: "mock-large" })), "codex-app-server");
const useClaude = () => onHarness(useRole(template({ acpPreset: "claude-acp" })), "claude-cli");
const useAcp = () => onHarness(useRole(template({ acpPreset: "custom", acpCommand: process.execPath, acpArgs: [MOCK_ACP], model: "mock-large" })), "acp");
const useDirect = () => onHarness(useRole(helmAgentTemplate()), "direct-api:anthropic");

const newChat = (title: string) => t.daemon.core.createThread({ roleId: t.daemon.core.getDefaultRoleId()!, kind: "side_chat", title });
const send = (threadId: string, content: string, extra: Record<string, unknown> = {}) =>
  t.rpc("threads.send", { threadId, content, ...extra }) as Promise<{ message: { id: string }; runId?: string; steered?: boolean }>;
const run = (id: string) => t.daemon.core.runs.get(id)!;
const transcript = (threadId: string) => t.daemon.core.threads.transcript(threadId);
const runsOn = (threadId: string) => t.daemon.core.listRuns({ threadId, limit: 50 } as never).items.filter((r: { threadId: string }) => r.threadId === threadId);
const waitRun = (id: string, ms = 15_000) => t.daemon.runtime.waitForRun(id, undefined, ms);
const toolEvents = (runId: string) =>
  events.filter((e): e is Extract<HelmStreamEvent, { type: "message.tool_call" }> => e.type === "message.tool_call" && e.runId === runId);

beforeAll(async () => {
  mkdirSync(BIN, { recursive: true });
  writeFileSync(MOCK_CLAUDE, MOCK_CLAUDE_SRC);
  const launcher = (name: string, script: string) => {
    writeFileSync(join(BIN, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(join(BIN, name), 0o755);
  };
  launcher("codex", MOCK_CODEX);
  launcher("claude", MOCK_CLAUDE);
  t = await startDaemon({
    env: { PATH: `${BIN}:${process.env.PATH ?? ""}`, HOME: work, MOCK_CODEX_LOG: CODEX_LOG, MOCK_ACP_LOG: ACP_LOG, MOCK_CLAUDE_LOG: CLAUDE_LOG },
    script: async (req, index) => {
      const asked = JSON.stringify(req.messages);
      const hang = () =>
        new Promise<never>((_, reject) => {
          const abort = () => reject(new Error("aborted"));
          if (req.signal?.aborted) abort();
          req.signal?.addEventListener("abort", abort, { once: true });
        });
      if (asked.includes("STREAM_HANG") && !asked.includes("STEER:")) {
        req.onTextDelta?.("Draft ans");
        return hang();
      }
      if (asked.includes("STEER:")) return { text: `direct steered ${index}` };
      if (asked.includes("TOOL_GATED")) {
        if (!asked.includes("tool_result")) return { toolCalls: [{ id: "toolu_gated", name: "helm_task_list", input: {} }] };
        return { text: `after tool ${index}` };
      }
      if (asked.includes("GATED") && !asked.includes("FOLLOWUP:")) {
        await gate;
        return { text: `gated reply ${index}` };
      }
      return { text: `direct reply ${index}` };
    },
  });
  t.daemon.hub.subscribe((frame) => void events.push(frame.event));
});

afterAll(async () => {
  await t.stop();
  cleanupDirs();
  rmSync(work, { recursive: true, force: true });
});

describe("prompt helpers for steering", () => {
  test("steeringLine matches the transcript prompt format", () => {
    expect(steeringLine({ id: "msg_1", authorName: "Owner", authorId: "owner", authorType: "owner", content: "use staging" })).toBe("[msg_1] Owner (owner): use staging");
  });

  test("steeredCursor moves over steered messages and stops at the first undelivered one", () => {
    const h = [
      { id: "m1", content: "start" },
      { id: "m2", content: "steer A" },
      { id: "m3", content: "partial", runId: "run_1" },
      { id: "m4", content: "steer B" },
      { id: "m5", content: "follow-up" },
      { id: "m6", content: "steer C" },
    ];
    expect(steeredCursor(h, "m1", new Set(), "run_1")).toBe("m1");
    expect(steeredCursor(h, "m1", new Set(["m2", "m4", "m6"]), "run_1")).toBe("m4");
    expect(steeredCursor(h, "m1", new Set(["m5"]), "run_1")).toBe("m1");
  });
});

describe("codex app-server: native turn/steer", () => {
  beforeAll(useCodex);

  test("live codex-cli 0.178.0 schema: turn/steer takes { threadId, input, expectedTurnId } and returns { turnId }", () => {
    // Recorded from `codex app-server generate-ts` (v2/TurnSteerParams.ts, v2/TurnSteerResponse.ts) of the installed CLI.
    const dir = join(process.env.HOME ?? "", ".cache", "codex-ts", "v2");
    if (!existsSync(join(dir, "TurnSteerParams.ts"))) return; // run `codex app-server generate-ts --out ~/.cache/codex-ts` to check
    const params = readFileSync(join(dir, "TurnSteerParams.ts"), "utf8");
    expect(params).toContain("threadId: string");
    expect(params).toContain("input: Array<UserInput>");
    expect(params).toContain("expectedTurnId: string");
    expect(readFileSync(join(dir, "TurnSteerResponse.ts"), "utf8")).toContain("turnId: string");
  });

  test("Enter while running steers the live turn: turn/steer, same run, no interrupt, cursor moves past it", async () => {
    const chat = newChat("codex steer");
    const r1 = (await send(chat.id, "SLOW job")).runId!;
    await until(() => run(r1).status === "running" && t.daemon.runtime.acp?.sessionInfo(chat.id) && codexIn("turn/start").length > 0 && events.some((e) => e.type === "message.delta" && e.runId === r1));
    const codexThread = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    const startsBefore = codexIn("turn/start", codexThread).length;

    const sent = await send(chat.id, "use the staging db");
    expect(sent.steered).toBe(true);
    expect(sent.runId).toBe(r1);
    // The message is in the chat immediately.
    expect(transcript(chat.id).some((m) => m.id === sent.message.id)).toBe(true);

    expect((await waitRun(r1)).status).toBe("completed");
    const steer = codexIn("turn/steer", codexThread);
    expect(steer).toHaveLength(1);
    expect(steer[0].m.params.expectedTurnId).toMatch(/^turn_/);
    expect(codexTurnText(steer[0])).toBe(`[${sent.message.id}] Owner (owner): use the staging db`);
    expect(codexIn("turn/interrupt", codexThread)).toHaveLength(0);
    expect(codexIn("turn/start", codexThread)).toHaveLength(startsBefore);
    expect(runsOn(chat.id)).toHaveLength(1);
    const reply = transcript(chat.id).find((m) => m.runId === r1)!;
    expect(reply.content).toContain(`steered: [${sent.message.id}] Owner (owner): use the staging db`);

    // The steered message is not re-sent on the next turn.
    const next = (await send(chat.id, "PLAIN:done")).runId!;
    expect((await waitRun(next)).status).toBe("completed");
    const text = codexTurnText(codexIn("turn/start", codexThread).at(-1));
    expect(text).toContain("PLAIN:done");
    expect(text).not.toContain("use the staging db");
  });

  test("turn/steer rejected (turn not steerable): falls back to interrupt + immediate continuation", async () => {
    const chat = newChat("codex fallback");
    const r1 = (await send(chat.id, "SLOW NOSTEER job")).runId!;
    await until(() => run(r1).status === "running" && events.some((e) => e.type === "message.delta" && e.runId === r1));
    const codexThread = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    const sent = await send(chat.id, "switch to plan B");
    expect(sent.steered).toBe(true);
    await until(() => run(r1).status === "cancelled");
    expect(codexIn("turn/steer", codexThread)).toHaveLength(1);
    expect(codexIn("turn/interrupt", codexThread)).toHaveLength(1);
    const r2 = await until(() => runsOn(chat.id).find((r: { id: string }) => r.id !== r1));
    expect((await waitRun(r2.id)).status).toBe("completed");
    const text = codexTurnText(codexIn("turn/start", codexThread).at(-1));
    expect(text).toContain(`[${sent.message.id}] Owner (owner): switch to plan B`);
    expect(text).toContain("previous turn was stopped");
    // The interrupted turn's streamed text is kept.
    expect(transcript(chat.id).find((m) => m.runId === r1)?.content).toBe("working");
  });

  test("delivery: followup never steers or interrupts; it runs after the active turn", async () => {
    const chat = newChat("codex followup");
    const r1 = (await send(chat.id, "SLOW job")).runId!;
    await until(() => run(r1).status === "running" && events.some((e) => e.type === "message.delta" && e.runId === r1));
    const codexThread = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    const sent = await send(chat.id, "PLAIN:afterwards also do X", { delivery: "followup" });
    expect(sent.steered).toBeUndefined();
    expect(sent.runId).not.toBe(r1);
    await sleep(150);
    expect(run(r1).status).toBe("running");
    expect(run(sent.runId!).status).toBe("queued");
    expect(codexIn("turn/steer", codexThread)).toHaveLength(0);
    expect(codexIn("turn/interrupt", codexThread)).toHaveLength(0);
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    expect(codexTurnText(codexIn("turn/start", codexThread).at(-1))).toContain("afterwards also do X");
  });
});

describe("claude CLI: interrupt + immediate continuation", () => {
  beforeAll(useClaude);

  test("steer interrupts the running turn and continues right away with the message", async () => {
    const chat = newChat("claude steer");
    const r1 = (await send(chat.id, "HANG please")).runId!;
    await until(() => run(r1).status === "running" && events.some((e) => e.type === "message.delta" && e.runId === r1));
    const callsBefore = claudeCalls().length;
    const sent = await send(chat.id, "actually summarize instead");
    expect(sent.steered).toBe(true);
    expect(sent.runId).not.toBe(r1);
    expect(run(r1).status).toBe("cancelled");
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    const call = claudeCalls().at(-1)!;
    expect(claudeCalls().length).toBe(callsBefore + 1);
    expect(call.args).toContain("--resume");
    expect(call.stdin).toContain(`[${sent.message.id}] Owner (owner): actually summarize instead`);
    expect(call.stdin).toContain("previous turn was stopped");
    expect(call.stdin).not.toContain("HANG please");
    expect(transcript(chat.id).find((m) => m.runId === r1)?.content).toBe("Working on it");
    expect(transcript(chat.id).find((m) => m.runId === sent.runId)?.content).toBe("claude answered");
  });

  test("followup waits for the active turn without interrupting it", async () => {
    const chat = newChat("claude followup");
    const r1 = (await send(chat.id, "HANG please")).runId!;
    await until(() => run(r1).status === "running" && events.some((e) => e.type === "message.delta" && e.runId === r1));
    const sent = await send(chat.id, "then also this", { delivery: "followup" });
    await sleep(150);
    expect(run(r1).status).toBe("running");
    expect(run(sent.runId!).status).toBe("queued");
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    expect(claudeCalls().at(-1)!.stdin).toContain("then also this");
  });
});

describe("generic ACP: interrupt + immediate continuation", () => {
  beforeAll(useAcp);

  test("steer cancels the turn (keeping its tool calls) and runs the steering message at once", async () => {
    const chat = newChat("acp steer");
    const r1 = (await send(chat.id, "SLOWTOOLS keep clicking")).runId!;
    await until(() => toolEvents(r1).some((e) => e.toolCall.status === "running"));
    const sid = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    const sent = await send(chat.id, "stop and use a background tab");
    expect(sent.steered).toBe(true);
    expect(run(r1).status).toBe("cancelled");
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    const prompt = acpPrompts(sid).at(-1)!;
    expect(prompt).toContain(`[${sent.message.id}] Owner (owner): stop and use a background tab`);
    expect(prompt).not.toContain("SLOWTOOLS");
    expect(transcript(chat.id).find((m) => m.runId === r1)?.toolCalls).toHaveLength(2);
  });

  test("followup queues behind the running turn", async () => {
    const chat = newChat("acp followup");
    const r1 = (await send(chat.id, "SLOWTOOLS long job")).runId!;
    await until(() => toolEvents(r1).some((e) => e.toolCall.status === "running"));
    const sent = await send(chat.id, "FYI check the invoice too", { delivery: "followup" });
    await sleep(150);
    expect(run(r1).status).toBe("running");
    expect(run(sent.runId!).status).toBe("queued");
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    expect(acpPrompts(t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId).at(-1)).toContain("FYI check the invoice too");
  });

  test("non-owner messages keep the old queue-behind default", async () => {
    const chat = newChat("acp system");
    const r1 = (await send(chat.id, "SLOWTOOLS job")).runId!;
    await until(() => toolEvents(r1).some((e) => e.toolCall.status === "running"));
    const r = t.daemon.core.sendToThread(chat.id, { authorType: "system", authorId: "watcher", authorName: "Watcher", content: "FYI", wake: true });
    expect(r.steered).toBeUndefined();
    expect(run(r1).status).toBe("running");
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await waitRun(r.runId!)).status).toBe("completed");
  });
});

describe("direct API: in-run injection", () => {
  beforeAll(useDirect);

  test("mid-stream: the superseded response is aborted (text kept) and the same run continues with the message", async () => {
    const chat = newChat("direct steer");
    const r1 = (await send(chat.id, "STREAM_HANG write a long essay")).runId!;
    const delta = await until(() => events.find((e): e is Extract<HelmStreamEvent, { type: "message.delta" }> => e.type === "message.delta" && e.runId === r1));
    const before = t.llm.requests.length;
    const sent = await send(chat.id, "STEER: make it one line");
    expect(sent).toMatchObject({ steered: true, runId: r1 });
    expect((await waitRun(r1)).status).toBe("completed");
    expect(runsOn(chat.id)).toHaveLength(1);
    const mine = transcript(chat.id).filter((m) => m.runId === r1);
    expect(mine.map((m) => m.content)).toEqual(["Draft ans", expect.stringMatching(/^direct steered/)]);
    expect(mine[0]!.id).toBe(delta.messageId);
    const req = t.llm.requests.slice(before).find((r) => JSON.stringify(r.messages).includes("STEER:"))!;
    const msgs = req.messages;
    expect(msgs.at(-2)).toEqual({ role: "assistant", content: [{ type: "text", text: "Draft ans" }] });
    expect(JSON.stringify(msgs.at(-1))).toContain(`[${sent.message.id}] Owner (owner): STEER: make it one line`);
  });

  test("mid-tool: the tool finishes, then the message joins the next LLM call alongside its result", async () => {
    const chat = newChat("direct tool steer");
    const tools = t.daemon.tools as unknown as { invoke: (...a: unknown[]) => Promise<unknown> };
    const original = tools.invoke.bind(tools);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered = false;
    tools.invoke = async (...a: unknown[]) => {
      if (a[0] === "helm_task_list") {
        entered = true;
        await held;
      }
      return original(...a);
    };
    try {
      const r1 = (await send(chat.id, "TOOL_GATED list my tasks")).runId!;
      await until(() => entered);
      const sent = await send(chat.id, "STEER: only open ones");
      expect(sent).toMatchObject({ steered: true, runId: r1 });
      release();
      expect((await waitRun(r1)).status).toBe("completed");
      const req = t.llm.requests.filter((r) => JSON.stringify(r.messages).includes("TOOL_GATED")).at(-1)!;
      const last = req.messages.at(-1)!;
      expect(last.role).toBe("user");
      expect(last.content.map((b) => b.type)).toEqual(["tool_result", "text"]);
      expect(JSON.stringify(last.content[1])).toContain("STEER: only open ones");
      const tool = transcript(chat.id).find((m) => m.runId === r1)!.toolCalls[0]!;
      expect(tool).toMatchObject({ tool: "helm_task_list", status: "succeeded" });
    } finally {
      tools.invoke = original;
    }
  });

  test("followup waits for the active direct-API run on the thread, then runs with the message", async () => {
    resetGate();
    const chat = newChat("direct followup");
    const r1 = (await send(chat.id, "GATED slow answer")).runId!;
    await until(() => run(r1).status === "running" && t.llm.requests.some((r) => JSON.stringify(r.messages).includes("GATED slow answer")));
    const sent = await send(chat.id, "FOLLOWUP: and then translate it", { delivery: "followup" });
    expect(sent.steered).toBeUndefined();
    await sleep(150);
    expect(run(sent.runId!).status).toBe("queued");
    expect(t.llm.requests.some((r) => JSON.stringify(r.messages).includes("FOLLOWUP:"))).toBe(false);
    openGate();
    expect((await waitRun(r1)).status).toBe("completed");
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    const req = t.llm.requests.find((r) => JSON.stringify(r.messages).includes("FOLLOWUP:"))!;
    // The follow-up run saw r1's finished answer.
    expect(JSON.stringify(req.messages)).toContain("gated reply");
  });
});
